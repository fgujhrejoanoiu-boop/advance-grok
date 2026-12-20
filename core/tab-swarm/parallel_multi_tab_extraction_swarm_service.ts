import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch10-runtime.ts";
import { TabExtractionSwarmRepository } from "./parallel_multi_tab_extraction_swarm_adapter.ts";
import {
  F48_CONTRACT,
  F48_EVENT_TYPE,
  F48_FEATURE_ID,
  type CreateTabExtractionSwarmInput,
  type TabExtractionSwarmRecord,
  type TabPayloadItem,
} from "./parallel_multi_tab_extraction_swarm_schema.ts";

interface MergedRowsSummary {
  mergedRows: Record<string, unknown>[];
  totalRawRows: number;
  deduplicatedCount: number;
  mergedSchemaKeys: string[];
}

function deterministicReduceTabs(tabs: readonly TabPayloadItem[]): MergedRowsSummary {
  const seenHashes = new Map<string, Record<string, unknown>>();
  const keySet = new Set<string>();
  let totalRawRows = 0;

  const sortedTabs = [...tabs].sort((a, b) => a.tabId.localeCompare(b.tabId));
  for (const tab of sortedTabs) {
    for (const row of tab.extractedRows) {
      totalRawRows += 1;
      const rowHash = sha256Hex(canonicalJson(row));
      if (!seenHashes.has(rowHash)) {
        seenHashes.set(rowHash, row);
        for (const k of Object.keys(row)) {
          keySet.add(k);
        }
      }
    }
  }

  const orderedHashes = [...seenHashes.keys()].sort();
  const mergedRows = orderedHashes.map((h) => seenHashes.get(h) as Record<string, unknown>);
  return {
    mergedRows,
    totalRawRows,
    deduplicatedCount: totalRawRows - mergedRows.length,
    mergedSchemaKeys: [...keySet].sort(),
  };
}

function computeSpeedup(
  tabs: readonly TabPayloadItem[],
  effectiveConcurrency: number,
  cdpMultiplexEnabled: boolean,
): { serialDurationMs: number; parallelDurationMs: number; estimatedSpeedup: number } {
  const serialDurationMs = tabs.reduce((sum, tab) => sum + tab.durationMs, 0);
  if (!cdpMultiplexEnabled || effectiveConcurrency <= 1) {
    return {
      serialDurationMs: Number(serialDurationMs.toFixed(2)),
      parallelDurationMs: Number(serialDurationMs.toFixed(2)),
      estimatedSpeedup: 1,
    };
  }

  const waves = Math.ceil(tabs.length / effectiveConcurrency);
  const maxTabDurationMs = Math.max(...tabs.map((tab) => tab.durationMs));
  const multiplexOverheadFactor = 1.05;
  const parallelDurationMs = Math.max(1, waves * maxTabDurationMs * multiplexOverheadFactor);
  const rawSpeedup = serialDurationMs / parallelDurationMs;
  const estimatedSpeedup = Number(rawSpeedup.toFixed(2));
  return {
    serialDurationMs: Number(serialDurationMs.toFixed(2)),
    parallelDurationMs: Number(parallelDurationMs.toFixed(2)),
    estimatedSpeedup,
  };
}

