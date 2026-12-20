import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch8FeatureFlag,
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
} from "../../server/prod/batch8-runtime.ts";
import { GeoReplicationRepository } from "./active_active_multi_region_geo_replication_adapter.ts";
import {
  F36_CONTRACT,
  F36_EVENT_TYPE,
  F36_FEATURE_ID,
  type CreateGeoReplicationInput,
  type GeoReplicationRecord,
} from "./active_active_multi_region_geo_replication_schema.ts";

const DEFAULT_EDGE_LATENCY_MS: Readonly<Record<string, number>> = {
  "us-east-1": 24,
  "us-west-2": 29,
  "eu-central-1": 31,
  "ap-south-1": 36,
  "ap-northeast-1": 34,
  "sa-east-1": 48,
};

export class GeoReplicationService {
  private readonly db: DatabaseSync;
  private readonly repo: GeoReplicationRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new GeoReplicationRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signReplicationTopology(tenantId: string, homeRegion: string, activeRegions: string[]): string {
    const sorted = [...activeRegions].sort();
    return hmacSha256Hex(this.getSigningSecret(), `${tenantId}:${homeRegion}:${sorted.join(",")}`);
  }

  verifyReplicationTopology(
    tenantId: string,
    homeRegion: string,
    activeRegions: string[],
    signatureHex: string,
  ): boolean {
    const sorted = [...activeRegions].sort();
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${homeRegion}:${sorted.join(",")}`,
      signatureHex,
    );
  }

  configureTopology(
    tenantId: string,
    input: CreateGeoReplicationInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: GeoReplicationRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    const activeRegions = Array.from(new Set([input.homeRegion, ...input.replicaRegions])).sort();
    if (input.dataResidencyStrict && input.homeRegion === "eu-central-1") {
      const nonEu = activeRegions.filter((r) => !r.startsWith("eu-"));
      if (nonEu.length > 0) {
        return { status: 400, error: "DATA_RESIDENCY_POLICY_VIOLATION_CROSS_BORDER_REPLICA" };
      }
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
        event: buildCloudEvent(F36_EVENT_TYPE, `/tenants/${tenantId}/${F36_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (input.simulateRegionDegraded || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      const ses2 = buildSes2ErrorEnvelope(
        "CORE_F36",
        "Replica region unreachable; pinned traffic to tenant home-region read/write primary",
        { retryable: true, degradedFallbackUsed: true },
      );
      return { status: 503, error: ses2.code, ses2 };
    }

    const measuredLatencies = activeRegions.map(
      (r) => input.edgePopLatenciesMs?.[r] ?? DEFAULT_EDGE_LATENCY_MS[r] ?? 42,
    );
    const edgeTtfbMs = Number(Math.max(...measuredLatencies).toFixed(2));
    const ttfbSlaMet = edgeTtfbMs < 80;
    if (evaluateBatch8FeatureFlag("r15.f36.strict_ttfb_sla_guard") && !ttfbSlaMet) {
      return { status: 400, error: "GEO_DNS_TTFB_SLA_EXCEEDED" };
    }

    const replicationSignatureHmac = this.signReplicationTopology(
      tenantId,
      input.homeRegion,
      activeRegions,
    );
    const durationMs = Number((performance.now() - startMs).toFixed(3));
    const nowIso = new Date().toISOString();
    const id = `f36_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const status = "active";
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const routingTable = activeRegions.map((region, idx) => ({
      region,
      role: region === input.homeRegion ? "home_primary" : "active_replica",
      geoDnsWeight: region === input.homeRegion ? 60 : Math.floor(40 / Math.max(1, activeRegions.length - 1)),
      vectorClockEpoch: idx + 1,
    }));

    const record: GeoReplicationRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      homeRegion: input.homeRegion,
      activeRegions,
      edgeTtfbMs,
      replicationSignatureHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        contract: F36_CONTRACT,
        conflictPolicy: input.conflictPolicy,
        routingTable,
        ttfbSlaMet,
        geoDnsActiveActive: evaluateBatch8FeatureFlag("r15.f36.geo_dns_active_active"),
      },
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.repo.insert(record);
    this.circuitBreaker.recordSuccess();
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F36_FEATURE_ID,
      operation: "geo.configure_topology",
      units: activeRegions.length,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F36_FEATURE_ID,
      operation: "geo.configure_topology",
      tenantId,
      status: "ok",
      durationMs,
      attributes: { homeRegion: input.homeRegion, regionCount: activeRegions.length },
    });

    const event = buildCloudEvent(F36_EVENT_TYPE, `/tenants/${tenantId}/${F36_FEATURE_ID}`, tenantId, {
      id: record.id,
      homeRegion: record.homeRegion,
      activeRegions,
      edgeTtfbMs,
    });
    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): GeoReplicationRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: GeoReplicationRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
  ): { status: 200; record: GeoReplicationRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { status: 404, error: "NOT_FOUND" };
    }
    const updated = this.repo.updateWithOptimisticLock(
      tenantId,
      id,
      expectedVersion,
      status,
      new Date().toISOString(),
    );
    if (!updated) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    return { status: 200, record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenAtId: string | null } {
    const records = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const rec of records) {
      const recomputed = computeAuditChecksum(
        expectedPrev,
        rec.tenantId,
        rec.idempotencyKey,
        rec.payloadHash,
        "active",
      );
      if (rec.prevChecksum !== expectedPrev || rec.auditChecksum !== recomputed) {
        return { valid: false, count: records.length, brokenAtId: rec.id };
      }
      expectedPrev = rec.auditChecksum;
    }
    return { valid: true, count: records.length, brokenAtId: null };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F36_FEATURE_ID,
      contract: F36_CONTRACT,
      circuitBreakerState: this.circuitBreaker.getState(),
      spanBufferSize: this.spanBuffer.size(),
      slaTargetTtfbMs: 80,
    };
  }
}
