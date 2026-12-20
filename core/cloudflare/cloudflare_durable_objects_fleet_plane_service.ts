import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateLocalFeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SES2_TIMEOUTS_MS,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
  type SseFrame,
} from "../../server/prod/batch2-runtime.ts";
import {
  CloudflareFleetPlaneRepository,
  type FleetPlaneStateRow,
} from "./cloudflare_durable_objects_fleet_plane_adapter.ts";
import {
  F06_API_BASE,
  F06_EVENT_TYPE,
  F06_FEATURE_ID,
  F06_HARD_MEMORY_CEILING_MB,
  type CreateFleetQueryInput,
  type QueryFilterInput,
  type UpdateFleetQueryInput,
} from "./cloudflare_durable_objects_fleet_plane_schema.ts";

export interface FusedRankEntry {
  docId: string;
  score: number;
}

export interface CostBasedQueryPlan {
  strategy: "index_pushdown_rrf" | "hybrid_residual_filter" | "spill_partitioned_rrf";
  pushedDownPredicates: QueryFilterInput[];
  residualPredicates: QueryFilterInput[];
  estimatedScanRows: number;
  estimatedCostUnits: number;
  memoryBudgetMb: number;
  hardMemoryCeilingMb: number;
  spillToDiskRequired: boolean;
  spillPartitions: number;
}

export interface R22BitmapPrefilterStats {
  applied: boolean;
  universeSize: number;
  authorizedMaskBits: number;
  filteredOutCount: number;
}

export interface FleetQueryDto {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  shardKey: string;
  queryPlanHash: string;
  status: string;
  version: number;
  fusedResults: FusedRankEntry[];
  queryPlan: CostBasedQueryPlan;
  bitmapPrefilter: R22BitmapPrefilterStats;
  spillToDiskRequired: boolean;
  degradedFallbackUsed: boolean;
  fallbackEnvelope?: Ses2ErrorEnvelope;
  auditChecksum: string;
  prevChecksum: string;
  latencyMs: number;
  createdAt: string;
  updatedAt: string;
  event: CloudEventEnvelope<{
    queryId: string;
    shardKey: string;
    status: string;
    degradedFallbackUsed: boolean;
  }>;
}

export type FleetServiceResult<T> =
  | { ok: true; status: 200 | 201; data: T }
  | { ok: false; status: 400 | 404 | 409 | 429; code: string; error: string; retryAfterSec?: number };

const INDEXED_PUSHDOWN_FIELDS = new Set([
  "tenant_id",
  "shard_key",
  "status",
  "region",
  "created_at",
  "updated_at",
  "doc_type",
]);

export function buildCostBasedQueryPlan(
  filters: readonly QueryFilterInput[],
  estimatedCorpusSize: number,
  memoryBudgetMb: number,
): CostBasedQueryPlan {
  const pushdownEnabled = evaluateLocalFeatureFlag("r15.f06.predicate_pushdown");
  const pushedDownPredicates: QueryFilterInput[] = [];
  const residualPredicates: QueryFilterInput[] = [];

  for (const filter of filters) {
    const canPushDown =
      pushdownEnabled &&
      INDEXED_PUSHDOWN_FIELDS.has(filter.field.toLowerCase()) &&
      filter.op !== "contains";
    if (canPushDown) {
      pushedDownPredicates.push(filter);
    } else {
      residualPredicates.push(filter);
    }
  }

  let selectivity = 1;
  for (const pred of pushedDownPredicates) {
    selectivity *= pred.op === "eq" ? 0.08 : pred.op === "in" ? 0.2 : 0.35;
  }
  const estimatedScanRows = Math.max(1, Math.round(estimatedCorpusSize * selectivity));
  const estimatedMemoryMb = Math.ceil((estimatedScanRows * 256) / (1024 * 1024)) + filters.length * 4;
  const spillToDiskRequired =
    memoryBudgetMb >= 400 ||
    filters.length > 10 ||
    estimatedMemoryMb > Math.min(memoryBudgetMb, F06_HARD_MEMORY_CEILING_MB);
  const spillPartitions = spillToDiskRequired
    ? Math.max(2, Math.ceil(Math.max(estimatedMemoryMb, memoryBudgetMb) / 128))
    : 0;

  const strategy: CostBasedQueryPlan["strategy"] = spillToDiskRequired
    ? "spill_partitioned_rrf"
    : residualPredicates.length > 0
      ? "hybrid_residual_filter"
      : "index_pushdown_rrf";

  const estimatedCostUnits = Number(
    (
      Math.log2(Math.max(2, estimatedScanRows)) * 1.5 +
      residualPredicates.length * 3.25 +
      (spillToDiskRequired ? spillPartitions * 4 : 0)
    ).toFixed(3),
  );

  return {
    strategy,
    pushedDownPredicates,
    residualPredicates,
    estimatedScanRows,
    estimatedCostUnits,
    memoryBudgetMb,
    hardMemoryCeilingMb: F06_HARD_MEMORY_CEILING_MB,
    spillToDiskRequired,
    spillPartitions,
  };
}

