import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch4FeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SES2_TIMEOUTS_MS,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch4-runtime.ts";
import { BillingEntitlementRepository } from "./stripe_usage_metering_self_serve_billing_adapter.ts";
import {
  F20_API_BASE,
  F20_CONTRACT,
  F20_EVENT_TYPE,
  F20_FEATURE_ID,
  PLAN_TIER_QUOTAS,
  type AuditChainVerificationResult,
  type BillingEntitlementRecord,
  type BillingEntitlementStatus,
  type CheckEntitlementInput,
  type CreateBillingEntitlementInput,
  type EntitlementCheckResult,
  type PlanTier,
  type RecordWindowUsageInput,
  type StripeWebhookInput,
  type UpdateBillingEntitlementInput,
  type UsageWindowRecord,
} from "./stripe_usage_metering_self_serve_billing_schema.ts";

export const STRIPE_WEBHOOK_SECRET_ENV = "ADVANCE_GROK_STRIPE_WEBHOOK_SECRET";
export const STRIPE_REPLAY_TOLERANCE_SEC = 300;
export const DEFAULT_ENTITLEMENT_CACHE_TTL_MS = 5_000;

interface CachedEntitlementEntry {
  planTier: PlanTier;
  quotaLimit: number;
  usageConsumed: number;
  status: BillingEntitlementStatus;
  expiresAtMs: number;
}

export interface ParsedStripeSignature {
  timestamp: number;
  signatures: string[];
}

export function parseStripeSignatureHeader(
  headerValue: string | string[] | undefined,
): ParsedStripeSignature | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || typeof raw !== "string") {
    return null;
  }

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!value) continue;

    if (key === "t") {
      if (!/^\d+$/.test(value)) return null;
      const parsed = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
      timestamp = parsed;
    } else if (key === "v1") {
      if (!/^[a-fA-F0-9]{64}$/.test(value)) continue;
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) {
    return null;
  }

  return { timestamp, signatures };
}

export function signStripeWebhookPayload(
  secret: string,
  rawPayload: string,
  timestampSec = Math.floor(Date.now() / 1000),
): string {
  const signedPayload = `${timestampSec}.${rawPayload}`;
  const sig = hmacSha256Hex(secret, signedPayload);
  return `t=${timestampSec},v1=${sig}`;
}

export interface BillingMeteringServiceOptions {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  cacheTtlMs?: number;
  webhookToleranceSec?: number;
  rateLimiterCapacity?: number;
  rateLimiterRefillPerSec?: number;
  featureFlagOverrides?: Record<string, boolean>;
}

export type CreateEntitlementOutcome =
  | {
      ok: true;
      status: 201 | 200;
      replayed: boolean;
      record: BillingEntitlementRecord;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
      degradedFallbackUsed: boolean;
      ses2Error?: Ses2ErrorEnvelope;
    }
  | {
      ok: false;
      status: 409;
      code: "IDEMPOTENCY_CONFLICT";
      error: string;
    };

export type UpdateEntitlementOutcome =
  | {
      ok: true;
      status: 200;
      record: BillingEntitlementRecord;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
    }
  | {
      ok: false;
      status: 404 | 409;
      code: "NOT_FOUND" | "OPTIMISTIC_LOCK_CONFLICT";
      error: string;
    };

export type RecordUsageWindowOutcome =
  | {
      ok: true;
      status: 201;
      windowRecord: UsageWindowRecord;
      entitlement: BillingEntitlementRecord;
      totalWindowUnits: number;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
    }
  | {
      ok: false;
      status: 402 | 404 | 409;
      code: "QUOTA_EXCEEDED" | "NOT_FOUND" | "ENTITLEMENT_CANCELED";
      error: string;
      remainingUnits?: number;
      quotaLimit?: number;
      usageConsumed?: number;
    };

