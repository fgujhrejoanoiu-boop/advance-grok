import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch5FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch5-runtime.ts";
import { FeatureFlagRepository } from "./r16_feature_flags_controlled_rollout_sdk_adapter.ts";
import {
  F25_API_BASE,
  F25_EVENT_TYPE,
  F25_FEATURE_ID,
  type AuditVerificationResult,
  type CreateFeatureFlagInput,
  type EvaluateFlagInput,
  type FeatureFlagEvaluationResult,
  type FeatureFlagPayloadStored,
  type FeatureFlagRecord,
  type UpdateFeatureFlagInput,
} from "./r16_feature_flags_controlled_rollout_sdk_schema.ts";

/**
 * Deterministic 32-bit MurmurHash3 (x86_32) using Math.imul.
 * Returns an unsigned 32-bit integer in [0, 4294967295].
 */
export function murmurHash3_32(key: string, seed = 0): number {
  const bytes = Buffer.from(key, "utf8");
  const len = bytes.length;
  const nblocks = len >>> 2;
  let h1 = seed >>> 0;

  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;

  for (let i = 0; i < nblocks; i++) {
    const i4 = i << 2;
    let k1 =
      (bytes[i4] ?? 0) |
      ((bytes[i4 + 1] ?? 0) << 8) |
      ((bytes[i4 + 2] ?? 0) << 16) |
      ((bytes[i4 + 3] ?? 0) << 24);

    k1 = Math.imul(k1, c1);
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 = Math.imul(k1, c2);

    h1 ^= k1;
    h1 = (h1 << 13) | (h1 >>> 19);
    h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0;
  }

  const tailStart = nblocks << 2;
  let k1 = 0;
  switch (len & 3) {
    case 3:
      k1 ^= (bytes[tailStart + 2] ?? 0) << 16;
    // falls through
    case 2:
      k1 ^= (bytes[tailStart + 1] ?? 0) << 8;
    // falls through
    case 1:
      k1 ^= bytes[tailStart] ?? 0;
      k1 = Math.imul(k1, c1);
      k1 = (k1 << 15) | (k1 >>> 17);
      k1 = Math.imul(k1, c2);
      h1 ^= k1;
      break;
    default:
      break;
  }

  h1 ^= len;
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;

  return h1 >>> 0;
}

/**
 * Normalizes a 32-bit unsigned hash into a sticky percentage bucket in [0, 99.99].
 */
export function hashToBucket(hashValue: number): number {
  const normalized = (hashValue >>> 0) % 10_000;
  return Number((normalized / 100).toFixed(2));
}

function parseStoredPayload(record: FeatureFlagRecord): FeatureFlagPayloadStored {
  try {
    const parsed = JSON.parse(record.payload_json) as Partial<FeatureFlagPayloadStored>;
    return {
      schemaVersion: typeof parsed.schemaVersion === "string" ? parsed.schemaVersion : "contracts.telemetry.otel.v1",
      flagKey: typeof parsed.flagKey === "string" ? parsed.flagKey : record.flag_key,
      rolloutPct: typeof parsed.rolloutPct === "number" ? parsed.rolloutPct : record.rollout_pct,
      salt: typeof parsed.salt === "string" ? parsed.salt : record.salt,
      variants:
        Array.isArray(parsed.variants) && parsed.variants.length >= 2
          ? parsed.variants.map((v) => String(v))
          : ["control", "treatment"],
      allowlistSubjects: Array.isArray(parsed.allowlistSubjects)
        ? parsed.allowlistSubjects.map((v) => String(v))
        : [],
      simulateFlagStoreDegraded:
        typeof parsed.simulateFlagStoreDegraded === "boolean"
          ? parsed.simulateFlagStoreDegraded
          : undefined,
    };
  } catch {
    return {
      schemaVersion: "contracts.telemetry.otel.v1",
      flagKey: record.flag_key,
      rolloutPct: record.rollout_pct,
      salt: record.salt,
      variants: ["control", "treatment"],
      allowlistSubjects: [],
    };
  }
}

export interface CreateFlagServiceResult {
  status: 201 | 200 | 409;
  replayed?: boolean;
  error?: string;
  code?: string;
  record?: FeatureFlagRecord;
  cloudEvent?: CloudEventEnvelope<Record<string, unknown>>;
  ses2Envelope?: Ses2ErrorEnvelope;
}

