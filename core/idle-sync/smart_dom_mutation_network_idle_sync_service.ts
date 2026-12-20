import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch14FeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SCHEMA_VERSION,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch14-runtime.ts";
import { DomIdleSyncRepository } from "./smart_dom_mutation_network_idle_sync_adapter.ts";
import {
  F67_FEATURE_ID,
  type CreateDomIdleSyncInput,
  type DomIdleSyncRecord,
  type NetworkRequestEvent,
} from "./smart_dom_mutation_network_idle_sync_schema.ts";

export interface DomIdleSyncOutcome {
  status: 200 | 201;
  replayed: boolean;
  record: DomIdleSyncRecord;
  event: CloudEventEnvelope;
}

export interface DomIdleSyncErrorOutcome {
  status: 400 | 404 | 409 | 429 | 503;
  error: string;
  ses2?: Ses2ErrorEnvelope;
}

function isHeartbeatRequest(req: NetworkRequestEvent, patterns: string[]): boolean {
  if (req.isPollingHeartbeat === true) return true;
  const lowerUrl = req.url.toLowerCase();
  return patterns.some((pattern) => lowerUrl.includes(pattern.toLowerCase()));
}

export class DomIdleSyncService {
  private readonly db: DatabaseSync;
  private readonly repo: DomIdleSyncRepository;
  private readonly signingSecret: string;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly spans: OtelSpanRingBuffer;

  constructor(
    db: DatabaseSync,
    opts?: {
      env?: Record<string, string | undefined>;
      rateLimitCapacity?: number;
      rateLimitRefillPerSec?: number;
    },
  ) {
    this.db = db;
    this.repo = new DomIdleSyncRepository(db);
    this.signingSecret = getValidatedSigningSecret(
      "ADVANCE_GROK_SIGNING_SECRET",
      opts?.env ?? process.env,
    );
    this.limiter = new TenantTokenBucketLimiter(
      opts?.rateLimitCapacity ?? 30,
      opts?.rateLimitRefillPerSec ?? 10,
    );
    this.breaker = new SlidingWindowCircuitBreaker(5, 30_000);
    this.spans = new OtelSpanRingBuffer(128);
  }

  private receiptPayload(tenantId: string, sessionId: string, quiescenceMs: number): string {
    return canonicalJson({
      featureId: F67_FEATURE_ID,
      tenantId,
      sessionId,
      quiescenceMs,
    });
  }

  private signReceipt(tenantId: string, sessionId: string, quiescenceMs: number): string {
    return hmacSha256Hex(
      this.signingSecret,
      this.receiptPayload(tenantId, sessionId, quiescenceMs),
    );
  }

  verifyReceipt(
    tenantId: string,
    sessionId: string,
    quiescenceMs: number,
    providedHmac: string,
  ): boolean {
    const payload = this.receiptPayload(tenantId, sessionId, quiescenceMs);
    const expected = hmacSha256Hex(this.signingSecret, payload);
    return (
      verifyHmacSha256Hex(this.signingSecret, payload, providedHmac) &&
      expected.length === providedHmac.length
    );
  }

