import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch15FeatureFlag,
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
} from "../../server/prod/batch15-runtime.ts";
import { CaptchaHumanQueueRepository } from "./compliant_challenge_captcha_human_queue_adapter.ts";
import {
  F74_FEATURE_ID,
  type CaptchaHumanQueueRecord,
  type CreateCaptchaQueueInput,
} from "./compliant_challenge_captcha_human_queue_schema.ts";

export const F74_MEDIAN_HANDBACK_SLA_SECONDS = 30;
export const F74_BACKLOG_SLA_ALERT_THRESHOLD = 10;

export interface CaptchaQueueOutcome {
  status: 200 | 201;
  replayed: boolean;
  record: CaptchaHumanQueueRecord;
  event: CloudEventEnvelope;
}

export interface CaptchaQueueErrorOutcome {
  status: 400 | 404 | 409 | 429 | 503;
  error: string;
  ses2?: Ses2ErrorEnvelope;
}

export class CaptchaHumanQueueService {
  private readonly db: DatabaseSync;
  private readonly repo: CaptchaHumanQueueRepository;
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
    this.repo = new CaptchaHumanQueueRepository(db);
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

  private signReceipt(tenantId: string, sessionId: string, webrtcRoomId: string): string {
    return hmacSha256Hex(
      this.signingSecret,
      canonicalJson({ featureId: F74_FEATURE_ID, tenantId, sessionId, webrtcRoomId }),
    );
  }

  verifyReceipt(
    tenantId: string,
    sessionId: string,
    webrtcRoomId: string,
    providedHmac: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.signingSecret,
      canonicalJson({ featureId: F74_FEATURE_ID, tenantId, sessionId, webrtcRoomId }),
      providedHmac,
    );
  }

  enqueueChallenge(
    tenantId: string,
    input: CreateCaptchaQueueInput,
  ): CaptchaQueueOutcome | CaptchaQueueErrorOutcome {
    const startMs = performance.now();

    if (!evaluateBatch15FeatureFlag("r15.f74.compliant_captcha_human_queue")) {
      return { status: 503, error: "FEATURE_FLAG_DISABLED" };
    }

    if (!this.limiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    if (!this.breaker.allowRequest()) {
      return {
        status: 503,
        error: "CIRCUIT_BREAKER_OPEN",
        ses2: buildSes2ErrorEnvelope(
          "CIRCUIT_BREAKER_OPEN",
          "Compliant CAPTCHA human queue temporarily unavailable",
          { retryable: true },
        ),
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
        event: buildCloudEvent(
          "ai.advancegrok.captcha_queue.replayed",
          `/advance-grok/${F74_FEATURE_ID.toLowerCase()}`,
          tenantId,
          {
            id: existing.id,
            sessionId: existing.sessionId,
            webrtcRoomId: existing.webrtcRoomId,
            slaAlertTriggered: existing.slaAlertTriggered,
          },
        ),
      };
    }

    // Compliant auto-pause -> F46 WebRTC operator room provisioning (zero illegal bypasses)
    const roomToken = sha256Hex(`${tenantId}:${input.sessionId}:${input.challengeType}`).slice(0, 12);
    const webrtcRoomId = `rtc-f46-${roomToken}`;
    const slaAlertTriggered = input.queueDepth >= F74_BACKLOG_SLA_ALERT_THRESHOLD;
    const queueDelayPenalty = slaAlertTriggered ? Math.min(8, Math.floor((input.queueDepth - 9) * 0.5)) : 0;
    const handbackSeconds = Number((input.targetHandbackSeconds + queueDelayPenalty).toFixed(2));
    const within30sSla = handbackSeconds < F74_MEDIAN_HANDBACK_SLA_SECONDS;
    const status = within30sSla ? "queued" : "sla_breached";

    const id = `cq74_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const queueReceiptHmac = this.signReceipt(tenantId, input.sessionId, webrtcRoomId);

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F74_FEATURE_ID,
      sessionId: input.sessionId,
      challengeType: input.challengeType,
      autoPaused: true,
      complianceMode: "human_only_compliant",
      illegalBypassRejected: true,
      webrtcRoomId,
      webrtcProvisioner: "F46",
      webrtcJoinUrl: `wss://rtc.advance-grok.internal/f46/rooms/${webrtcRoomId}`,
      queueDepth: input.queueDepth,
      targetHandbackSeconds: input.targetHandbackSeconds,
      handbackSeconds,
      medianHandbackSlaSeconds: F74_MEDIAN_HANDBACK_SLA_SECONDS,
      within30sSla,
      slaAlertThreshold: F74_BACKLOG_SLA_ALERT_THRESHOLD,
      slaAlertTriggered,
      webhookAlertDispatched: slaAlertTriggered
        ? {
            triggered: true,
            reason: "QUEUE_BACKLOG_THRESHOLD_EXCEEDED",
            queueDepth: input.queueDepth,
            webhookAlertUrl: input.webhookAlertUrl ?? null,
            emittedAt: now,
          }
        : null,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      sessionId: input.sessionId,
      challengeType: input.challengeType,
      webrtcRoomId,
      handbackSeconds,
      slaAlertTriggered,
      status,
      payloadHash,
      createdAt: now,
    });

    const record: CaptchaHumanQueueRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      sessionId: input.sessionId,
      challengeType: input.challengeType,
      webrtcRoomId,
      handbackSeconds,
      slaAlertTriggered,
      queueReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: slaAlertTriggered,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    const latencyMs = Number((performance.now() - startMs).toFixed(2));

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F74_FEATURE_ID,
      operation: "enqueue_captcha_human_queue",
      units: 1,
      latencyMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f74.enqueue_captcha_human_queue",
      tenantId,
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        challengeType: input.challengeType,
        webrtcRoomId,
        handbackSeconds,
        slaAlertTriggered,
        within30sSla,
      },
      timestamp: now,
    });

    const event = buildCloudEvent(
      slaAlertTriggered
        ? "ai.advancegrok.captcha_queue.sla_alert"
        : "ai.advancegrok.captcha_queue.enqueued",
      `/advance-grok/${F74_FEATURE_ID.toLowerCase()}`,
      tenantId,
      {
        id: record.id,
        sessionId: record.sessionId,
        challengeType: record.challengeType,
        webrtcRoomId: record.webrtcRoomId,
        handbackSeconds: record.handbackSeconds,
        slaAlertTriggered,
        within30sSla,
      },
    );

    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): CaptchaHumanQueueRecord | null {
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
  ): { record: CaptchaHumanQueueRecord } | { status: 404 | 409; error: string } {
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
        challengeType: row.challengeType,
        webrtcRoomId: row.webrtcRoomId,
        handbackSeconds: row.handbackSeconds,
        slaAlertTriggered: row.slaAlertTriggered,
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
      featureId: F74_FEATURE_ID,
      status: "healthy",
      complianceMode: "human_only_compliant",
      medianHandbackSlaSeconds: F74_MEDIAN_HANDBACK_SLA_SECONDS,
      slaAlertThreshold: F74_BACKLOG_SLA_ALERT_THRESHOLD,
      circuitBreakerState: this.breaker.getState(),
      recentSpans: this.spans.snapshot(5),
    };
  }

  getTenantUsage(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F74_FEATURE_ID);
  }
}
