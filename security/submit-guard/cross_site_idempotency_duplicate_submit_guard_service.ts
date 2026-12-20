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
import { CrossSiteIdempotencyRepository } from "./cross_site_idempotency_duplicate_submit_guard_adapter.ts";
import {
  F69_FEATURE_ID,
  type CreateDuplicateSubmitGuardInput,
  type CrossSiteIdempotencyRecord,
} from "./cross_site_idempotency_duplicate_submit_guard_schema.ts";

export interface SubmitGuardOutcome {
  status: 200 | 201;
  replayed: boolean;
  record: CrossSiteIdempotencyRecord;
  event: CloudEventEnvelope;
}

export interface SubmitGuardErrorOutcome {
  status: 400 | 404 | 409 | 429 | 503;
  error: string;
  ses2?: Ses2ErrorEnvelope;
}

export class CrossSiteIdempotencyService {
  private readonly db: DatabaseSync;
  private readonly repo: CrossSiteIdempotencyRepository;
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
    this.repo = new CrossSiteIdempotencyRepository(db);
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

  private signReceipt(tenantId: string, targetOrigin: string, actionHash: string): string {
    return hmacSha256Hex(
      this.signingSecret,
      canonicalJson({ featureId: F69_FEATURE_ID, tenantId, targetOrigin, actionHash }),
    );
  }

  verifyReceipt(
    tenantId: string,
    targetOrigin: string,
    actionHash: string,
    providedHmac: string,
  ): boolean {
    const expected = this.signReceipt(tenantId, targetOrigin, actionHash);
    return (
      verifyHmacSha256Hex(
        this.signingSecret,
        canonicalJson({ featureId: F69_FEATURE_ID, tenantId, targetOrigin, actionHash }),
        providedHmac,
      ) && expected.length === providedHmac.length
    );
  }

