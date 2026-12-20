import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateLocalFeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type OtelSpanRecord,
} from "../../server/prod/batch2-runtime.ts";
import { RebacTenantIsolationRepository } from "./r22_authzed_rebac_tenant_isolation_adapter.ts";
import {
  CheckRebacGraphSchema,
  CreateRebacCheckSchema,
  F09_API_BASE,
  F09_EVENT_TYPE,
  F09_FEATURE_ID,
  UpdateRebacCheckSchema,
  WriteRebacTupleSchema,
  type CheckRebacGraphInput,
  type RebacAuditVerifyResult,
  type RebacCheckRecord,
  type RebacCheckResult,
  type RebacCloudEventData,
  type RebacDecision,
  type RebacGraphCheckResult,
  type RebacStatus,
  type RebacTupleRow,
  type WriteRebacTupleInput,
} from "./r22_authzed_rebac_tenant_isolation_schema.ts";

const READ_CACHE_TTL_MS = 60_000;

interface RebacReadCacheEntry {
  allowed: boolean;
  matchedPath: string[];
  zedToken: number;
  expiresAt: number;
}

export interface RebacServiceOptions {
  db: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
  featureFlags?: Readonly<Record<string, boolean>>;
}

export interface CreateRebacCheckResponse {
  status: 200 | 201;
  replayed: boolean;
  record: RebacCheckRecord;
  event: CloudEventEnvelope<RebacCloudEventData>;
}

export interface UpdateRebacCheckResponse {
  record: RebacCheckRecord;
  event: CloudEventEnvelope<RebacCloudEventData>;
}

export interface RebacHealthStatus {
  status: "ok" | "degraded";
  featureId: string;
  circuitState: "closed" | "open" | "half-open";
  tenantUsageUnits: number;
  currentZedToken: number;
  pendingOutboxCount: number;
  spanBufferSize: number;
  featureFlags: {
    zedTokenConsistency: boolean;
    transactionalOutbox: boolean;
  };
}

export interface GrantRebacTupleResponse {
  tupleId: string;
  tenantId: string;
  tupleKey: string;
  objectType: string;
  objectId: string;
  relation: string;
  subjectType: string;
  subjectId: string;
  zedToken: number;
}

export interface RevokeRebacTupleResponse {
  deleted: boolean;
  tenantId: string;
  tupleKey: string;
  zedToken: number;
}

export interface ListRebacTuplesResponse {
  tuples: RebacTupleRow[];
  currentZedToken: number;
}

export interface ReplayRebacOutboxResponse {
  replayedCount: number;
  remainingPending: number;
}

export class RebacServiceError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryAfterSec?: number;
  public readonly details?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    options?: { retryAfterSec?: number; details?: unknown },
  ) {
    super(message);
    this.name = "RebacServiceError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = options?.retryAfterSec;
    this.details = options?.details;
  }
}

export function buildRebacTupleKey(
  input: Pick<WriteRebacTupleInput, "objectType" | "objectId" | "relation" | "subjectType" | "subjectId">,
): string {
  return `${input.objectType}:${input.objectId}#${input.relation}@${input.subjectType}:${input.subjectId}`;
}

export function detectCrossTenantNamespace(
  tenantId: string,
  identifier: string,
): { violated: boolean; referencedTenant: string | null } {
  const normalizedTenant = tenantId.trim().toLowerCase();
  const value = identifier.trim();

  const explicitPrefixMatch = /^(?:tenant|org)[:/]([^:/]+)(?:[:/].*)?$/i.exec(value);
  if (explicitPrefixMatch && explicitPrefixMatch[1]) {
    const candidate = explicitPrefixMatch[1].toLowerCase();
    const matchesCurrent =
      candidate === normalizedTenant ||
      `tenant-${candidate}` === normalizedTenant ||
      `tenant_${candidate}` === normalizedTenant ||
      `org-${candidate}` === normalizedTenant ||
      `org_${candidate}` === normalizedTenant;
    if (!matchesCurrent) {
      return { violated: true, referencedTenant: explicitPrefixMatch[1] };
    }
    return { violated: false, referencedTenant: explicitPrefixMatch[1] };
  }

  const scopedNamespaceMatch = /^((?:tenant|org)[-_][a-zA-Z0-9_-]+)[:/].+$/i.exec(value);
  if (scopedNamespaceMatch && scopedNamespaceMatch[1]) {
    const candidate = scopedNamespaceMatch[1].toLowerCase();
    if (candidate !== normalizedTenant) {
      return { violated: true, referencedTenant: scopedNamespaceMatch[1] };
    }
    return { violated: false, referencedTenant: scopedNamespaceMatch[1] };
  }

  return { violated: false, referencedTenant: null };
}

