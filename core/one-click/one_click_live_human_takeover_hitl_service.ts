import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  getValidatedSigningSecret,
  hmacSha256Hex,
  recordImmutableUsage,
  sha256Hex,
  type CircuitState,
} from "../../server/prod/batch1-runtime.ts";
import { HitlTakeoverRepository } from "./one_click_live_human_takeover_hitl_adapter.ts";
import {
  F04_API_BASE,
  F04_EVENT_TYPE,
  F04_FEATURE_ID,
  type ConfidenceBand,
  type ConfidenceCalibration,
  type CreateHitlSessionInput,
  type GroundedSpanVerification,
  type GroundingSummary,
  type HandoffTransitionEntry,
  type HitlCloudEvent,
  type HitlHandoffStatus,
  type HitlReason,
  type HitlSessionRecord,
  type HitlSessionResult,
  type SourceSpan,
  type UpdateHitlHandoffInput,
  type WebhookDispatchArtifact,
} from "./one_click_live_human_takeover_hitl_schema.ts";

export const VALID_HANDOFF_TRANSITIONS: Readonly<
  Record<HitlHandoffStatus, readonly HitlHandoffStatus[]>
> = {
  awaiting_human: ["human_active", "aborted"],
  human_active: ["resumed_bot", "aborted"],
  resumed_bot: [],
  aborted: [],
};

const REASON_RISK_PENALTY: Readonly<Record<HitlReason, number>> = {
  captcha: 0.08,
  payment_approval: 0.2,
  destructive_action: 0.25,
  low_confidence: 0.15,
  manual_override: 0.05,
};

export function isValidHandoffTransition(
  current: HitlHandoffStatus,
  next: HitlHandoffStatus,
): boolean {
  return VALID_HANDOFF_TRANSITIONS[current].includes(next);
}

export function verifySourceSpans(sourceSpans: readonly SourceSpan[]): GroundingSummary {
  const spans: GroundedSpanVerification[] = sourceSpans.map((span) => {
    const trimmedSelector = span.selector.trim();
    const trimmedText = span.text.trim();
    const spanLength = span.endOffset - span.startOffset;

    let grounded = true;
    let reason: string | undefined;

    if (trimmedSelector.length === 0) {
      grounded = false;
      reason = "Empty selector after trimming.";
    } else if (trimmedText.length === 0) {
      grounded = false;
      reason = "Empty text snippet after trimming.";
    } else if (span.endOffset < span.startOffset) {
      grounded = false;
      reason = "endOffset must be greater than or equal to startOffset.";
    } else if (spanLength > 0 && spanLength > trimmedText.length * 4) {
      grounded = false;
      reason = "Offset window exceeds plausible text span bounds.";
    }

    const spanHash = sha256Hex(
      canonicalJson({
        selector: trimmedSelector,
        text: trimmedText,
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      }),
    );

    return {
      selector: trimmedSelector,
      startOffset: span.startOffset,
      endOffset: span.endOffset,
      textLength: trimmedText.length,
      grounded,
      ...(reason !== undefined ? { reason } : {}),
      spanHash,
    };
  });

  const verifiedSpanCount = spans.filter((item) => item.grounded).length;
  const totalSpanCount = spans.length;
  const groundingScore =
    totalSpanCount > 0 ? Number((verifiedSpanCount / totalSpanCount).toFixed(4)) : 0;

  return {
    verifiedSpanCount,
    totalSpanCount,
    groundingScore,
    spans,
  };
}

export function calibrateConfidence(
  rawConfidence: number,
  reason: HitlReason,
  groundingScore: number,
): ConfidenceCalibration {
  const reasonPenalty = REASON_RISK_PENALTY[reason];
  const clampedRaw = Math.max(0, Math.min(1, rawConfidence));
  const clampedGrounding = Math.max(0, Math.min(1, groundingScore));

  // Weighted calibration blending raw model confidence and verified source-span grounding,
  // then subtracting reason-specific risk penalty.
  const blended = clampedRaw * 0.72 + clampedGrounding * 0.28 - reasonPenalty;
  const calibratedConfidence = Number(Math.max(0, Math.min(1, blended)).toFixed(4));

  let confidenceBand: ConfidenceBand;
  if (calibratedConfidence >= 0.8) {
    confidenceBand = "high";
  } else if (calibratedConfidence >= 0.55) {
    confidenceBand = "medium";
  } else if (calibratedConfidence >= 0.3) {
    confidenceBand = "low";
  } else {
    confidenceBand = "critical";
  }

  const requiresImmediateEscalation =
    reason === "payment_approval" ||
    reason === "destructive_action" ||
    calibratedConfidence < 0.55 ||
    clampedGrounding < 0.5;

  return {
    rawConfidence: Number(clampedRaw.toFixed(4)),
    calibratedConfidence,
    confidenceBand,
    requiresImmediateEscalation,
    reasonPenalty,
  };
}

export interface HitlTakeoverServiceOptions {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
  rateLimitRefillPerSecond?: number;
  circuitFailureThreshold?: number;
  circuitWindowMs?: number;
  circuitCooldownMs?: number;
}

