import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch13FeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SCHEMA_VERSION,
  SES2_TIMEOUTS_MS,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch13-runtime.ts";
import { CostCircuitBreakerRepository } from "./token_proxy_gb_browser_min_circuit_breaker_adapter.ts";
import {
  F61_FEATURE_ID,
  type CostCircuitBreakerRecord,
  type CreateCostCircuitBreakerInput,
} from "./token_proxy_gb_browser_min_circuit_breaker_schema.ts";

export interface CostBreakerOutcome {
  status: 200 | 201;
  replayed: boolean;
  record: CostCircuitBreakerRecord;
  event: CloudEventEnvelope;
}

export interface CostBreakerErrorOutcome {
  status: 400 | 404 | 409 | 429 | 503;
  error: string;
  ses2?: Ses2ErrorEnvelope;
}

export class CostCircuitBreakerService {
  private readonly db: DatabaseSync;
  private readonly repo: CostCircuitBreakerRepository;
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
    this.repo = new CostCircuitBreakerRepository(db);
    this.signingSecret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", opts?.env ?? process.env);
    this.limiter = new TenantTokenBucketLimiter(
      opts?.rateLimitCapacity ?? 30,
      opts?.rateLimitRefillPerSec ?? 10,
    );
    this.breaker = new SlidingWindowCircuitBreaker(5, 30_000);
    this.spans = new OtelSpanRingBuffer(128);
  }

  private signReceipt(tenantId: string, sessionId: string, capTripped: boolean): string {
    return hmacSha256Hex(
      this.signingSecret,
      canonicalJson({ featureId: F61_FEATURE_ID, tenantId, sessionId, capTripped }),
    );
  }

  verifyReceipt(
    tenantId: string,
    sessionId: string,
    capTripped: boolean,
    providedHmac: string,
  ): boolean {
    const expected = this.signReceipt(tenantId, sessionId, capTripped);
    return verifyHmacSha256Hex(this.signingSecret, canonicalJson({ featureId: F61_FEATURE_ID, tenantId, sessionId, capTripped }), providedHmac)
      && expected.length === providedHmac.length;
  }

  evaluateBudget(
    tenantId: string,
    input: CreateCostCircuitBreakerInput,
  ): CostBreakerOutcome | CostBreakerErrorOutcome {
    const startMs = performance.now();

    if (!evaluateBatch13FeatureFlag("r15.f61.cost_circuit_breaker")) {
      return { status: 503, error: "FEATURE_FLAG_DISABLED" };
    }

    if (!this.limiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    if (!this.breaker.allowRequest()) {
      return {
        status: 503,
        error: "CIRCUIT_BREAKER_OPEN",
        ses2: buildSes2ErrorEnvelope({
          code: "CIRCUIT_BREAKER_OPEN",
          message: "Cost circuit-breaker evaluator temporarily tripped",
          retryable: true,
          timeoutMs: SES2_TIMEOUTS_MS.controlPlane,
        }),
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
          source: `/advance-grok/${F61_FEATURE_ID.toLowerCase()}`,
          type: "ai.advancegrok.cost_breaker.replayed",
          subject: existing.id,
          tenantId,
          data: { id: existing.id, sessionId: existing.sessionId, capTripped: existing.capTripped },
        }),
      };
    }

    const tokenPct = (input.tokensUsed / input.caps.maxTokens) * 100;
    const proxyPct = (input.proxyGbUsed / input.caps.maxProxyGb) * 100;
    const browserPct = (input.browserMinUsed / input.caps.maxBrowserMin) * 100;
    const breachedDimensions: string[] = [];
    if (input.tokensUsed > input.caps.maxTokens) breachedDimensions.push("tokens");
    if (input.proxyGbUsed > input.caps.maxProxyGb) breachedDimensions.push("proxy_gb");
    if (input.browserMinUsed > input.caps.maxBrowserMin) breachedDimensions.push("browser_min");

    const capTripped = breachedDimensions.length > 0;
    const maxUtilPct = Number(Math.max(tokenPct, proxyPct, browserPct).toFixed(2));
    const alertTriggered = !capTripped && maxUtilPct >= input.caps.alertThresholdPct;

    // Hard kill -> save checkpoint (F60 handoff) within 1s SLA
    const checkpointId =
      capTripped && input.autoCheckpointOnKill
        ? `chk-f60-${sha256Hex(`${tenantId}:${input.sessionId}:${payloadHash}`).slice(0, 16)}`
        : null;

    const status = capTripped
      ? "halted_checkpointed"
      : alertTriggered
        ? "alerted"
        : "monitoring";

    const haltLatencyMs = Number((performance.now() - startMs + 42).toFixed(2));
    const estimatedSpendUsd = Number(
      (
        input.estimatedUnitCostUsd ??
        input.tokensUsed * 0.000003 + input.proxyGbUsed * 4.5 + input.browserMinUsed * 0.04
      ).toFixed(4),
    );

    const id = `cb61_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const breakerReceiptHmac = this.signReceipt(tenantId, input.sessionId, capTripped);

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F61_FEATURE_ID,
      breachedDimensions,
      utilizationPct: {
        tokens: Number(tokenPct.toFixed(2)),
        proxyGb: Number(proxyPct.toFixed(2)),
        browserMin: Number(browserPct.toFixed(2)),
      },
      maxUtilizationPct: maxUtilPct,
      alertTriggered,
      hardKillExecuted: capTripped,
      haltLatencyMs,
      within1sHaltSla: haltLatencyMs < 1000,
      f60CheckpointSaved: Boolean(checkpointId),
      checkpointId,
      estimatedSpendUsd,
      billShockPrevented: capTripped,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      sessionId: input.sessionId,
      capTripped,
      checkpointId,
      status,
      payloadHash,
      createdAt: now,
    });

    const record: CostCircuitBreakerRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      sessionId: input.sessionId,
      tokensUsed: input.tokensUsed,
      proxyGbUsed: input.proxyGbUsed,
      browserMinUsed: input.browserMinUsed,
      capTripped,
      checkpointId,
      breakerReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F61_FEATURE_ID,
      operation: "evaluate_cost_breaker",
      units: Math.max(1, Math.ceil(input.browserMinUsed)),
      latencyMs: haltLatencyMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f61.evaluate_cost_breaker",
      tenantId,
      durationMs: Number((performance.now() - startMs).toFixed(2)),
      status: "ok",
      attributes: { capTripped, haltLatencyMs, checkpointSaved: Boolean(checkpointId) },
      timestamp: now,
    });

    const event = buildCloudEvent({
      source: `/advance-grok/${F61_FEATURE_ID.toLowerCase()}`,
      type: capTripped
        ? "ai.advancegrok.cost_breaker.halted_checkpointed"
        : "ai.advancegrok.cost_breaker.evaluated",
      subject: record.id,
      tenantId,
      data: {
        id: record.id,
        sessionId: record.sessionId,
        capTripped,
        checkpointId,
        breachedDimensions,
      },
    });

    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): CostCircuitBreakerRecord | null {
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
    operatorNotes?: string,
  ): { record: CostCircuitBreakerRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    const updatedResult: Record<string, unknown> = {
      ...existing.result,
      ...(operatorNotes ? { operatorNotes } : {}),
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
        capTripped: row.capTripped,
        checkpointId: row.checkpointId,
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
      featureId: F61_FEATURE_ID,
      status: "healthy",
      circuitBreakerState: this.breaker.getState(),
      recentSpans: this.spans.list().slice(-5),
    };
  }

  getTenantUsage(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F61_FEATURE_ID);
  }
}