  evaluateSubmit(
    tenantId: string,
    input: CreateDuplicateSubmitGuardInput,
  ): SubmitGuardOutcome | SubmitGuardErrorOutcome {
    const startMs = performance.now();

    if (!evaluateBatch14FeatureFlag("r15.f69.cross_site_idempotency_guard")) {
      return { status: 503, error: "FEATURE_FLAG_DISABLED" };
    }

    if (!this.limiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    if (!this.breaker.allowRequest()) {
      return {
        status: 503,
        error: "CIRCUIT_BREAKER_OPEN",
        ses2: buildSes2ErrorEnvelope("CIRCUIT_BREAKER_OPEN", "Cross-site idempotency guard temporarily unavailable", { retryable: true }),
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existingByKey = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existingByKey) {
      if (existingByKey.payloadHash !== payloadHash) {
        return { status: 409, error: "IDEMPOTENCY_KEY_CONFLICT" };
      }
      return {
        status: 200,
        replayed: true,
        record: existingByKey,
        event: buildCloudEvent({
          source: `/advance-grok/${F69_FEATURE_ID.toLowerCase()}`,
          type: "ai.advancegrok.submit_guard.replayed",
          subject: existingByKey.id,
          tenantId,
          data: {
            id: existingByKey.id,
            targetOrigin: existingByKey.targetOrigin,
            actionHash: existingByKey.actionHash,
            duplicateBlocked: existingByKey.duplicateBlocked,
            status: existingByKey.status,
          },
        }),
      };
    }

    const actionHash = sha256Hex(
      canonicalJson({
        targetOrigin: input.targetOrigin,
        actionKind: input.actionKind,
        actionPayload: input.actionPayload,
      }),
    );

    const existingByAction = this.repo.findByActionHash(
      tenantId,
      input.targetOrigin,
      actionHash,
    );

    let duplicateBlocked = false;
    let hitlF46Paused = false;
    let confirmationVerified = false;
    let status: string;
    let allowSubmit: boolean;
    let existingRecordId: string | null = null;
    let hitlF46Token: string | null = null;
    let reason: string;

    if (existingByAction && existingByAction.idempotencyKey !== input.idempotencyKey) {
      duplicateBlocked = true;
      status = "duplicate_blocked";
      allowSubmit = false;
      existingRecordId = existingByAction.id;
      reason = "DUPLICATE_ACTION_HASH_DETECTED";
    } else if (input.confirmationOutcome === "ambiguous") {
      hitlF46Paused = true;
      status = "paused_hitl_f46";
      allowSubmit = false;
      hitlF46Token = `hitl-f46-${sha256Hex(`${tenantId}:${input.targetOrigin}:${actionHash}`).slice(0, 16)}`;
      reason = "AMBIGUOUS_CONFIRMATION_PAUSED_HITL_F46";
    } else if (input.confirmationOutcome === "confirmed") {
      confirmationVerified = true;
      status = "confirmed";
      allowSubmit = true;
      reason = "R38_CONFIRMATION_VERIFIED";
    } else {
      status = "failed";
      allowSubmit = false;
      reason = "CONFIRMATION_FAILED";
    }

    const id = `sg69_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const guardReceiptHmac = this.signReceipt(tenantId, input.targetOrigin, actionHash);
    const latencyMs = Number((performance.now() - startMs).toFixed(2));

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F69_FEATURE_ID,
      actionKind: input.actionKind,
      actionHash,
      allowSubmit,
      duplicateBlocked,
      existingRecordId,
      hitlF46Paused,
      hitlF46Token,
      confirmationVerified,
      r38ConfirmationVerified: confirmationVerified,
      confirmationOutcome: input.confirmationOutcome,
      confirmationPageLength: input.confirmationPageText?.length ?? 0,
      reason,
      latencyMs,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      targetOrigin: input.targetOrigin,
      actionHash,
      duplicateBlocked,
      hitlF46Paused,
      confirmationVerified,
      status,
      payloadHash,
      createdAt: now,
    });

    const record: CrossSiteIdempotencyRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      targetOrigin: input.targetOrigin,
      actionHash,
      duplicateBlocked,
      hitlF46Paused,
      confirmationVerified,
      guardReceiptHmac,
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
      featureId: F69_FEATURE_ID,
      operation: "evaluate_submit_guard",
      units: 1,
      latencyMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f69.evaluate_submit_guard",
      tenantId,
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        targetOrigin: input.targetOrigin,
        actionKind: input.actionKind,
        duplicateBlocked,
        hitlF46Paused,
        confirmationVerified,
      },
      timestamp: now,
    });

    const eventType = duplicateBlocked
      ? "ai.advancegrok.submit_guard.duplicate_blocked"
      : hitlF46Paused
        ? "ai.advancegrok.submit_guard.paused_hitl_f46"
        : "ai.advancegrok.submit_guard.evaluated";

    const event = buildCloudEvent({
      source: `/advance-grok/${F69_FEATURE_ID.toLowerCase()}`,
      type: eventType,
      subject: record.id,
      tenantId,
      data: {
        id: record.id,
        targetOrigin: record.targetOrigin,
        actionHash: record.actionHash,
        duplicateBlocked,
        hitlF46Paused,
        confirmationVerified,
        allowSubmit,
        existingRecordId,
      },
    });

    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): CrossSiteIdempotencyRecord | null {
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
    resolutionNotes?: string,
  ): { record: CrossSiteIdempotencyRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    const updatedResult: Record<string, unknown> = {
      ...existing.result,
      ...(resolutionNotes ? { resolutionNotes } : {}),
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
        targetOrigin: row.targetOrigin,
        actionHash: row.actionHash,
        duplicateBlocked: row.duplicateBlocked,
        hitlF46Paused: row.hitlF46Paused,
        confirmationVerified: row.confirmationVerified,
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
      featureId: F69_FEATURE_ID,
      status: "healthy",
      circuitBreakerState: this.breaker.getState(),
      recentSpans: this.spans.snapshot(5),
    };
  }

  getTenantUsage(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F69_FEATURE_ID);
  }
}