export class TabExtractionSwarmService {
  private readonly db: DatabaseSync;
  private readonly repo: TabExtractionSwarmRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new TabExtractionSwarmRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signSwarmReceipt(
    tenantId: string,
    swarmKey: string,
    cookieJailHash: string,
    tabCount: number,
  ): string {
    return hmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${swarmKey}:${cookieJailHash}:${tabCount}:swarm_receipt`,
    );
  }

  verifySwarmReceipt(
    tenantId: string,
    swarmKey: string,
    cookieJailHash: string,
    tabCount: number,
    receiptHex: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${swarmKey}:${cookieJailHash}:${tabCount}:swarm_receipt`,
      receiptHex,
    );
  }

  executeSwarm(
    tenantId: string,
    input: CreateTabExtractionSwarmInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: TabExtractionSwarmRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return { status: 409, error: "IDEMPOTENCY_KEY_CONFLICT" };
      }
      return {
        status: 200,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F48_EVENT_TYPE, `/tenants/${tenantId}/${F48_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    // Per-tab cookie jail isolation check: reject duplicate partition IDs sharing cookies.
    const partitionIds = input.tabs.map((t) => t.partitionId.trim());
    if (input.isolateCookieJails) {
      const seenPartitions = new Set<string>();
      for (const pid of partitionIds) {
        if (seenPartitions.has(pid)) {
          return {
            status: 400,
            error: "COOKIE_JAIL_VIOLATION",
            ses2: buildSes2ErrorEnvelope("VALIDATION_ERROR", `Duplicate cookie jail partitionId detected: ${pid}`, { retryable: false, degradedFallbackUsed: false }),
          };
        }
        seenPartitions.add(pid);
      }
    }

    const totalRequestedMemoryMb = input.tabs.reduce((sum, t) => sum + t.memoryBudgetMb, 0);
    const maxTabMemoryMb = Math.max(...input.tabs.map((t) => t.memoryBudgetMb));
    const memoryConcurrencyLimit = Math.max(1, Math.floor(input.vmMemoryLimitMb / maxTabMemoryMb));
    const effectiveConcurrencyCap = Math.min(
      input.concurrencyCap,
      F48_CONTRACT.maxConcurrencyCap,
      memoryConcurrencyLimit,
    );
    const oomClamped = effectiveConcurrencyCap < input.concurrencyCap;

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "CDP_MULTIPLEXER_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope("CIRCUIT_OPEN", "CDP multi-tab multiplexer circuit breaker is open", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "CDP_SWARM_EXECUTION_FAILED",
        ses2: buildSes2ErrorEnvelope("UPSTREAM_ERROR", "Simulated CDP multiplexed tab swarm failure", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    this.circuitBreaker.recordSuccess();

    const sortedPartitions = [...partitionIds].sort();
    const cookieJailHash = sha256Hex(canonicalJson(sortedPartitions));
    const tabCount = input.tabs.length;
    const { serialDurationMs, parallelDurationMs, estimatedSpeedup } = computeSpeedup(
      input.tabs,
      effectiveConcurrencyCap,
      input.cdpMultiplexEnabled,
    );
    const merged = deterministicReduceTabs(input.tabs);
    const swarmReceiptHmac = this.signSwarmReceipt(
      tenantId,
      input.swarmKey,
      cookieJailHash,
      tabCount,
    );

    const degradedFallbackUsed = !input.cdpMultiplexEnabled || oomClamped || !input.isolateCookieJails;
    const status = degradedFallbackUsed ? "degraded" : "completed";
    const now = new Date().toISOString();
    const id = `f48-${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const executionMs = Number((performance.now() - startMs).toFixed(2));

    const result: Record<string, unknown> = {
      cdpMultiplexEnabled: input.cdpMultiplexEnabled,
      isolateCookieJails: input.isolateCookieJails,
      totalRequestedMemoryMb,
      vmMemoryLimitMb: input.vmMemoryLimitMb,
      oomClamped,
      effectiveConcurrencyCap,
      serialDurationMs,
      parallelDurationMs,
      estimatedSpeedup,
      speedupTargetMet:
        tabCount < F48_CONTRACT.maxTabsPerSwarm ||
        estimatedSpeedup >= F48_CONTRACT.minSpeedupTargetForFullSwarm,
      totalRawRows: merged.totalRawRows,
      deduplicatedCount: merged.deduplicatedCount,
      mergedRowCount: merged.mergedRows.length,
      mergedSchemaKeys: merged.mergedSchemaKeys,
      mergedRows: merged.mergedRows,
      partitionIds: sortedPartitions,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, tenantId, input.idempotencyKey, payloadHash, status);

    const record: TabExtractionSwarmRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      swarmKey: input.swarmKey,
      tabCount,
      concurrencyCap: effectiveConcurrencyCap,
      estimatedSpeedup,
      cookieJailHash,
      swarmReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F48_FEATURE_ID,
      operation: "r15.f48.tab_swarm.execute",
      units: 1,
      latencyMs: executionMs,
    });
    this.spanBuffer.record({
      featureId: F48_FEATURE_ID,
      operation: "r15.f48.tab_swarm.execute",
      tenantId,
      status: "ok",
      durationMs: executionMs,
      attributes: { swarmKey: input.swarmKey, tabCount },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F48_EVENT_TYPE, `/tenants/${tenantId}/${F48_FEATURE_ID}`, tenantId, {
        id,
        swarmKey: input.swarmKey,
        tabCount,
        estimatedSpeedup,
        status,
      }),
    };
  }

  getById(tenantId: string, id: string): TabExtractionSwarmRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: TabExtractionSwarmRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    notes?: string,
  ): { record: TabExtractionSwarmRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = {
      ...existing.result,
      ...(notes !== undefined ? { notes } : {}),
    };
    const updated = this.repo.updateStatusWithVersion(
      tenantId,
      id,
      expectedVersion,
      status,
      nextResult,
      new Date().toISOString(),
    );
    if (!updated) return { status: 409, error: "VERSION_CONFLICT" };
    return { record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenAtId: string | null } {
    const rows = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      const initialStatus = row.degradedFallbackUsed ? "degraded" : "completed";
      const recomputed = computeAuditChecksum(expectedPrev, row.tenantId, row.idempotencyKey, row.payloadHash, initialStatus);
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length, brokenAtId: null };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F48_FEATURE_ID,
      status: "ok",
      maxTabsPerSwarm: F48_CONTRACT.maxTabsPerSwarm,
      maxConcurrencyCap: F48_CONTRACT.maxConcurrencyCap,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