export interface UpdateFlagServiceResult {
  status: 200 | 404 | 409;
  error?: string;
  code?: string;
  record?: FeatureFlagRecord;
  cloudEvent?: CloudEventEnvelope<Record<string, unknown>>;
}

export class FeatureFlagsService {
  private readonly db: DatabaseSync;
  private readonly repo: FeatureFlagRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  /** Local read-through cache invalidated on write/update/delete for < 2ms evaluation SLA. */
  private readonly flagCache: Map<string, FeatureFlagRecord>;

  constructor(
    db: DatabaseSync,
    options?: {
      rateLimitCapacity?: number;
      rateLimitRefillPerSec?: number;
      circuitFailureThreshold?: number;
      circuitWindowMs?: number;
      circuitCooldownMs?: number;
      spanBufferCapacity?: number;
    },
  ) {
    this.db = db;
    this.repo = new FeatureFlagRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(
      options?.circuitFailureThreshold ?? 5,
      options?.circuitWindowMs ?? 30_000,
      options?.circuitCooldownMs ?? 30_000,
    );
    this.spanBuffer = new OtelSpanRingBuffer(options?.spanBufferCapacity ?? 1_000);
    this.rateLimiter = new TenantTokenBucketLimiter(
      options?.rateLimitCapacity ?? 60,
      options?.rateLimitRefillPerSec ?? 20,
    );
    this.flagCache = new Map<string, FeatureFlagRecord>();
  }

  private cacheKey(tenantId: string, flagKey: string): string {
    return `${tenantId}::${flagKey}`;
  }

  public invalidateCache(tenantId: string, flagKey?: string): void {
    if (flagKey) {
      this.flagCache.delete(this.cacheKey(tenantId, flagKey));
      return;
    }
    const prefix = `${tenantId}::`;
    for (const key of this.flagCache.keys()) {
      if (key.startsWith(prefix)) {
        this.flagCache.delete(key);
      }
    }
  }

  public consumeRateLimit(tenantId: string, cost = 1): { allowed: boolean; retryAfterSec: number } {
    return this.rateLimiter.consume(tenantId, cost);
  }

  public getHealth(tenantId: string): Record<string, unknown> {
    const breakerState = this.circuitBreaker.getState();
    return {
      status: breakerState === "open" ? "degraded" : "ok",
      featureId: F25_FEATURE_ID,
      tenantId,
      circuitBreakerState: breakerState,
      spanBufferSize: this.spanBuffer.size(),
      spanBufferCapacity: this.spanBuffer.maxCapacity(),
      cacheEntries: this.flagCache.size,
      murmurHash3FlagEnabled: evaluateBatch5FeatureFlag("r15.f25.murmurhash3_sticky_bucketing"),
      timestamp: new Date().toISOString(),
    };
  }

