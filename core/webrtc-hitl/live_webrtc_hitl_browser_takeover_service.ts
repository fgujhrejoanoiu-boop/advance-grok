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
import { HitlTakeoverRepository } from "./live_webrtc_hitl_browser_takeover_adapter.ts";
import {
  F46_CONTRACT,
  F46_EVENT_TYPE,
  F46_FEATURE_ID,
  type CreateHitlTakeoverInput,
  type HitlTakeoverRecord,
} from "./live_webrtc_hitl_browser_takeover_schema.ts";

export class HitlTakeoverService {
  private readonly db: DatabaseSync;
  private readonly repo: HitlTakeoverRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new HitlTakeoverRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signHandbackToken(tenantId: string, sessionId: string, operatorId: string): string {
    return hmacSha256Hex(this.getSigningSecret(), `${tenantId}:${sessionId}:${operatorId}:handback`);
  }

  verifyHandbackToken(
    tenantId: string,
    sessionId: string,
    operatorId: string,
    tokenHex: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${sessionId}:${operatorId}:handback`,
      tokenHex,
    );
  }

  attachTakeover(
    tenantId: string,
    input: CreateHitlTakeoverInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: HitlTakeoverRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 403 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    const allowed = F46_CONTRACT.allowedOperatorRoles as readonly string[];
    if (!allowed.includes(input.operatorRole)) {
      return { status: 403, error: "OPERATOR_RBAC_DENIED" };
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
        event: buildCloudEvent(F46_EVENT_TYPE, `/tenants/${tenantId}/${F46_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "WEBRTC_SIGNALING_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope("CIRCUIT_OPEN", "WebRTC signaling circuit breaker is open", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "WEBRTC_ATTACH_FAILED",
        ses2: buildSes2ErrorEnvelope("UPSTREAM_ERROR", "Simulated WebRTC ICE/CDP attach failure", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    this.circuitBreaker.recordSuccess();

    const measuredMs = Number((performance.now() - startMs).toFixed(2));
    const attachLatencyMs =
      input.simulateAttachLatencyMs !== undefined ? input.simulateAttachLatencyMs : measuredMs;
    const slaTimeoutAlert = input.idleSecondsElapsed >= input.slaTimeoutSeconds;
    const degradedFallbackUsed = attachLatencyMs > F46_CONTRACT.maxAttachLatencyMs || !input.cdpInputMuxEnabled;
    const status = slaTimeoutAlert ? "sla_timeout" : "attached";
    const handbackTokenHmac = this.signHandbackToken(tenantId, input.sessionId, input.operatorId);
    const now = new Date().toISOString();
    const id = `f46-${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const result: Record<string, unknown> = {
      webrtcStreamReady: true,
      cdpInputMuxEnabled: input.cdpInputMuxEnabled,
      iceServersCount: input.webrtcIceServersCount,
      pauseReason: input.pauseReason,
      attachLatencyMs,
      attachSlaMet: attachLatencyMs <= F46_CONTRACT.maxAttachLatencyMs,
      slaTimeoutAlert,
      idleSecondsElapsed: input.idleSecondsElapsed,
      slaTimeoutSeconds: input.slaTimeoutSeconds,
      resumeAgentReady: !slaTimeoutAlert,
    };
    const auditChecksum = computeAuditChecksum(prevChecksum, tenantId, input.idempotencyKey, payloadHash, status);

    const record: HitlTakeoverRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      sessionId: input.sessionId,
      operatorId: input.operatorId,
      operatorRole: input.operatorRole,
      attachLatencyMs,
      slaTimeoutAlert,
      handbackTokenHmac,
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
      featureId: F46_FEATURE_ID,
      operation: "r15.f46.webrtc_hitl.attach",
      units: 1,
      latencyMs: attachLatencyMs,
    });
    this.spanBuffer.record({
      featureId: F46_FEATURE_ID,
      operation: "r15.f46.webrtc_hitl.attach",
      tenantId,
      status: "ok",
      durationMs: attachLatencyMs,
      attributes: { sessionId: input.sessionId, slaTimeoutAlert },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F46_EVENT_TYPE, `/tenants/${tenantId}/${F46_FEATURE_ID}`, tenantId, {
        id,
        sessionId: input.sessionId,
        status,
        slaTimeoutAlert,
      }),
    };
  }

  getById(tenantId: string, id: string): HitlTakeoverRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: HitlTakeoverRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    resumeNotes?: string,
  ): { record: HitlTakeoverRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = {
      ...existing.result,
      resumeAgentReady: status === "handback_ready" || status === "resumed_agent",
      ...(resumeNotes !== undefined ? { resumeNotes } : {}),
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
      const recomputed = computeAuditChecksum(expectedPrev, row.tenantId, row.idempotencyKey, row.payloadHash, row.status === "attached" || row.status === "sla_timeout" ? row.status : row.slaTimeoutAlert ? "sla_timeout" : "attached");
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length, brokenAtId: null };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F46_FEATURE_ID,
      status: "ok",
      maxAttachLatencyMs: F46_CONTRACT.maxAttachLatencyMs,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