function buildRecordEvent(
  tenantId: string,
  record: RebacCheckRecord,
): CloudEventEnvelope<RebacCloudEventData> {
  return buildCloudEvent<RebacCloudEventData>(F09_EVENT_TYPE, F09_API_BASE, tenantId, {
    recordId: record.id,
    tupleKey: record.tupleKey,
    decision: record.decision,
    status: record.status,
    version: record.version,
    auditChecksum: record.auditChecksum,
    degradedFallbackUsed: record.degradedFallbackUsed,
  });
}

export class RebacTenantIsolationService {
  private readonly db: DatabaseSync;
  private readonly repo: RebacTenantIsolationRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly readCache: Map<string, RebacReadCacheEntry>;
  private readonly featureFlagOverrides?: Readonly<Record<string, boolean>>;

  constructor(options: RebacServiceOptions) {
    this.db = options.db;
    this.repo = new RebacTenantIsolationRepository(options.db);
    this.breaker = options.breaker ?? new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.limiter = options.limiter ?? new TenantTokenBucketLimiter(30, 10);
    this.spanBuffer = new OtelSpanRingBuffer(1_000);
    this.readCache = new Map<string, RebacReadCacheEntry>();
    this.featureFlagOverrides = options.featureFlags;
  }

  private enforceRateLimit(tenantId: string): void {
    const check = this.limiter.consume(tenantId, 1);
    if (!check.allowed) {
      throw new RebacServiceError(
        429,
        "RATE_LIMIT_EXCEEDED",
        `Rate limit exceeded for tenant ${tenantId}. Retry after ${check.retryAfterSec}s.`,
        { retryAfterSec: check.retryAfterSec },
      );
    }
  }

  private buildCacheKey(tenantId: string, tuple: Pick<WriteRebacTupleInput, "objectType" | "objectId" | "relation" | "subjectType" | "subjectId">): string {
    return `${tenantId}|${buildRebacTupleKey(tuple)}`;
  }

  private invalidateTenantCache(tenantId: string): void {
    const prefix = `${tenantId}|`;
    for (const key of this.readCache.keys()) {
      if (key.startsWith(prefix)) {
        this.readCache.delete(key);
      }
    }
  }

  private evaluateCachedOrLiveGraph(
    tenantId: string,
    input: Pick<CheckRebacGraphInput, "objectType" | "objectId" | "relation" | "subjectType" | "subjectId" | "minZedToken">,
  ): { allowed: boolean; matchedPath: string[]; zedToken: number; cacheHit: boolean } {
    const zedTokenConsistency = evaluateLocalFeatureFlag(
      "r15.f09.zed_token_consistency",
      this.featureFlagOverrides,
    );
    const cacheKey = this.buildCacheKey(tenantId, input);
    const now = Date.now();
    const minZedToken = input.minZedToken ?? 0;

    const cached = this.readCache.get(cacheKey);
    if (
      cached !== undefined &&
      cached.expiresAt > now &&
      (!zedTokenConsistency || cached.zedToken >= minZedToken)
    ) {
      return {
        allowed: cached.allowed,
        matchedPath: [...cached.matchedPath],
        zedToken: cached.zedToken,
        cacheHit: true,
      };
    }

    const live = this.repo.checkDirectOrInheritedTuple(
      tenantId,
      input.objectType,
      input.objectId,
      input.relation,
      input.subjectType,
      input.subjectId,
    );

    this.readCache.set(cacheKey, {
      allowed: live.allowed,
      matchedPath: [...live.matchedPath],
      zedToken: live.zedToken,
      expiresAt: now + READ_CACHE_TTL_MS,
    });

    return {
      allowed: live.allowed,
      matchedPath: live.matchedPath,
      zedToken: live.zedToken,
      cacheHit: false,
    };
  }

  public getRecentSpans(limit = 50): OtelSpanRecord[] {
    return this.spanBuffer.snapshot(limit);
  }