/** R22 pre-filter BigInt bitmap intersection executed strictly BEFORE RRF ranking. */
export function applyR22BitmapPrefilter(
  lexicalRanking: readonly string[],
  vectorRanking: readonly string[],
  authorizedDocIds?: readonly string[],
): {
  lexicalFiltered: string[];
  vectorFiltered: string[];
  stats: R22BitmapPrefilterStats;
} {
  const prefilterEnabled = evaluateLocalFeatureFlag("r15.f06.r22_bitmap_prefilter");
  if (!prefilterEnabled || !authorizedDocIds) {
    const universe = new Set([...lexicalRanking, ...vectorRanking]);
    return {
      lexicalFiltered: [...lexicalRanking],
      vectorFiltered: [...vectorRanking],
      stats: {
        applied: false,
        universeSize: universe.size,
        authorizedMaskBits: universe.size,
        filteredOutCount: 0,
      },
    };
  }

  const universeList = Array.from(new Set([...lexicalRanking, ...vectorRanking]));
  const docIndex = new Map<string, bigint>();
  universeList.forEach((docId, idx) => {
    docIndex.set(docId, 1n << BigInt(idx));
  });

  let candidateMask = 0n;
  for (const bit of docIndex.values()) {
    candidateMask |= bit;
  }

  let authMask = 0n;
  for (const docId of authorizedDocIds) {
    const bit = docIndex.get(docId);
    if (bit !== undefined) {
      authMask |= bit;
    }
  }

  const intersectedMask = candidateMask & authMask;
  const isAuthorized = (docId: string): boolean => {
    const bit = docIndex.get(docId);
    return bit !== undefined && (intersectedMask & bit) !== 0n;
  };

  let authorizedMaskBits = 0;
  for (const bit of docIndex.values()) {
    if ((intersectedMask & bit) !== 0n) {
      authorizedMaskBits += 1;
    }
  }

  return {
    lexicalFiltered: lexicalRanking.filter(isAuthorized),
    vectorFiltered: vectorRanking.filter(isAuthorized),
    stats: {
      applied: true,
      universeSize: universeList.length,
      authorizedMaskBits,
      filteredOutCount: universeList.length - authorizedMaskBits,
    },
  };
}