  public createFlag(tenantId: string, input: CreateFeatureFlagInput): CreateFlagServiceResult {
    const start = performance.now();
    const payloadToHash = canonicalJson({
      schemaVersion: input.schemaVersion,
      flagKey: input.flagKey,
      rolloutPct: input.rolloutPct,
      salt: input.salt,
      variants: input.variants,
      allowlistSubjects: input.allowlistSubjects,
      simulateFlagStoreDegraded: input.simulateFlagStoreDegraded ?? false,
    });
    const payloadHash = sha256Hex(payloadToHash);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        this.spanBuffer.record({
          featureId: F25_FEATURE_ID,
          tenantId,
          operation: "create_flag_idempotency_conflict",
          durationMs: performance.now() - start,
          status: "error",
          attributes: { flagKey: input.flagKey, idempotencyKey: input.idempotencyKey },
        });
        return {
          status: 409,
          code: "IDEMPOTENCY_KEY_CONFLICT",
          error: "Idempotency key was already used with a different payload.",
        };
      }
      this.flagCache.set(this.cacheKey(tenantId, existing.flag_key), existing);
      this.spanBuffer.record({
        featureId: F25_FEATURE_ID,
        tenantId,
        operation: "create_flag_idempotent_replay",
        durationMs: performance.now() - start,
        status: "ok",
        attributes: { flagKey: existing.flag_key, replayed: true },
      });
      return {
        status: 200,
        replayed: true,
        record: existing,
        cloudEvent: buildCloudEvent(F25_EVENT_TYPE, F25_API_BASE, tenantId, {
          id: existing.id,
          flagKey: existing.flag_key,
          rolloutPct: existing.rollout_pct,
          status: existing.status,
          version: existing.version,
          replayed: true,
        }),
      };
    }

    let degradedFallbackUsed = false;
    let ses2Envelope: Ses2ErrorEnvelope | undefined;

    if (input.simulateFlagStoreDegraded === true || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      degradedFallbackUsed = true;
      ses2Envelope = buildSes2ErrorEnvelope(
        "OWN14",
        "External flag store unavailable; persisted rule using local SQLite degraded fallback.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const now = new Date().toISOString();
    const id = `flg_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum();
    const status = "active" as const;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const storedResult = {
      algorithm: "murmurhash3_32",
      flagKey: input.flagKey,
      rolloutPct: input.rolloutPct,
      salt: input.salt,
      variants: input.variants,
      allowlistCount: input.allowlistSubjects.length,
      degradedFallbackUsed,
      ...(ses2Envelope ? { errorEnvelope: ses2Envelope } : {}),
    };

    const record = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      flagKey: input.flagKey,
      rolloutPct: input.rolloutPct,
      salt: input.salt,
      status,
      payloadJson: payloadToHash,
      resultJson: JSON.stringify(storedResult),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    });

    // Invalidate then warm local read-through cache for < 2ms evaluation SLA.
    this.invalidateCache(tenantId, input.flagKey);
    this.flagCache.set(this.cacheKey(tenantId, input.flagKey), record);

    const durationMs = performance.now() - start;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F25_FEATURE_ID,
      operation: "create_flag",
      units: 1,
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F25_FEATURE_ID,
      tenantId,
      operation: "create_flag",
      durationMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        flagKey: record.flag_key,
        rolloutPct: record.rollout_pct,
        degradedFallbackUsed,
      },
    });

    const cloudEvent = buildCloudEvent(F25_EVENT_TYPE, F25_API_BASE, tenantId, {
      id: record.id,
      flagKey: record.flag_key,
      rolloutPct: record.rollout_pct,
      status: record.status,
      version: record.version,
      degradedFallbackUsed,
    });

    return {
      status: 201,
      replayed: false,
      record,
      cloudEvent,
      ...(ses2Envelope ? { ses2Envelope } : {}),
    };
  }

  public getFlagById(tenantId: string, id: string): FeatureFlagRecord | null {
    return this.repo.findById(tenantId, id);
  }

  public listFlags(
    tenantId: string,
    limit: number,
    cursor?: string | null,
  ): { items: FeatureFlagRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant({ tenantId, limit, cursor });
  }

  public updateFlag(
    tenantId: string,
    id: string,
    input: UpdateFeatureFlagInput,
  ): UpdateFlagServiceResult {
    const start = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        status: 404,
        code: "NOT_FOUND",
        error: "Feature flag not found for tenant.",
      };
    }

    if (existing.version !== input.expectedVersion) {
      this.spanBuffer.record({
        featureId: F25_FEATURE_ID,
        tenantId,
        operation: "update_flag_version_conflict",
        durationMs: performance.now() - start,
        status: "error",
        attributes: {
          id,
          expectedVersion: input.expectedVersion,
          actualVersion: existing.version,
        },
      });
      return {
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Version conflict: expected ${input.expectedVersion}, current is ${existing.version}.`,
      };
    }

    const nextRolloutPct =
      input.rolloutPct !== undefined ? input.rolloutPct : existing.rollout_pct;
    const nextStatus = input.status !== undefined ? input.status : existing.status;

    let parsedResult: Record<string, unknown> = {};
    try {
      const raw = JSON.parse(existing.result_json) as unknown;
      if (raw && typeof raw === "object") {
        parsedResult = raw as Record<string, unknown>;
      }
    } catch {
      parsedResult = {};
    }
    const nextResultJson = JSON.stringify({
      ...parsedResult,
      rolloutPct: nextRolloutPct,
      status: nextStatus,
      updatedAtVersion: existing.version + 1,
    });

    const outcome = this.repo.updateWithOptimisticLock({
      id,
      tenantId,
      expectedVersion: input.expectedVersion,
      rolloutPct: nextRolloutPct,
      status: nextStatus,
      resultJson: nextResultJson,
      updatedAt: new Date().toISOString(),
    });

    if (outcome.notFound || !outcome.updated) {
      if (outcome.conflict) {
        return {
          status: 409,
          code: "OPTIMISTIC_LOCK_CONFLICT",
          error: "Concurrent modification detected while updating feature flag.",
        };
      }
      return {
        status: 404,
        code: "NOT_FOUND",
        error: "Feature flag not found for tenant.",
      };
    }

    this.invalidateCache(tenantId, outcome.updated.flag_key);
    this.flagCache.set(this.cacheKey(tenantId, outcome.updated.flag_key), outcome.updated);

    const durationMs = performance.now() - start;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F25_FEATURE_ID,
      operation: "update_flag",
      units: 1,
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F25_FEATURE_ID,
      tenantId,
      operation: "update_flag",
      durationMs,
      status: "ok",
      attributes: {
        flagKey: outcome.updated.flag_key,
        rolloutPct: outcome.updated.rollout_pct,
        status: outcome.updated.status,
        version: outcome.updated.version,
      },
    });

    return {
      status: 200,
      record: outcome.updated,
      cloudEvent: buildCloudEvent(F25_EVENT_TYPE, F25_API_BASE, tenantId, {
        id: outcome.updated.id,
        flagKey: outcome.updated.flag_key,
        rolloutPct: outcome.updated.rollout_pct,
        status: outcome.updated.status,
        version: outcome.updated.version,
        updated: true,
      }),
    };
  }

  public deleteFlag(tenantId: string, id: string): { deleted: boolean } {
    const start = performance.now();
    const outcome = this.repo.deleteById(tenantId, id);
    if (!outcome.deleted) {
      return { deleted: false };
    }
    if (outcome.deletedRecord) {
      this.invalidateCache(tenantId, outcome.deletedRecord.flag_key);
    }

    // Usage ledger stays immutable — record deletion event only.
    const durationMs = performance.now() - start;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F25_FEATURE_ID,
      operation: "delete_flag",
      units: 1,
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F25_FEATURE_ID,
      tenantId,
      operation: "delete_flag",
      durationMs,
      status: "ok",
      attributes: { id },
    });

    return { deleted: true };
  }

  public evaluateFlag(tenantId: string, input: EvaluateFlagInput): FeatureFlagEvaluationResult {
    const start = performance.now();
    const cacheKey = this.cacheKey(tenantId, input.flagKey);
    let record = this.flagCache.get(cacheKey) ?? null;
    let cacheHit = record !== null;

    if (!record) {
      record = this.repo.findByFlagKey(tenantId, input.flagKey);
      if (record) {
        this.flagCache.set(cacheKey, record);
      }
      cacheHit = false;
    }

    if (!record) {
      const durationMs = performance.now() - start;
      this.spanBuffer.record({
        featureId: F25_FEATURE_ID,
        tenantId,
        operation: "evaluate_flag_missing",
        durationMs,
        status: "ok",
        attributes: { flagKey: input.flagKey, cacheHit },
      });
      return {
        flagKey: input.flagKey,
        subjectKey: input.subjectKey,
        enabled: false,
        variant: "control",
        bucket: 0,
        hashValue: 0,
        rolloutPct: 0,
        reason: "flag_not_found_default_off",
        flagStatus: "missing",
        cacheHit,
        evaluationLatencyMs: Number(durationMs.toFixed(4)),
        degradedFallbackUsed: false,
      };
    }

    const storedPayload = parseStoredPayload(record);
    const variants = storedPayload.variants.length >= 2 ? storedPayload.variants : ["control", "treatment"];
    const controlVariant = variants[0] ?? "control";
    const treatmentVariants = variants.slice(1);

    const hashInput = `${record.salt}:${record.flag_key}:${input.subjectKey}`;
    const hashValue = murmurHash3_32(hashInput, 0);
    const bucket = hashToBucket(hashValue);
    const degradedFallbackUsed = record.degraded_fallback_used === 1;

    if (!evaluateBatch5FeatureFlag("r15.f25.murmurhash3_sticky_bucketing")) {
      const durationMs = performance.now() - start;
      return {
        flagKey: record.flag_key,
        subjectKey: input.subjectKey,
        enabled: false,
        variant: controlVariant,
        bucket,
        hashValue,
        rolloutPct: record.rollout_pct,
        reason: "murmurhash3_flag_disabled",
        flagStatus: record.status,
        cacheHit,
        evaluationLatencyMs: Number(durationMs.toFixed(4)),
        degradedFallbackUsed,
      };
    }

    if (record.status === "killed") {
      const durationMs = performance.now() - start;
      this.spanBuffer.record({
        featureId: F25_FEATURE_ID,
        tenantId,
        operation: "evaluate_flag_killed",
        durationMs,
        status: "ok",
        attributes: { flagKey: record.flag_key, cacheHit },
      });
      return {
        flagKey: record.flag_key,
        subjectKey: input.subjectKey,
        enabled: false,
        variant: controlVariant,
        bucket,
        hashValue,
        rolloutPct: record.rollout_pct,
        reason: "kill_switch",
        flagStatus: record.status,
        cacheHit,
        evaluationLatencyMs: Number(durationMs.toFixed(4)),
        degradedFallbackUsed,
      };
    }

    if (storedPayload.allowlistSubjects.includes(input.subjectKey)) {
      const variantIdx = hashValue % treatmentVariants.length;
      const chosenVariant = treatmentVariants[variantIdx] ?? treatmentVariants[0] ?? "treatment";
      const durationMs = performance.now() - start;
      this.spanBuffer.record({
        featureId: F25_FEATURE_ID,
        tenantId,
        operation: "evaluate_flag_allowlist",
        durationMs,
        status: "ok",
        attributes: { flagKey: record.flag_key, variant: chosenVariant, cacheHit },
      });
      return {
        flagKey: record.flag_key,
        subjectKey: input.subjectKey,
        enabled: true,
        variant: chosenVariant,
        bucket,
        hashValue,
        rolloutPct: record.rollout_pct,
        reason: "allowlist_override",
        flagStatus: record.status,
        cacheHit,
        evaluationLatencyMs: Number(durationMs.toFixed(4)),
        degradedFallbackUsed,
      };
    }

    if (record.status === "paused") {
      const durationMs = performance.now() - start;
      return {
        flagKey: record.flag_key,
        subjectKey: input.subjectKey,
        enabled: false,
        variant: controlVariant,
        bucket,
        hashValue,
        rolloutPct: record.rollout_pct,
        reason: "paused",
        flagStatus: record.status,
        cacheHit,
        evaluationLatencyMs: Number(durationMs.toFixed(4)),
        degradedFallbackUsed,
      };
    }

    const included = bucket < record.rollout_pct;
    const variantIdx =
      treatmentVariants.length > 0 ? murmurHash3_32(`${hashInput}:variant`, 1) % treatmentVariants.length : 0;
    const chosenVariant = included
      ? (treatmentVariants[variantIdx] ?? "treatment")
      : controlVariant;
    const durationMs = performance.now() - start;

    this.spanBuffer.record({
      featureId: F25_FEATURE_ID,
      tenantId,
      operation: "evaluate_flag",
      durationMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        flagKey: record.flag_key,
        enabled: included,
        bucket,
        cacheHit,
      },
    });

    return {
      flagKey: record.flag_key,
      subjectKey: input.subjectKey,
      enabled: included,
      variant: chosenVariant,
      bucket,
      hashValue,
      rolloutPct: record.rollout_pct,
      reason: included ? "rollout_included" : "rollout_excluded",
      flagStatus: record.status,
      cacheHit,
      evaluationLatencyMs: Number(durationMs.toFixed(4)),
      degradedFallbackUsed,
    };
  }

  public verifyAuditChain(tenantId?: string): AuditVerificationResult {
    const records = this.repo.listAllForAudit();
    let expectedPrev = GENESIS_CHECKSUM;
    let checkedCount = 0;

    for (const rec of records) {
      const expectedChecksum = computeAuditChecksum(
        expectedPrev,
        rec.tenant_id,
        rec.idempotency_key,
        rec.payload_hash,
        rec.status === "killed" || rec.status === "paused" ? "active" : rec.status,
      );

      if (rec.prev_checksum !== expectedPrev || rec.audit_checksum !== expectedChecksum) {
        if (!tenantId || rec.tenant_id === tenantId) {
          return {
            ok: false,
            checkedCount: checkedCount + 1,
            brokenAtId: rec.id,
            expectedChecksum,
            actualChecksum: rec.audit_checksum,
          };
        }
      }
      expectedPrev = rec.audit_checksum;
      if (!tenantId || rec.tenant_id === tenantId) {
        checkedCount += 1;
      }
    }

    return {
      ok: true,
      checkedCount,
      brokenAtId: null,
      expectedChecksum: null,
      actualChecksum: null,
    };
  }
}