export type CheckEntitlementOutcome =
  | {
      ok: true;
      status: 200;
      result: EntitlementCheckResult;
    }
  | {
      ok: false;
      status: 404;
      code: "NOT_FOUND";
      error: string;
    };

export type StripeWebhookOutcome =
  | {
      ok: true;
      status: 200;
      verified: true;
      eventType: StripeWebhookInput["type"];
      stripeEventId: string;
      record: BillingEntitlementRecord;
      cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
    }
  | {
      ok: false;
      status: 401 | 404 | 409 | 500;
      code:
        | "INVALID_STRIPE_SIGNATURE"
        | "STRIPE_SIGNATURE_EXPIRED"
        | "WEBHOOK_SECRET_UNAVAILABLE"
        | "NOT_FOUND"
        | "OPTIMISTIC_LOCK_CONFLICT";
      error: string;
    };

export interface BillingHealthSnapshot {
  status: "ok" | "degraded";
  featureId: string;
  contract: string;
  circuitBreakerState: "closed" | "open" | "half-open";
  spanCount: number;
  spanCapacity: number;
  recentSpans: OtelSpanRecord[];
  featureFlags: {
    stripeHmacWebhookVerify: boolean;
    windowedEntitlementCache: boolean;
  };
  tenantUsageTotal: number;
  timeoutPolicyMs: typeof SES2_TIMEOUTS_MS;
}

export class BillingMeteringService {
  private readonly db: DatabaseSync;
  private readonly repo: BillingEntitlementRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly entitlementCache: Map<string, CachedEntitlementEntry>;
  private readonly cacheTtlMs: number;
  private readonly webhookToleranceSec: number;
  private readonly featureFlagOverrides?: Record<string, boolean>;

  constructor(options: BillingMeteringServiceOptions) {
    this.db = options.db;
    this.repo = new BillingEntitlementRepository(options.db);
    this.env = options.env ?? process.env;
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(
      options.rateLimiterCapacity ?? 30,
      options.rateLimiterRefillPerSec ?? 10,
    );
    this.spanBuffer = new OtelSpanRingBuffer(1_000);
    this.entitlementCache = new Map<string, CachedEntitlementEntry>();
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_ENTITLEMENT_CACHE_TTL_MS;
    this.webhookToleranceSec = options.webhookToleranceSec ?? STRIPE_REPLAY_TOLERANCE_SEC;
    this.featureFlagOverrides = options.featureFlagOverrides;
  }

  private cacheKey(tenantId: string, entitlementId: string): string {
    return `${tenantId}:${entitlementId}`;
  }

  public invalidateEntitlementCache(tenantId: string, entitlementId: string): void {
    this.entitlementCache.delete(this.cacheKey(tenantId, entitlementId));
  }

  public checkRateLimit(tenantId: string, cost = 1): { allowed: boolean; retryAfterSec: number } {
    return this.rateLimiter.consume(tenantId, cost);
  }

  public getHealth(tenantId: string): BillingHealthSnapshot {
    const breakerState = this.circuitBreaker.getState();
    return {
      status: breakerState === "open" ? "degraded" : "ok",
      featureId: F20_FEATURE_ID,
      contract: F20_CONTRACT,
      circuitBreakerState: breakerState,
      spanCount: this.spanBuffer.size(),
      spanCapacity: this.spanBuffer.maxCapacity(),
      recentSpans: this.spanBuffer.snapshot(10),
      featureFlags: {
        stripeHmacWebhookVerify: evaluateBatch4FeatureFlag(
          "r15.f20.stripe_hmac_webhook_verify",
          this.featureFlagOverrides,
        ),
        windowedEntitlementCache: evaluateBatch4FeatureFlag(
          "r15.f20.windowed_entitlement_cache",
          this.featureFlagOverrides,
        ),
      },
      tenantUsageTotal: getTenantUsageTotal(this.db, tenantId, F20_FEATURE_ID),
      timeoutPolicyMs: SES2_TIMEOUTS_MS,
    };
  }