  public health(tenantId: string): RebacHealthStatus {
    const circuitState = this.breaker.getState();
    return {
      status: circuitState === "open" ? "degraded" : "ok",
      featureId: F09_FEATURE_ID,
      circuitState,
      tenantUsageUnits: getTenantUsageTotal(this.db, tenantId, F09_FEATURE_ID),
      currentZedToken: this.repo.getCurrentZedToken(tenantId),
      pendingOutboxCount: this.repo.listPendingOutbox(tenantId, 1000).length,
      spanBufferSize: this.spanBuffer.size(),
      featureFlags: {
        zedTokenConsistency: evaluateLocalFeatureFlag(
          "r15.f09.zed_token_consistency",
          this.featureFlagOverrides,
        ),
        transactionalOutbox: evaluateLocalFeatureFlag(
          "r15.f09.transactional_outbox",
          this.featureFlagOverrides,
        ),
      },
    };
  }

  public listChecks(tenantId: string, limit = 100): RebacCheckRecord[] {
    this.enforceRateLimit(tenantId);
    return this.repo.listByTenant(tenantId, limit);
  }

  public getCheck(tenantId: string, id: string): RebacCheckRecord {
    this.enforceRateLimit(tenantId);
    const record = this.repo.findById(tenantId, id);
    if (!record) {
      throw new RebacServiceError(404, "REBAC_CHECK_NOT_FOUND", `ReBAC check ${id} not found.`);
    }
    return record;
  }

  public listTuples(tenantId: string, limit = 100): ListRebacTuplesResponse {
    this.enforceRateLimit(tenantId);
    return {
      tuples: this.repo.listTuples(tenantId, limit),
      currentZedToken: this.repo.getCurrentZedToken(tenantId),
    };
  }

  public grantTuple(tenantId: string, rawBody: unknown): GrantRebacTupleResponse {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const parsed = WriteRebacTupleSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new RebacServiceError(400, "VALIDATION_ERROR", "Invalid ReBAC tuple grant payload.", {
        details: parsed.error.issues,
      });
    }

    const tuple = parsed.data;
    const subjectBoundary = detectCrossTenantNamespace(tenantId, tuple.subjectId);
    const objectBoundary = detectCrossTenantNamespace(tenantId, tuple.objectId);
    if (subjectBoundary.violated || objectBoundary.violated) {
      const referenced = subjectBoundary.referencedTenant ?? objectBoundary.referencedTenant ?? "unknown";
      throw new RebacServiceError(
        403,
        "CROSS_TENANT_TUPLE_FORBIDDEN",
        `Cannot write ReBAC tuple referencing foreign tenant '${referenced}'.`,
      );
    }

    const written = this.repo.writeTuple(tenantId, tuple);
    this.invalidateTenantCache(tenantId);