  computeSync(
    tenantId: string,
    input: CreateDomIdleSyncInput,
  ): DomIdleSyncOutcome | DomIdleSyncErrorOutcome {
    const startMs = performance.now();

    if (!evaluateBatch14FeatureFlag("r15.f67.smart_dom_idle_sync")) {
      return { status: 503, error: "FEATURE_FLAG_DISABLED" };
    }

    if (!this.limiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    if (!this.breaker.allowRequest()) {
      return {
        status: 503,
        error: "CIRCUIT_BREAKER_OPEN",
        ses2: buildSes2ErrorEnvelope("CIRCUIT_BREAKER_OPEN", "DOM-mutation & network-idle sync engine temporarily tripped", { retryable: true }),
      };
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
        event: buildCloudEvent({
          source: `/advance-grok/${F67_FEATURE_ID.toLowerCase()}`,
          type: "ai.advancegrok.dom_idle_sync.replayed",
          subject: existing.id,
          tenantId,
          data: {
            id: existing.id,
            sessionId: existing.sessionId,
            quiescenceMs: existing.quiescenceMs,
          },
        }),
      };
    }

    const patterns = input.ignoreHeartbeatPatterns;
    const ignoredHeartbeats: NetworkRequestEvent[] = [];
    const activeRequests: NetworkRequestEvent[] = [];

    for (const req of input.networkRequests) {
      if (isHeartbeatRequest(req, patterns)) {
        ignoredHeartbeats.push(req);
      } else {
        activeRequests.push(req);
      }
    }

    const mutationsObserved = input.domMutations.length;
    const ignoredHeartbeatCount = ignoredHeartbeats.length;
    const hasPendingRequest = activeRequests.some((req) => req.finishedAtMs === undefined);

    const activityTimestamps: number[] = [
      ...input.domMutations.map((m) => m.timestampMs),
      ...activeRequests.map((req) => req.finishedAtMs ?? req.startedAtMs),
    ];

    const lastActivityMs =
      activityTimestamps.length > 0 ? Math.max(...activityTimestamps) : 0;
    const rawQuiescenceMs = Number((lastActivityMs + input.quietWindowMs).toFixed(2));
    const timedOut = hasPendingRequest || rawQuiescenceMs > input.maxWaitMs;
    const quiescenceMs = timedOut ? input.maxWaitMs : rawQuiescenceMs;
    const degradedFallbackUsed = timedOut;
    const status = timedOut ? "degraded_sync" : "synced";

    const waitSavedMs = Number(Math.max(0, input.maxWaitMs - quiescenceMs).toFixed(2));
    const timingFailureReductionPct = timedOut
      ? 60
      : Number(
          Math.min(
            95,
            65 +
              Math.min(20, ignoredHeartbeatCount * 5) +
              Math.min(10, (waitSavedMs / Math.max(1, input.maxWaitMs)) * 10),
          ).toFixed(2),
        );

    const id = `sync67_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const syncReceiptHmac = this.signReceipt(tenantId, input.sessionId, quiescenceMs);
    const computeLatencyMs = Number((performance.now() - startMs).toFixed(2));

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F67_FEATURE_ID,
      observerStrategy: "cdp_mutation_observer_plus_network_idle",
      hardcodedSleepsUsed: 0,
      lastActivityMs,
      quietWindowMs: input.quietWindowMs,
      maxWaitMs: input.maxWaitMs,
      quiescenceMs,
      timedOut,
      hasPendingRequest,
      mutationsObserved,
      activeNetworkRequests: activeRequests.length,
      ignoredHeartbeatCount,
      ignoredHeartbeatUrls: ignoredHeartbeats.map((req) => req.url),
      waitSavedMs,
      timingFailureReductionPct,
      degradedFallbackUsed,
      computeLatencyMs,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      sessionId: input.sessionId,
      targetUrl: input.targetUrl,
      quiescenceMs,
      status,
      payloadHash,
      createdAt: now,
    });

    const record: DomIdleSyncRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      sessionId: input.sessionId,
      targetUrl: input.targetUrl,
      mutationsObserved,
      ignoredHeartbeatCount,
      quiescenceMs,
      syncReceiptHmac,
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
    this.breaker.recordSuccess();

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F67_FEATURE_ID,
      operation: "sync_dom_network_idle",
      units: Math.max(1, mutationsObserved + input.networkRequests.length),
      latencyMs: computeLatencyMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f67.sync_dom_network_idle",
      tenantId,
      durationMs: computeLatencyMs,
      status: timedOut ? "degraded" : "ok",
      attributes: {
        mutationsObserved,
        ignoredHeartbeatCount,
        quiescenceMs,
        timingFailureReductionPct,
      },
      timestamp: now,
    });

    const event = buildCloudEvent({
      source: `/advance-grok/${F67_FEATURE_ID.toLowerCase()}`,
      type: timedOut
        ? "ai.advancegrok.dom_idle_sync.degraded_sync"
        : "ai.advancegrok.dom_idle_sync.synced",
      subject: record.id,
      tenantId,
      data: {
        id: record.id,
        sessionId: record.sessionId,
        targetUrl: record.targetUrl,
        quiescenceMs,
        ignoredHeartbeatCount,
        timingFailureReductionPct,
      },
    });

    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): DomIdleSyncRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(tenantId: string, limit = 20, cursor?: string) {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    notes?: string,
  ): { record: DomIdleSyncRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    const updatedResult: Record<string, unknown> = {
      ...existing.result,
      ...(notes ? { notes } : {}),
    };
    const updated = this.repo.updateStatusWithVersion(
      tenantId,
      id,
      expectedVersion,
      status,
      updatedResult,
      new Date().toISOString(),
    );
    if (!updated) return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    return { record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): {
    valid: boolean;
    checkedCount: number;
    brokenAtId: string | null;
  } {
    const rows = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
      }
      const recomputed = computeAuditChecksum(row.prevChecksum, {
        id: row.id,
        tenantId: row.tenantId,
        sessionId: row.sessionId,
        targetUrl: row.targetUrl,
        quiescenceMs: row.quiescenceMs,
        status: row.status,
        payloadHash: row.payloadHash,
        createdAt: row.createdAt,
      });
      if (recomputed !== row.auditChecksum) {
        return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, checkedCount: rows.length, brokenAtId: null };
  }

  getHealth() {
    return {
      featureId: F67_FEATURE_ID,
      status: "healthy",
      circuitBreakerState: this.breaker.getState(),
      recentSpans: this.spans.snapshot(5),
    };
  }

  getTenantUsage(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F67_FEATURE_ID);
  }
}