  public createEntitlement(
    tenantId: string,
    input: CreateBillingEntitlementInput,
  ): CreateEntitlementOutcome {
    const startNs = process.hrtime.bigint();
    const payloadHash = sha256Hex(canonicalJson(input));

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency key already exists with a different payload.",
        };
      }
      const replayEvent = buildCloudEvent(F20_EVENT_TYPE, F20_API_BASE, tenantId, {
        action: "entitlement.replayed",
        entitlementId: existing.id,
        planTier: existing.planTier,
        quotaLimit: existing.quotaLimit,
      });
      return {
        ok: true,
        status: 200,
        replayed: true,
        record: existing,
        cloudEvent: replayEvent,
        degradedFallbackUsed: existing.degradedFallbackUsed,
      };
    }

    let degradedFallbackUsed = false;
    let ses2Error: Ses2ErrorEnvelope | undefined;

    if (input.simulateStripeDegraded === true || !this.circuitBreaker.allowRequest()) {
      if (input.simulateStripeDegraded === true) {
        this.circuitBreaker.recordFailure();
      }
      degradedFallbackUsed = true;
      ses2Error = buildSes2ErrorEnvelope(
        "OWN14",
        "Stripe billing provider unavailable; local entitlement provisioned in degraded fallback mode.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const nowIso = new Date().toISOString();
    const id = `ent_${randomUUID()}`;
    const quotaLimit = input.customQuotaLimit ?? PLAN_TIER_QUOTAS[input.planTier];
    const status: BillingEntitlementStatus = "active";
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const resultPayload: Record<string, unknown> = {
      featureId: F20_FEATURE_ID,
      contract: input.schemaVersion,
      planTier: input.planTier,
      billingWindow: input.billingWindow,
      quotaLimit,
      degradedFallbackUsed,
    };
    if (ses2Error) {
      resultPayload.ses2Error = ses2Error;
    }

    const record: BillingEntitlementRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      planTier: input.planTier,
      billingWindow: input.billingWindow,
      quotaLimit,
      usageConsumed: 0,
      stripeEventId: null,
      status,
      version: 1,
      payloadJson: canonicalJson(input),
      resultJson: JSON.stringify(resultPayload),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.repo.insert(record);
    this.invalidateEntitlementCache(tenantId, id);

    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F20_FEATURE_ID,
      operation: "create_entitlement",
      units: 1,
      latencyMs,
    });

    this.spanBuffer.record({
      featureId: F20_FEATURE_ID,
      tenantId,
      operation: "create_entitlement",
      durationMs: latencyMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        planTier: input.planTier,
        quotaLimit,
        degradedFallbackUsed,
      },
    });

    const cloudEvent = buildCloudEvent(F20_EVENT_TYPE, F20_API_BASE, tenantId, {
      action: "entitlement.created",
      entitlementId: id,
      planTier: input.planTier,
      billingWindow: input.billingWindow,
      quotaLimit,
      degradedFallbackUsed,
    });

    return {
      ok: true,
      status: 201,
      replayed: false,
      record,
      cloudEvent,
      degradedFallbackUsed,
      ses2Error,
    };
  }

  public getEntitlement(
    tenantId: string,
    id: string,
  ): {
    record: BillingEntitlementRecord;
    usageWindows: UsageWindowRecord[];
    totalWindowUnits: number;
  } | null {
    const record = this.repo.findById(tenantId, id);
    if (!record) {
      return null;
    }
    const usageWindows = this.repo.listUsageWindows(tenantId, id);
    const totalWindowUnits = this.repo.sumWindowUsage(tenantId, id);
    return { record, usageWindows, totalWindowUnits };
  }

  public listEntitlements(
    tenantId: string,
    options?: { cursor?: string; limit?: number },
  ): { items: BillingEntitlementRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, options);
  }

  public updateEntitlement(
    tenantId: string,
    id: string,
    input: UpdateBillingEntitlementInput,
  ): UpdateEntitlementOutcome {
    const startNs = process.hrtime.bigint();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Billing entitlement not found.",
      };
    }

    const nextPlanTier = input.planTier ?? existing.planTier;
    const nextQuotaLimit =
      input.planTier !== undefined ? PLAN_TIER_QUOTAS[input.planTier] : existing.quotaLimit;
    const nextStatus = input.status ?? existing.status;

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      planTier: nextPlanTier,
      quotaLimit: nextQuotaLimit,
      status: nextStatus,
      updatedAt: new Date().toISOString(),
    });

    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Version conflict: expected version ${input.expectedVersion}, current version is ${existing.version}.`,
      };
    }

    this.invalidateEntitlementCache(tenantId, id);

    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F20_FEATURE_ID,
      operation: "update_entitlement",
      units: 1,
      latencyMs,
    });

    this.spanBuffer.record({
      featureId: F20_FEATURE_ID,
      tenantId,
      operation: "update_entitlement",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        entitlementId: id,
        planTier: updated.planTier,
        status: updated.status,
        version: updated.version,
      },
    });

    const cloudEvent = buildCloudEvent(F20_EVENT_TYPE, F20_API_BASE, tenantId, {
      action: "entitlement.updated",
      entitlementId: updated.id,
      planTier: updated.planTier,
      quotaLimit: updated.quotaLimit,
      status: updated.status,
      version: updated.version,
    });

    return {
      ok: true,
      status: 200,
      record: updated,
      cloudEvent,
    };
  }

  public deleteEntitlement(tenantId: string, id: string): boolean {
    const startNs = process.hrtime.bigint();
    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return false;
    }

    this.invalidateEntitlementCache(tenantId, id);

    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F20_FEATURE_ID,
      operation: "delete_entitlement",
      units: 1,
      latencyMs,
    });

    this.spanBuffer.record({
      featureId: F20_FEATURE_ID,
      tenantId,
      operation: "delete_entitlement",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        entitlementId: id,
      },
    });

    return true;
  }

  public recordUsageWindow(
    tenantId: string,
    input: RecordWindowUsageInput,
    stripeSignatureVerified = false,
  ): RecordUsageWindowOutcome {
    const startNs = process.hrtime.bigint();
    const entitlement = this.repo.findById(tenantId, input.entitlementId);
    if (!entitlement) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Billing entitlement not found.",
      };
    }

    if (entitlement.status === "canceled") {
      return {
        ok: false,
        status: 409,
        code: "ENTITLEMENT_CANCELED",
        error: "Cannot record usage against a canceled billing entitlement.",
      };
    }

    if (entitlement.usageConsumed + input.units > entitlement.quotaLimit) {
      const remainingUnits = Math.max(0, entitlement.quotaLimit - entitlement.usageConsumed);
      return {
        ok: false,
        status: 402,
        code: "QUOTA_EXCEEDED",
        error: `Usage quota exceeded: requested ${input.units} units, only ${remainingUnits} remaining.`,
        remainingUnits,
        quotaLimit: entitlement.quotaLimit,
        usageConsumed: entitlement.usageConsumed,
      };
    }

    const nowIso = new Date().toISOString();
    const windowRecord: UsageWindowRecord = {
      id: `win_${randomUUID()}`,
      tenantId,
      entitlementId: input.entitlementId,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      metricName: input.metricName,
      units: input.units,
      stripeSignatureVerified,
      createdAt: nowIso,
    };

    this.repo.insertUsageWindow(windowRecord);
    const updated = this.repo.incrementUsage({
      tenantId,
      id: input.entitlementId,
      units: input.units,
      updatedAt: nowIso,
    });

    if (!updated) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Billing entitlement not found during usage update.",
      };
    }

    this.invalidateEntitlementCache(tenantId, input.entitlementId);
    const totalWindowUnits = this.repo.sumWindowUsage(tenantId, input.entitlementId);

    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F20_FEATURE_ID,
      operation: "record_usage_window",
      units: input.units,
      latencyMs,
    });

    this.spanBuffer.record({
      featureId: F20_FEATURE_ID,
      tenantId,
      operation: "record_usage_window",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        entitlementId: input.entitlementId,
        metricName: input.metricName,
        units: input.units,
      },
    });

    const cloudEvent = buildCloudEvent(F20_EVENT_TYPE, F20_API_BASE, tenantId, {
      action: "usage_window.recorded",
      entitlementId: input.entitlementId,
      windowId: windowRecord.id,
      metricName: input.metricName,
      units: input.units,
      usageConsumed: updated.usageConsumed,
      quotaLimit: updated.quotaLimit,
    });

    return {
      ok: true,
      status: 201,
      windowRecord,
      entitlement: updated,
      totalWindowUnits,
      cloudEvent,
    };
  }

  public checkEntitlement(
    tenantId: string,
    input: CheckEntitlementInput,
  ): CheckEntitlementOutcome {
    const startNs = process.hrtime.bigint();
    const cacheEnabled = evaluateBatch4FeatureFlag(
      "r15.f20.windowed_entitlement_cache",
      this.featureFlagOverrides,
    );
    const key = this.cacheKey(tenantId, input.entitlementId);
    const nowMs = Date.now();

    let planTier: PlanTier;
    let quotaLimit: number;
    let usageConsumed: number;
    let status: BillingEntitlementStatus;
    let cacheHit = false;

    const cached = cacheEnabled ? this.entitlementCache.get(key) : undefined;
    if (cached && cached.expiresAtMs > nowMs) {
      cacheHit = true;
      planTier = cached.planTier;
      quotaLimit = cached.quotaLimit;
      usageConsumed = cached.usageConsumed;
      status = cached.status;
    } else {
      const record = this.repo.findById(tenantId, input.entitlementId);
      if (!record) {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          error: "Billing entitlement not found.",
        };
      }
      planTier = record.planTier;
      quotaLimit = record.quotaLimit;
      usageConsumed = record.usageConsumed;
      status = record.status;

      if (cacheEnabled) {
        this.entitlementCache.set(key, {
          planTier,
          quotaLimit,
          usageConsumed,
          status,
          expiresAtMs: nowMs + this.cacheTtlMs,
        });
      }
    }

    const remainingUnits = Math.max(0, quotaLimit - usageConsumed);
    const allowed = status === "active" && usageConsumed + input.requestedUnits <= quotaLimit;
    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;

    this.spanBuffer.record({
      featureId: F20_FEATURE_ID,
      tenantId,
      operation: "check_entitlement",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        entitlementId: input.entitlementId,
        cacheHit,
        allowed,
      },
    });

    return {
      ok: true,
      status: 200,
      result: {
        entitlementId: input.entitlementId,
        allowed,
        remainingUnits,
        planTier,
        quotaLimit,
        usageConsumed,
        status,
        cacheHit,
        latencyMs,
      },
    };
  }

  public handleStripeWebhook(
    tenantId: string,
    rawPayload: string,
    stripeSignatureHeader: string | string[] | undefined,
    input: StripeWebhookInput,
    nowSec = Math.floor(Date.now() / 1000),
  ): StripeWebhookOutcome {
    const startNs = process.hrtime.bigint();
    const verifyEnabled = evaluateBatch4FeatureFlag(
      "r15.f20.stripe_hmac_webhook_verify",
      this.featureFlagOverrides,
    );

    if (verifyEnabled) {
      let secret: string;
      try {
        secret = getValidatedSigningSecret(STRIPE_WEBHOOK_SECRET_ENV, this.env);
      } catch {
        return {
          ok: false,
          status: 500,
          code: "WEBHOOK_SECRET_UNAVAILABLE",
          error: "Stripe webhook signing secret is not configured securely.",
        };
      }

      const parsedSig = parseStripeSignatureHeader(stripeSignatureHeader);
      if (!parsedSig) {
        return {
          ok: false,
          status: 401,
          code: "INVALID_STRIPE_SIGNATURE",
          error: "Missing or malformed Stripe-Signature header.",
        };
      }

      if (Math.abs(nowSec - parsedSig.timestamp) > this.webhookToleranceSec) {
        return {
          ok: false,
          status: 401,
          code: "STRIPE_SIGNATURE_EXPIRED",
          error: `Stripe webhook timestamp outside replay tolerance (${this.webhookToleranceSec}s).`,
        };
      }

      const signedPayload = `${parsedSig.timestamp}.${rawPayload}`;
      const matched = parsedSig.signatures.some((candidate) =>
        verifyHmacSha256Hex(secret, signedPayload, candidate),
      );
      if (!matched) {
        return {
          ok: false,
          status: 401,
          code: "INVALID_STRIPE_SIGNATURE",
          error: "Stripe-Signature HMAC-SHA256 verification failed.",
        };
      }
    }

    const existing = this.repo.findById(tenantId, input.entitlementId);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Billing entitlement not found.",
      };
    }

    let nextPlanTier: PlanTier = existing.planTier;
    let nextQuotaLimit: number = existing.quotaLimit;
    let nextStatus: BillingEntitlementStatus = existing.status;

    if (input.type === "invoice.paid") {
      nextStatus = "active";
    } else if (input.type === "customer.subscription.updated") {
      if (input.newPlanTier) {
        nextPlanTier = input.newPlanTier;
        nextQuotaLimit = PLAN_TIER_QUOTAS[input.newPlanTier];
      }
      nextStatus = "active";
    } else if (input.type === "customer.subscription.deleted") {
      nextStatus = "canceled";
    }

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id: existing.id,
      expectedVersion: existing.version,
      planTier: nextPlanTier,
      quotaLimit: nextQuotaLimit,
      status: nextStatus,
      stripeEventId: input.eventId,
      updatedAt: new Date().toISOString(),
    });

    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: "Concurrent modification while applying Stripe webhook event.",
      };
    }

    this.invalidateEntitlementCache(tenantId, existing.id);

    const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F20_FEATURE_ID,
      operation: `stripe_webhook:${input.type}`,
      units: 1,
      latencyMs,
    });

    this.spanBuffer.record({
      featureId: F20_FEATURE_ID,
      tenantId,
      operation: "stripe_webhook",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        eventType: input.type,
        entitlementId: existing.id,
        planTier: updated.planTier,
        status: updated.status,
      },
    });

    const cloudEvent = buildCloudEvent(F20_EVENT_TYPE, F20_API_BASE, tenantId, {
      action: `stripe.${input.type}`,
      stripeEventId: input.eventId,
      entitlementId: updated.id,
      planTier: updated.planTier,
      quotaLimit: updated.quotaLimit,
      status: updated.status,
    });

    return {
      ok: true,
      status: 200,
      verified: true,
      eventType: input.type,
      stripeEventId: input.eventId,
      record: updated,
      cloudEvent,
    };
  }

  public verifyAuditChain(tenantId: string): AuditChainVerificationResult {
    const records = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;

    for (const record of records) {
      if (record.prevChecksum !== expectedPrev) {
        return {
          valid: false,
          checkedCount: records.length,
          brokenAtId: record.id,
          latestChecksum: expectedPrev,
        };
      }

      const recomputed = computeAuditChecksum(
        expectedPrev,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.status,
      );
      if (record.auditChecksum !== recomputed) {
        return {
          valid: false,
          checkedCount: records.length,
          brokenAtId: record.id,
          latestChecksum: expectedPrev,
        };
      }

      expectedPrev = record.auditChecksum;
    }

    return {
      valid: true,
      checkedCount: records.length,
      brokenAtId: null,
      latestChecksum: expectedPrev,
    };
  }
}