    const durationMs = Date.now() - startedAt;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F09_FEATURE_ID,
      operation: "rebac.tuple.grant",
      units: 1,
      latencyMs: durationMs,
    });

    const tupleKey = buildRebacTupleKey(tuple);
    this.spanBuffer.record({
      featureId: F09_FEATURE_ID,
      tenantId,
      operation: "rebac.tuple.grant",
      durationMs,
      status: "ok",
      attributes: { tupleKey, zedToken: written.zedToken },
    });

    return {
      tupleId: written.tupleId,
      tenantId,
      tupleKey,
      objectType: tuple.objectType,
      objectId: tuple.objectId,
      relation: tuple.relation,
      subjectType: tuple.subjectType,
      subjectId: tuple.subjectId,
      zedToken: written.zedToken,
    };
  }

  public revokeTuple(tenantId: string, rawBody: unknown): RevokeRebacTupleResponse {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const parsed = WriteRebacTupleSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new RebacServiceError(400, "VALIDATION_ERROR", "Invalid ReBAC tuple revoke payload.", {
        details: parsed.error.issues,
      });
    }

    const tuple = parsed.data;
    const deleted = this.repo.deleteTuple(tenantId, tuple);
    this.invalidateTenantCache(tenantId);

    const zedToken = this.repo.getCurrentZedToken(tenantId);
    const durationMs = Date.now() - startedAt;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F09_FEATURE_ID,
      operation: "rebac.tuple.revoke",
      units: 1,
      latencyMs: durationMs,
    });

    const tupleKey = buildRebacTupleKey(tuple);
    this.spanBuffer.record({
      featureId: F09_FEATURE_ID,
      tenantId,
      operation: "rebac.tuple.revoke",
      durationMs,
      status: "ok",
      attributes: { tupleKey, deleted, zedToken },
    });

    return {
      deleted,
      tenantId,
      tupleKey,
      zedToken,
    };
  }

  public checkGraphPermission(tenantId: string, rawInput: unknown): RebacGraphCheckResult {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const parsed = CheckRebacGraphSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new RebacServiceError(400, "VALIDATION_ERROR", "Invalid ReBAC graph check payload.", {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const subjectBoundary = detectCrossTenantNamespace(tenantId, input.subjectId);
    const objectBoundary = detectCrossTenantNamespace(tenantId, input.objectId);
    if (subjectBoundary.violated || objectBoundary.violated) {
      const referenced = subjectBoundary.referencedTenant ?? objectBoundary.referencedTenant ?? "unknown";
      const zedToken = this.repo.getCurrentZedToken(tenantId);
      const durationMs = Date.now() - startedAt;
      this.spanBuffer.record({
        featureId: F09_FEATURE_ID,
        tenantId,
        operation: "rebac.graph.check",
        durationMs,
        status: "error",
        attributes: { allowed: false, crossTenantAttemptDetected: true },
      });
      return {
        allowed: false,
        matchedPath: [],
        zedToken,
        cacheHit: false,
        degradedFallbackUsed: false,
        reason: `Fail-closed cross-tenant isolation denial: reference to foreign tenant '${referenced}'.`,
      };
    }

    const breakerAllowed = this.breaker.allowRequest();
    if (!breakerAllowed || input.simulatePoolDegraded === true) {
      if (input.simulatePoolDegraded === true) {
        this.breaker.recordFailure();
      }
      const errorEnvelope = buildSes2ErrorEnvelope(
        "OWN19_PROVIDER_UNAVAILABLE",
        "Authzed ReBAC pool degraded; fail-closed isolation fallback applied.",
        { retryable: true, degradedFallbackUsed: true },
      );
      const zedToken = this.repo.getCurrentZedToken(tenantId);
      const durationMs = Date.now() - startedAt;
      this.spanBuffer.record({
        featureId: F09_FEATURE_ID,
        tenantId,
        operation: "rebac.graph.check",
        durationMs,
        status: "degraded",
        attributes: { allowed: false, degradedFallbackUsed: true, errorCode: errorEnvelope.code },
      });
      return {
        allowed: false,
        matchedPath: [],
        zedToken,
        cacheHit: false,
        degradedFallbackUsed: true,
        reason: errorEnvelope.error,
        errorEnvelope,
      };
    }

    this.breaker.recordSuccess();
    const graphResult = this.evaluateCachedOrLiveGraph(tenantId, input);
    const durationMs = Date.now() - startedAt;

    this.spanBuffer.record({
      featureId: F09_FEATURE_ID,
      tenantId,
      operation: "rebac.graph.check",
      durationMs,
      status: "ok",
      attributes: {
        allowed: graphResult.allowed,
        cacheHit: graphResult.cacheHit,
        zedToken: graphResult.zedToken,
      },
    });

    return {
      allowed: graphResult.allowed,
      matchedPath: graphResult.matchedPath,
      zedToken: graphResult.zedToken,
      cacheHit: graphResult.cacheHit,
      degradedFallbackUsed: false,
      reason: graphResult.allowed
        ? `ReBAC graph permission granted via ${graphResult.matchedPath.join(" -> ")}.`
        : "ReBAC graph permission denied: no matching direct or inherited tuple found.",
    };
  }

  public createCheck(tenantId: string, rawBody: unknown): CreateRebacCheckResponse {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const parsed = CreateRebacCheckSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new RebacServiceError(400, "VALIDATION_ERROR", "Invalid ReBAC tenant isolation request payload.", {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const payloadHash = sha256Hex(canonicalJson(input));

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new RebacServiceError(
          409,
          "IDEMPOTENCY_CONFLICT",
          `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        );
      }
      return {
        status: 200,
        replayed: true,
        record: existing,
        event: buildRecordEvent(tenantId, existing),
      };
    }

    const tupleKey = buildRebacTupleKey(input);
    const nowIso = new Date().toISOString();

    const subjectBoundary = detectCrossTenantNamespace(tenantId, input.subjectId);
    const objectBoundary = detectCrossTenantNamespace(tenantId, input.objectId);
    const crossTenantAttemptDetected = subjectBoundary.violated || objectBoundary.violated;
    const referencedTenant = subjectBoundary.referencedTenant ?? objectBoundary.referencedTenant;

    const status: RebacStatus = "active";
    let decision: RebacDecision;
    let degradedFallbackUsed = false;
    let reason: string;
    let zedToken = this.repo.getCurrentZedToken(tenantId);
    let matchedPath: string[] | undefined;
    let cacheHit: boolean | undefined;
    let errorEnvelope: RebacCheckResult["errorEnvelope"];

    const breakerAllowed = this.breaker.allowRequest();
    if (!breakerAllowed || input.simulatePoolDegraded === true) {
      if (input.simulatePoolDegraded === true) {
        this.breaker.recordFailure();
      }
      degradedFallbackUsed = true;
      decision = "deny";
      errorEnvelope = buildSes2ErrorEnvelope(
        "OWN19_PROVIDER_UNAVAILABLE",
        "Authzed ReBAC pool degraded; fail-closed isolation fallback applied.",
        { retryable: true, degradedFallbackUsed: true },
      );
      reason = errorEnvelope.error;
    } else {
      this.breaker.recordSuccess();
      if (crossTenantAttemptDetected) {
        decision = "deny";
        reason = `Fail-closed cross-tenant isolation denial: reference to foreign tenant '${referencedTenant ?? "unknown"}'.`;
      } else if (input.requireStoredTuple === true) {
        const graphEval = this.evaluateCachedOrLiveGraph(tenantId, input);
        zedToken = graphEval.zedToken;
        matchedPath = graphEval.matchedPath;
        cacheHit = graphEval.cacheHit;
        if (graphEval.allowed) {
          decision = "allow";
          reason = `ReBAC tuple authorized via graph path: ${graphEval.matchedPath.join(" -> ")}.`;
        } else {
          decision = "deny";
          reason = "ReBAC stored tuple check denied: no direct or inherited tuple matched.";
        }
      } else {
        decision = "allow";
        reason = "ReBAC tuple authorized within verified tenant boundary.";
      }
    }

    const result: RebacCheckResult = {
      tupleKey,
      decision,
      reason,
      tenantBoundaryVerified: !crossTenantAttemptDetected && !degradedFallbackUsed,
      crossTenantAttemptDetected,
      referencedTenant,
      degradedFallbackUsed,
      evaluatedAt: nowIso,
      zedToken,
      ...(matchedPath !== undefined ? { matchedPath } : {}),
      ...(cacheHit !== undefined ? { cacheHit } : {}),
      ...(errorEnvelope !== undefined ? { errorEnvelope } : {}),
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: RebacCheckRecord = {
      id: `rebac_${randomUUID()}`,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      tupleKey,
      decision,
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
    const event = buildRecordEvent(tenantId, record);

    if (evaluateLocalFeatureFlag("r15.f09.transactional_outbox", this.featureFlagOverrides)) {
      this.repo.enqueueOutbox({
        outboxId: `outbox_${randomUUID()}`,
        incidentId: record.id,
        tenantId,
        eventType: F09_EVENT_TYPE,
        payloadJson: JSON.stringify(event),
        createdAt: nowIso,
      });
    }

    const durationMs = Date.now() - startedAt;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F09_FEATURE_ID,
      operation: "rebac.check.create",
      units: 1,
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F09_FEATURE_ID,
      tenantId,
      operation: "rebac.check.create",
      durationMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        decision,
        schemaVersion: input.schemaVersion,
        degradedFallbackUsed,
        zedToken,
      },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event,
    };
  }

  public updateCheck(tenantId: string, id: string, rawBody: unknown): UpdateRebacCheckResponse {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const parsed = UpdateRebacCheckSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new RebacServiceError(400, "VALIDATION_ERROR", "Invalid ReBAC update payload.", {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      throw new RebacServiceError(404, "REBAC_CHECK_NOT_FOUND", `ReBAC check ${id} not found.`);
    }

    if (existing.version !== input.expectedVersion) {
      throw new RebacServiceError(
        409,
        "OPTIMISTIC_LOCK_CONFLICT",
        `Version mismatch for ${id}: expected ${input.expectedVersion}, actual ${existing.version}.`,
      );
    }

    const nextDecision: RebacDecision = input.decision ?? existing.decision;
    const nextStatus: RebacStatus = input.status ?? existing.status;
    const nowIso = new Date().toISOString();

    const nextResult: RebacCheckResult = {
      ...existing.result,
      decision: nextDecision,
      evaluatedAt: nowIso,
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const updatePayloadHash = sha256Hex(
      canonicalJson({
        basePayloadHash: existing.payloadHash,
        decision: nextDecision,
        status: nextStatus,
        version: existing.version + 1,
      }),
    );
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotencyKey,
      updatePayloadHash,
      nextStatus,
    );

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      decision: nextDecision,
      status: nextStatus,
      result: nextResult,
      prevChecksum,
      auditChecksum,
      updatedAt: nowIso,
    });

    if (!updated) {
      throw new RebacServiceError(
        409,
        "OPTIMISTIC_LOCK_CONFLICT",
        `Concurrent modification detected for ${id} at version ${input.expectedVersion}.`,
      );
    }

    const durationMs = Date.now() - startedAt;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F09_FEATURE_ID,
      operation: "rebac.check.update",
      units: 1,
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F09_FEATURE_ID,
      tenantId,
      operation: "rebac.check.update",
      durationMs,
      status: "ok",
      attributes: { recordId: id, version: updated.version, decision: updated.decision },
    });

    return {
      record: updated,
      event: buildRecordEvent(tenantId, updated),
    };
  }

  public deleteCheck(tenantId: string, id: string): { deleted: true; id: string } {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      throw new RebacServiceError(404, "REBAC_CHECK_NOT_FOUND", `ReBAC check ${id} not found.`);
    }

    const durationMs = Date.now() - startedAt;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F09_FEATURE_ID,
      operation: "rebac.check.delete",
      units: 1,
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F09_FEATURE_ID,
      tenantId,
      operation: "rebac.check.delete",
      durationMs,
      status: "ok",
      attributes: { recordId: id },
    });

    return { deleted: true, id };
  }

  public replayOutbox(tenantId: string, limit = 100): ReplayRebacOutboxResponse {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const pending = this.repo.listPendingOutbox(tenantId, limit);
    let replayedCount = 0;
    for (const item of pending) {
      if (this.repo.markOutboxDispatched(tenantId, item.outboxId)) {
        replayedCount += 1;
      }
    }
    const remainingPending = this.repo.listPendingOutbox(tenantId, 1000).length;

    const durationMs = Date.now() - startedAt;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F09_FEATURE_ID,
      operation: "rebac.outbox.replay",
      units: Math.max(1, replayedCount),
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F09_FEATURE_ID,
      tenantId,
      operation: "rebac.outbox.replay",
      durationMs,
      status: "ok",
      attributes: { replayedCount, remainingPending },
    });

    return { replayedCount, remainingPending };
  }

  public verifyAuditChain(tenantId: string): RebacAuditVerifyResult {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const rows = this.repo.listAllChronological(tenantId);
    const tamperedRecordIds: string[] = [];
    let expectedPrevChecksum = GENESIS_CHECKSUM;
    let allPrevV1 = true;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;

      let rowTampered = false;
      const computedPayloadHash = sha256Hex(canonicalJson(row.payload));
      if (computedPayloadHash !== row.payloadHash) {
        rowTampered = true;
      }

      if (row.tupleKey !== buildRebacTupleKey(row.payload)) {
        rowTampered = true;
      }

      if (row.decision !== row.result.decision) {
        rowTampered = true;
      }

      let expectedChecksum: string;
      if (row.version === 1) {
        expectedChecksum = computeAuditChecksum(
          row.prevChecksum,
          row.tenantId,
          row.idempotencyKey,
          row.payloadHash,
          row.status,
        );
        if (allPrevV1 && row.prevChecksum !== expectedPrevChecksum) {
          rowTampered = true;
        }
      } else {
        allPrevV1 = false;
        const updatePayloadHash = sha256Hex(
          canonicalJson({
            basePayloadHash: row.payloadHash,
            decision: row.decision,
            status: row.status,
            version: row.version,
          }),
        );
        expectedChecksum = computeAuditChecksum(
          row.prevChecksum,
          row.tenantId,
          row.idempotencyKey,
          updatePayloadHash,
          row.status,
        );
      }

      if (expectedChecksum !== row.auditChecksum) {
        rowTampered = true;
      }

      if (rowTampered) {
        tamperedRecordIds.push(row.id);
      }

      expectedPrevChecksum = row.auditChecksum;
    }

    const durationMs = Date.now() - startedAt;
    this.spanBuffer.record({
      featureId: F09_FEATURE_ID,
      tenantId,
      operation: "rebac.audit.verify",
      durationMs,
      status: tamperedRecordIds.length === 0 ? "ok" : "error",
      attributes: {
        checkedCount: rows.length,
        tamperedCount: tamperedRecordIds.length,
      },
    });

    return {
      valid: tamperedRecordIds.length === 0,
      checkedCount: rows.length,
      tamperedRecordIds,
    };
  }
}