export type CreateHitlSessionOutcome =
  | {
      ok: true;
      status: 200 | 201;
      idempotentReplay: boolean;
      record: HitlSessionRecord;
      event: HitlCloudEvent;
    }
  | {
      ok: false;
      status: 409 | 429 | 500;
      code: string;
      error: string;
      retryAfterSec?: number;
    };

export type GetHitlSessionOutcome =
  | { ok: true; record: HitlSessionRecord }
  | { ok: false; status: 404; code: string; error: string };

export type UpdateHitlHandoffOutcome =
  | {
      ok: true;
      record: HitlSessionRecord;
      event: HitlCloudEvent;
    }
  | {
      ok: false;
      status: 404 | 409 | 429;
      code: string;
      error: string;
      retryAfterSec?: number;
    };

export type DeleteHitlSessionOutcome =
  | { ok: true; id: string }
  | { ok: false; status: 404; code: string; error: string };

export class HitlTakeoverService {
  private readonly db: DatabaseSync;
  private readonly repo: HitlTakeoverRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;

  constructor(options: HitlTakeoverServiceOptions) {
    this.db = options.db;
    this.repo = new HitlTakeoverRepository(options.db);
    this.env = options.env ?? process.env;
    this.limiter = new TenantTokenBucketLimiter(
      options.rateLimitCapacity ?? 30,
      options.rateLimitRefillPerSecond ?? 10,
    );
    this.circuitBreaker = new SlidingWindowCircuitBreaker(
      options.circuitFailureThreshold ?? 3,
      options.circuitWindowMs ?? 30_000,
      options.circuitCooldownMs ?? 15_000,
    );
  }

  public getCircuitState(): CircuitState {
    return this.circuitBreaker.getState();
  }