export function computeReciprocalRankFusion(
  lexicalRanking: readonly string[],
  vectorRanking: readonly string[],
  k = 60,
): FusedRankEntry[] {
  const scores = new Map<string, number>();
  lexicalRanking.forEach((docId, idx) => {
    scores.set(docId, (scores.get(docId) ?? 0) + 1 / (k + idx + 1));
  });
  vectorRanking.forEach((docId, idx) => {
    scores.set(docId, (scores.get(docId) ?? 0) + 1 / (k + idx + 1));
  });
  return Array.from(scores.entries())
    .map(([docId, score]) => ({ docId, score: Number(score.toFixed(6)) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.docId.localeCompare(b.docId)));
}

export class CloudflareDurableObjectsFleetPlaneService {
  private readonly db: DatabaseSync;
  private readonly repo: CloudflareFleetPlaneRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;

  constructor(
    db: DatabaseSync,
    options?: {
      breaker?: SlidingWindowCircuitBreaker;
      limiter?: TenantTokenBucketLimiter;
      spans?: OtelSpanRingBuffer;
    },
  ) {
    this.db = db;
    this.repo = new CloudflareFleetPlaneRepository(db);
    this.breaker = options?.breaker ?? new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.limiter = options?.limiter ?? new TenantTokenBucketLimiter(30, 10);
    this.spans = options?.spans ?? new OtelSpanRingBuffer(1_000);
  }

  public health(tenantId: string): {
    featureId: string;
    circuitState: string;
    degraded: boolean;
    usageUnits: number;
    timeoutsMs: typeof SES2_TIMEOUTS_MS;
    bufferedSpans: number;
  } {
    const circuitState = this.breaker.getState();
    return {
      featureId: F06_FEATURE_ID,
      circuitState,
      degraded: circuitState === "open",
      usageUnits: getTenantUsageTotal(this.db, tenantId, F06_FEATURE_ID),
      timeoutsMs: SES2_TIMEOUTS_MS,
      bufferedSpans: this.spans.size(),
    };
  }

  public createQueryPlan(
    tenantId: string,
    input: CreateFleetQueryInput,
  ): FleetServiceResult<FleetQueryDto> {
    const started = performance.now();
    const rate = this.limiter.consume(tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Per-tenant rate limit exceeded.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const payloadCanonical = canonicalJson({
      schemaVersion: input.schemaVersion,
      shardKey: input.shardKey,
      queryText: input.queryText,
      filters: input.filters,
      lexicalRanking: input.lexicalRanking,
      vectorRanking: input.vectorRanking,
      authorizedDocIds: input.authorizedDocIds ?? null,
      estimatedCorpusSize: input.estimatedCorpusSize,
      memoryBudgetMb: input.memoryBudgetMb,
    });
    const payloadHash = sha256Hex(payloadCanonical);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency-Key already used with a different payload.",
        };
      }
      return {
        ok: true,
        status: 200,
        data: this.toDto(existing, Math.max(0.01, performance.now() - started)),
      };
    }

    let degradedFallbackUsed = false;
    let fallbackEnvelope: Ses2ErrorEnvelope | undefined;
    if (input.simulatePoolDegraded || !this.breaker.allowRequest()) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
      fallbackEnvelope = buildSes2ErrorEnvelope(
        "OWN07_PROVIDER_UNAVAILABLE",
        "Cloudflare Durable Objects vector shard unavailable; deterministic lexical RRF fallback used.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.breaker.recordSuccess();
    }

    const queryPlan = buildCostBasedQueryPlan(
      input.filters,
      input.estimatedCorpusSize,
      input.memoryBudgetMb,
    );
    const prefiltered = applyR22BitmapPrefilter(
      input.lexicalRanking,
      degradedFallbackUsed ? [] : input.vectorRanking,
      input.authorizedDocIds,
    );
    const fusedResults = computeReciprocalRankFusion(
      prefiltered.lexicalFiltered,
      prefiltered.vectorFiltered,
    );

    const queryPlanHash = sha256Hex(
      canonicalJson({
        shardKey: input.shardKey,
        strategy: queryPlan.strategy,
        pushedDownCount: queryPlan.pushedDownPredicates.length,
        residualCount: queryPlan.residualPredicates.length,
        fusedCount: fusedResults.length,
        degradedFallbackUsed,
      }),
    );

    const id = `f06_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const status = degradedFallbackUsed ? "degraded_fallback" : "planned";
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const row: FleetPlaneStateRow = {
      id,
      tenant_id: tenantId,
      idempotency_key: input.idempotencyKey,
      payload_hash: payloadHash,
      shard_key: input.shardKey,
      query_plan_hash: queryPlanHash,
      status,
      version: 1,
      payload_json: payloadCanonical,
      result_json: canonicalJson({
        fusedResults,
        queryPlan,
        bitmapPrefilter: prefiltered.stats,
        spillToDiskRequired: queryPlan.spillToDiskRequired,
        fallbackEnvelope: fallbackEnvelope ?? null,
      }),
      prev_checksum: prevChecksum,
      audit_checksum: auditChecksum,
      degraded_fallback_used: degradedFallbackUsed ? 1 : 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    this.repo.insert(row);
    const latencyMs = Math.max(0.01, performance.now() - started);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F06_FEATURE_ID,
      operation: "create_query_plan",
      units: Math.max(1, fusedResults.length),
      latencyMs,
    });
    this.spans.record({
      featureId: F06_FEATURE_ID,
      tenantId,
      operation: "create_query_plan",
      durationMs: latencyMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        strategy: queryPlan.strategy,
        pushedDownPredicates: queryPlan.pushedDownPredicates.length,
        bitmapFilteredOut: prefiltered.stats.filteredOutCount,
        spillToDisk: queryPlan.spillToDiskRequired,
      },
    });
    return { ok: true, status: 201, data: this.toDto(row, latencyMs) };
  }

  public listQueries(tenantId: string, limit = 50): FleetQueryDto[] {
    const started = performance.now();
    const rows = this.repo.listByTenant(tenantId, limit);
    const latencyMs = Math.max(0.01, performance.now() - started);
    return rows.map((row) => this.toDto(row, latencyMs));
  }

  public listQueriesPaginated(
    tenantId: string,
    options?: { cursor?: string; limit?: number },
  ): { items: FleetQueryDto[]; nextCursor: string | null } {
    const started = performance.now();
    const { rows, nextCursor } = this.repo.listByTenantWithCursor(tenantId, options);
    const latencyMs = Math.max(0.01, performance.now() - started);
    return {
      items: rows.map((row) => this.toDto(row, latencyMs)),
      nextCursor,
    };
  }

  public getQuery(tenantId: string, id: string): FleetQueryDto | null {
    const started = performance.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    return this.toDto(row, Math.max(0.01, performance.now() - started));
  }

  public buildProgressFrames(tenantId: string, id: string): SseFrame[] | null {
    const dto = this.getQuery(tenantId, id);
    if (!dto) return null;
    return [
      {
        id: `${dto.id}:plan`,
        event: "query.planned",
        data: {
          queryId: dto.id,
          shardKey: dto.shardKey,
          strategy: dto.queryPlan.strategy,
          pushedDownPredicates: dto.queryPlan.pushedDownPredicates.length,
        },
      },
      {
        id: `${dto.id}:prefilter`,
        event: "r22.bitmap_prefilter",
        data: dto.bitmapPrefilter,
      },
      {
        id: `${dto.id}:complete`,
        event: F06_EVENT_TYPE,
        data: dto.event,
      },
    ];
  }

  public verifyAuditChain(tenantId: string): {
    valid: boolean;
    checkedCount: number;
    brokenRecordId: string | null;
  } {
    const rows = this.repo.listAllChronological(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.version === 1) {
        const expected = computeAuditChecksum(
          expectedPrev,
          row.tenant_id,
          row.idempotency_key,
          row.payload_hash,
          row.status,
        );
        if (row.prev_checksum !== expectedPrev || row.audit_checksum !== expected) {
          return { valid: false, checkedCount: rows.length, brokenRecordId: row.id };
        }
      } else if (row.prev_checksum !== expectedPrev) {
        return { valid: false, checkedCount: rows.length, brokenRecordId: row.id };
      }
      expectedPrev = row.audit_checksum;
    }
    return { valid: true, checkedCount: rows.length, brokenRecordId: null };
  }

  public updateQuery(
    tenantId: string,
    id: string,
    input: UpdateFleetQueryInput,
  ): FleetServiceResult<FleetQueryDto> {
    const started = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { ok: false, status: 404, code: "NOT_FOUND", error: "Fleet query plan not found." };
    }
    const parsedResult = JSON.parse(existing.result_json) as Record<string, unknown>;
    const updatedResult = canonicalJson({
      ...parsedResult,
      notes: input.notes ?? parsedResult.notes ?? "",
    });
    const newChecksum = computeAuditChecksum(
      existing.audit_checksum,
      tenantId,
      existing.idempotency_key,
      existing.payload_hash,
      input.status,
    );
    const res = this.repo.updateWithOptimisticLock(tenantId, id, input.expectedVersion, {
      status: input.status,
      resultJson: updatedResult,
      auditChecksum: newChecksum,
      updatedAt: new Date().toISOString(),
    });
    if (res.outcome !== "updated") {
      if (res.outcome === "not_found") {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "Fleet query plan not found." };
      }
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: "Optimistic locking version mismatch.",
      };
    }
    return {
      ok: true,
      status: 200,
      data: this.toDto(res.row, Math.max(0.01, performance.now() - started)),
    };
  }

  public deleteQuery(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  private toDto(row: FleetPlaneStateRow, latencyMs: number): FleetQueryDto {
    const parsed = JSON.parse(row.result_json) as {
      fusedResults?: FusedRankEntry[];
      queryPlan?: CostBasedQueryPlan;
      bitmapPrefilter?: R22BitmapPrefilterStats;
      spillToDiskRequired?: boolean;
      fallbackEnvelope?: Ses2ErrorEnvelope | null;
    };
    const defaultPlan: CostBasedQueryPlan = parsed.queryPlan ?? {
      strategy: "index_pushdown_rrf",
      pushedDownPredicates: [],
      residualPredicates: [],
      estimatedScanRows: 1,
      estimatedCostUnits: 1,
      memoryBudgetMb: 256,
      hardMemoryCeilingMb: F06_HARD_MEMORY_CEILING_MB,
      spillToDiskRequired: Boolean(parsed.spillToDiskRequired),
      spillPartitions: 0,
    };
    const defaultBitmap: R22BitmapPrefilterStats = parsed.bitmapPrefilter ?? {
      applied: false,
      universeSize: parsed.fusedResults?.length ?? 0,
      authorizedMaskBits: parsed.fusedResults?.length ?? 0,
      filteredOutCount: 0,
    };

    return {
      id: row.id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      shardKey: row.shard_key,
      queryPlanHash: row.query_plan_hash,
      status: row.status,
      version: row.version,
      fusedResults: parsed.fusedResults ?? [],
      queryPlan: defaultPlan,
      bitmapPrefilter: defaultBitmap,
      spillToDiskRequired: Boolean(parsed.spillToDiskRequired),
      degradedFallbackUsed: row.degraded_fallback_used === 1,
      ...(parsed.fallbackEnvelope ? { fallbackEnvelope: parsed.fallbackEnvelope } : {}),
      auditChecksum: row.audit_checksum,
      prevChecksum: row.prev_checksum,
      latencyMs: Number(latencyMs.toFixed(3)),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      event: buildCloudEvent(F06_EVENT_TYPE, F06_API_BASE, row.tenant_id, {
        queryId: row.id,
        shardKey: row.shard_key,
        status: row.status,
        degradedFallbackUsed: row.degraded_fallback_used === 1,
      }),
    };
  }
}