  public listSessions(tenantId: string, limit = 50): HitlSessionRecord[] {
    const startMs = Date.now();
    const items = this.repo.listByTenant(tenantId, limit);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F04_FEATURE_ID,
      operation: "hitl.list",
      units: 1,
      latencyMs: Date.now() - startMs,
    });
    return items;
  }

  public getSession(tenantId: string, id: string): GetHitlSessionOutcome {
    const startMs = Date.now();
    const record = this.repo.findById(tenantId, id);
    if (!record) {
      return {
        ok: false,
        status: 404,
        code: "HITL_SESSION_NOT_FOUND",
        error: `HITL takeover session ${id} not found.`,
      };
    }
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F04_FEATURE_ID,
      operation: "hitl.read",
      units: 1,
      latencyMs: Date.now() - startMs,
    });
    return { ok: true, record };
  }

  public createSession(
    tenantId: string,
    actorId: string,
    input: CreateHitlSessionInput,
  ): CreateHitlSessionOutcome {
    const startMs = Date.now();

    const rate = this.limiter.consume(tenantId, 1);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Tenant rate limit exceeded for HITL takeover requests.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: `Idempotency key "${input.idempotencyKey}" already used with a different payload.`,
        };
      }
      const replayEvent = buildCloudEvent(F04_EVENT_TYPE, F04_API_BASE, tenantId, {
        sessionId: existing.id,
        runId: existing.payload.runId,
        reason: existing.payload.reason,
        handoffStatus: existing.handoffStatus,
        confidenceScore: existing.confidenceScore,
        version: existing.version,
        degradedFallbackUsed: existing.degradedFallbackUsed,
        auditChecksum: existing.auditChecksum,
      });
      return {
        ok: true,
        status: 200,
        idempotentReplay: true,
        record: existing,
        event: replayEvent,
      };
    }

    let signingSecret: string;
    try {
      signingSecret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    } catch (error) {
      return {
        ok: false,
        status: 500,
        code: "SIGNING_SECRET_MISCONFIGURED",
        error: error instanceof Error ? error.message : "Invalid signing secret configuration.",
      };
    }

    const nowIso = new Date().toISOString();
    const id = `hitl_${randomUUID()}`;
    const grounding = verifySourceSpans(input.sourceSpans);
    const calibration = calibrateConfidence(
      input.rawConfidence,
      input.reason,
      grounding.groundingScore,
    );

    let degradedFallbackUsed = false;
    let fallbackReason: string | undefined;

    if (input.simulatePoolDegraded) {
      const nextCircuitState = this.circuitBreaker.recordFailure();
      degradedFallbackUsed = true;
      fallbackReason =
        nextCircuitState === "open"
          ? "Operator pool degraded; circuit breaker opened and queued local fallback."
          : "Operator pool degraded; routed to signed local fallback queue.";
    } else if (!this.circuitBreaker.allowRequest()) {
      degradedFallbackUsed = true;
      fallbackReason = "Circuit breaker open; bypassed live operator pool via local fallback queue.";
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const handoffStatus: HitlHandoffStatus = "awaiting_human";
    const status = degradedFallbackUsed ? "degraded_fallback" : "active";
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      `${status}:${handoffStatus}`,
    );

    const event = buildCloudEvent(F04_EVENT_TYPE, F04_API_BASE, tenantId, {
      sessionId: id,
      runId: input.runId,
      reason: input.reason,
      handoffStatus,
      confidenceScore: calibration.calibratedConfidence,
      version: 1,
      degradedFallbackUsed,
      auditChecksum,
    });

    const targetUrl = input.webhookUrl ?? `internal://hitl-queue/${id}`;
    const canonicalWebhookPayload = canonicalJson({
      eventId: event.id,
      featureId: F04_FEATURE_ID,
      sessionId: id,
      tenantId,
      runId: input.runId,
      reason: input.reason,
      handoffStatus,
      calibratedConfidence: calibration.calibratedConfidence,
      groundingScore: grounding.groundingScore,
      degradedFallbackUsed,
      timestamp: nowIso,
    });
    const signatureHex = hmacSha256Hex(signingSecret, canonicalWebhookPayload);

    const webhookDispatch: WebhookDispatchArtifact = {
      targetUrl,
      deliveryMode: degradedFallbackUsed ? "degraded_local_queue" : "signed_webhook",
      signatureAlgorithm: "HMAC-SHA256",
      signatureHeader: "X-Kestrel-Signature-256",
      timestamp: nowIso,
      canonicalPayload: canonicalWebhookPayload,
      signatureHex,
    };

    const initialTransition: HandoffTransitionEntry = {
      from: null,
      to: handoffStatus,
      actorId,
      at: nowIso,
    };

    const result: HitlSessionResult = {
      calibration,
      grounding,
      webhookDispatch,
      transitions: [initialTransition],
      cloudEventId: event.id,
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    };

    const record: HitlSessionRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      handoffStatus,
      confidenceScore: calibration.calibratedConfidence,
      status,
      version: 1,
      payload: input,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.repo.insert(record);

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F04_FEATURE_ID,
      operation: "hitl.create",
      units: Math.max(1, input.sourceSpans.length),
      latencyMs: Date.now() - startMs,
    });

    return {
      ok: true,
      status: 201,
      idempotentReplay: false,
      record,
      event,
    };
  }

  public transitionHandoff(
    tenantId: string,
    actorId: string,
    id: string,
    input: UpdateHitlHandoffInput,
  ): UpdateHitlHandoffOutcome {
    const startMs = Date.now();

    const rate = this.limiter.consume(tenantId, 1);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Tenant rate limit exceeded for HITL handoff transition.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "HITL_SESSION_NOT_FOUND",
        error: `HITL takeover session ${id} not found.`,
      };
    }

    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Optimistic lock failed: expected version ${input.expectedVersion}, actual version is ${existing.version}.`,
      };
    }

    if (!isValidHandoffTransition(existing.handoffStatus, input.handoffStatus)) {
      return {
        ok: false,
        status: 409,
        code: "INVALID_HANDOFF_TRANSITION",
        error: `Invalid handoff state transition from "${existing.handoffStatus}" to "${input.handoffStatus}".`,
      };
    }

    const nowIso = new Date().toISOString();
    const nextStatus =
      input.handoffStatus === "resumed_bot" || input.handoffStatus === "aborted"
        ? "completed"
        : existing.degradedFallbackUsed
          ? "degraded_fallback"
          : "active";

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotencyKey,
      existing.payloadHash,
      `${nextStatus}:${input.handoffStatus}:v${existing.version + 1}`,
    );

    const event = buildCloudEvent(F04_EVENT_TYPE, F04_API_BASE, tenantId, {
      sessionId: existing.id,
      runId: existing.payload.runId,
      reason: existing.payload.reason,
      handoffStatus: input.handoffStatus,
      confidenceScore: existing.confidenceScore,
      version: existing.version + 1,
      degradedFallbackUsed: existing.degradedFallbackUsed,
      auditChecksum,
    });

    const transitionEntry: HandoffTransitionEntry = {
      from: existing.handoffStatus,
      to: input.handoffStatus,
      actorId,
      ...(input.operatorNote !== undefined ? { operatorNote: input.operatorNote } : {}),
      at: nowIso,
    };

    const nextResult: HitlSessionResult = {
      ...existing.result,
      transitions: [...existing.result.transitions, transitionEntry],
      cloudEventId: event.id,
    };

    const updated = this.repo.updateWithOptimisticLock({
      id: existing.id,
      tenantId,
      expectedVersion: input.expectedVersion,
      handoffStatus: input.handoffStatus,
      status: nextStatus,
      result: nextResult,
      prevChecksum,
      auditChecksum,
      updatedAt: nowIso,
    });

    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: "Concurrent update detected during optimistic lock transition.",
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F04_FEATURE_ID,
      operation: "hitl.handoff_transition",
      units: 1,
      latencyMs: Date.now() - startMs,
    });

    return {
      ok: true,
      record: updated,
      event,
    };
  }

  public deleteSession(tenantId: string, id: string): DeleteHitlSessionOutcome {
    const startMs = Date.now();
    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        code: "HITL_SESSION_NOT_FOUND",
        error: `HITL takeover session ${id} not found.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F04_FEATURE_ID,
      operation: "hitl.delete",
      units: 1,
      latencyMs: Date.now() - startMs,
    });

    return { ok: true, id };
  }
}
