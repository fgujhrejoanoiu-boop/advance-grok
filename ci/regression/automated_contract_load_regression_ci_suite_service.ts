import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  getValidatedSigningSecret,
  hmacSha256Hex,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
} from "../../server/prod/batch3-runtime.ts";
import { CiRegressionRunRepository } from "./automated_contract_load_regression_ci_suite_adapter.ts";
import {
  F15_API_BASE,
  F15_EVENT_TYPE,
  F15_FEATURE_ID,
  type CiSuiteEvaluationResult,
  type CiSuiteRunRecord,
  type CiSuiteRunStatus,
  type ContractCheck,
  type CreateCiSuiteRunInput,
  type UpdateCiSuiteRunInput,
} from "./automated_contract_load_regression_ci_suite_schema.ts";

export class CiSuiteServiceError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryAfterSec?: number;

  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = "CiSuiteServiceError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

export interface CiSuiteEventData {
  id: string;
  suiteName: string;
  targetRef: string;
  status: CiSuiteRunStatus;
  passRate: number;
  p95Ms: number;
  evidenceDigest: string;
  degradedFallbackUsed: boolean;
  version: number;
  actorId: string;
}

export interface ContractPassRateSummary {
  totalChecks: number;
  passedChecks: number;
  failedChecks: string[];
  passRate: number;
}

export interface SlaGateEvaluation extends ContractPassRateSummary {
  status: "passed" | "failed";
  p95Ms: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
  slaP95BudgetMs: number;
  contractsPassed: boolean;
  latencyWithinBudget: boolean;
}

export function computeContractPassRate(checks: readonly ContractCheck[]): ContractPassRateSummary {
  const totalChecks = checks.length;
  const failedChecks: string[] = [];
  let passedChecks = 0;

  for (const check of checks) {
    if (check.passed) {
      passedChecks += 1;
    } else {
      failedChecks.push(check.name);
    }
  }

  const passRate = totalChecks === 0 ? 0 : Number((passedChecks / totalChecks).toFixed(4));
  return { totalChecks, passedChecks, failedChecks, passRate };
}

export function computeExactP95Ms(samples: readonly number[]): number {
  if (samples.length === 0) {
    return 0;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const rankIndex = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return Number((sorted[rankIndex] ?? 0).toFixed(3));
}

export function evaluateSlaGate(
  checks: readonly ContractCheck[],
  latencySamplesMs: readonly number[],
  slaP95BudgetMs: number,
): SlaGateEvaluation {
  const summary = computeContractPassRate(checks);
  const sorted = [...latencySamplesMs].sort((a, b) => a - b);
  const p95Ms = computeExactP95Ms(sorted);
  const minMs = Number((sorted[0] ?? 0).toFixed(3));
  const maxMs = Number((sorted[sorted.length - 1] ?? 0).toFixed(3));
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  const meanMs = sorted.length === 0 ? 0 : Number((sum / sorted.length).toFixed(3));
  const contractsPassed = summary.failedChecks.length === 0;
  const latencyWithinBudget = p95Ms <= slaP95BudgetMs;
  const status: "passed" | "failed" = contractsPassed && latencyWithinBudget ? "passed" : "failed";

  return {
    ...summary,
    status,
    p95Ms,
    minMs,
    maxMs,
    meanMs,
    slaP95BudgetMs,
    contractsPassed,
    latencyWithinBudget,
  };
}

function buildEvidencePayload(input: {
  tenantId: string;
  idempotencyKey: string;
  suiteName: string;
  targetRef: string;
  passRate: number;
  p95Ms: number;
  status: CiSuiteRunStatus;
  degradedFallbackUsed: boolean;
}): string {
  return canonicalJson({
    featureId: F15_FEATURE_ID,
    tenantId: input.tenantId,
    idempotencyKey: input.idempotencyKey,
    suiteName: input.suiteName,
    targetRef: input.targetRef,
    passRate: input.passRate,
    p95Ms: input.p95Ms,
    status: input.status,
    degradedFallbackUsed: input.degradedFallbackUsed,
  });
}

export function verifyCiEvidenceDigest(secret: string, record: CiSuiteRunRecord): boolean {
  const payload = buildEvidencePayload({
    tenantId: record.tenantId,
    idempotencyKey: record.idempotencyKey,
    suiteName: record.suiteName,
    targetRef: record.targetRef,
    passRate: record.passRate,
    p95Ms: record.p95Ms,
    status: record.status,
    degradedFallbackUsed: record.degradedFallbackUsed,
  });
  return verifyHmacSha256Hex(secret, payload, record.result.evidenceDigest);
}

export interface AutomatedCiSuiteServiceDeps {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}

export class AutomatedCiSuiteService {
  private readonly db: DatabaseSync;
  private readonly repo: CiRegressionRunRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;

  constructor(deps: AutomatedCiSuiteServiceDeps) {
    this.db = deps.db;
    this.repo = new CiRegressionRunRepository(deps.db);
    this.env = deps.env ?? process.env;
    this.breaker = deps.breaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.limiter = deps.limiter ?? new TenantTokenBucketLimiter(30, 10);
  }

  private enforceRateLimit(tenantId: string): void {
    const decision = this.limiter.consume(tenantId, 1);
    if (!decision.allowed) {
      throw new CiSuiteServiceError(
        429,
        "RATE_LIMIT_EXCEEDED",
        `Tenant rate limit exceeded. Retry after ${decision.retryAfterSec}s.`,
        decision.retryAfterSec,
      );
    }
  }

  private resolveSigningSecret(): string {
    try {
      return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    } catch (err) {
      throw new CiSuiteServiceError(
        500,
        "SIGNING_SECRET_MISCONFIGURED",
        err instanceof Error ? err.message : "Invalid signing secret configuration.",
      );
    }
  }

  public health(): {
    status: "ok" | "degraded";
    featureId: string;
    circuitState: string;
    table: string;
    runCount: number;
  } {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS total FROM advance_grok_ci_regression_runs_f15`)
      .get() as { total: number } | undefined;
    const circuitState = this.breaker.getState();
    return {
      status: circuitState === "open" ? "degraded" : "ok",
      featureId: F15_FEATURE_ID,
      circuitState,
      table: "advance_grok_ci_regression_runs_f15",
      runCount: Number(row?.total ?? 0),
    };
  }

  public listRuns(
    tenantId: string,
    limit = 50,
    suiteName?: string,
  ): { items: CiSuiteRunRecord[]; total: number } {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);
    const items = this.repo.listByTenant(tenantId, limit, suiteName);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F15_FEATURE_ID,
      operation: "list_ci_suite_runs",
      units: 1,
      latencyMs: Date.now() - startedAt,
    });
    return { items, total: items.length };
  }

  public getRun(tenantId: string, id: string): CiSuiteRunRecord {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);
    const found = this.repo.findById(tenantId, id);
    if (!found) {
      throw new CiSuiteServiceError(404, "CI_RUN_NOT_FOUND", `CI regression run '${id}' not found.`);
    }
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F15_FEATURE_ID,
      operation: "get_ci_suite_run",
      units: 1,
      latencyMs: Date.now() - startedAt,
    });
    return found;
  }

  public createRun(
    tenantId: string,
    actorId: string,
    input: CreateCiSuiteRunInput,
  ): {
    record: CiSuiteRunRecord;
    replayed: boolean;
    event: CloudEventEnvelope<CiSuiteEventData>;
  } {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new CiSuiteServiceError(
          409,
          "IDEMPOTENCY_CONFLICT",
          `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        );
      }
      const replayEvent = buildCloudEvent<CiSuiteEventData>(
        F15_EVENT_TYPE,
        F15_API_BASE,
        tenantId,
        {
          id: existing.id,
          suiteName: existing.suiteName,
          targetRef: existing.targetRef,
          status: existing.status,
          passRate: existing.passRate,
          p95Ms: existing.p95Ms,
          evidenceDigest: existing.result.evidenceDigest,
          degradedFallbackUsed: existing.degradedFallbackUsed,
          version: existing.version,
          actorId,
        },
      );
      return { record: existing, replayed: true, event: replayEvent };
    }

    const signingSecret = this.resolveSigningSecret();
    const evaluation = evaluateSlaGate(
      input.contractChecks,
      input.latencySamplesMs,
      input.slaP95BudgetMs,
    );

    const circuitOpen = !this.breaker.allowRequest();
    let degradedFallbackUsed = false;
    let status: CiSuiteRunStatus = evaluation.status;

    if (input.simulatePoolDegraded === true) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
      status = "degraded_fallback";
    } else if (circuitOpen) {
      degradedFallbackUsed = true;
      status = "degraded_fallback";
    } else {
      this.breaker.recordSuccess();
    }

    const evidencePayload = buildEvidencePayload({
      tenantId,
      idempotencyKey: input.idempotencyKey,
      suiteName: input.suiteName,
      targetRef: input.targetRef,
      passRate: evaluation.passRate,
      p95Ms: evaluation.p95Ms,
      status,
      degradedFallbackUsed,
    });
    const evidenceDigest = hmacSha256Hex(signingSecret, evidencePayload);

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const now = new Date().toISOString();
    const id = `cirun_${randomUUID()}`;
    const result: CiSuiteEvaluationResult = {
      totalChecks: evaluation.totalChecks,
      passedChecks: evaluation.passedChecks,
      failedChecks: evaluation.failedChecks,
      passRate: evaluation.passRate,
      p95Ms: evaluation.p95Ms,
      minMs: evaluation.minMs,
      maxMs: evaluation.maxMs,
      meanMs: evaluation.meanMs,
      slaP95BudgetMs: evaluation.slaP95BudgetMs,
      contractsPassed: evaluation.contractsPassed,
      latencyWithinBudget: evaluation.latencyWithinBudget,
      degradedFallbackUsed,
      evidenceDigest,
    };

    const record: CiSuiteRunRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      suiteName: input.suiteName,
      targetRef: input.targetRef,
      passRate: evaluation.passRate,
      p95Ms: evaluation.p95Ms,
      status,
      version: 1,
      payload: input,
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
      featureId: F15_FEATURE_ID,
      operation: "create_ci_suite_run",
      units: Math.max(1, input.contractChecks.length),
      latencyMs: Date.now() - startedAt,
    });

    const event = buildCloudEvent<CiSuiteEventData>(F15_EVENT_TYPE, F15_API_BASE, tenantId, {
      id: record.id,
      suiteName: record.suiteName,
      targetRef: record.targetRef,
      status: record.status,
      passRate: record.passRate,
      p95Ms: record.p95Ms,
      evidenceDigest: record.result.evidenceDigest,
      degradedFallbackUsed: record.degradedFallbackUsed,
      version: record.version,
      actorId,
    });

    return { record, replayed: false, event };
  }

  public updateRun(
    tenantId: string,
    actorId: string,
    id: string,
    input: UpdateCiSuiteRunInput,
  ): {
    record: CiSuiteRunRecord;
    event: CloudEventEnvelope<CiSuiteEventData>;
  } {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      throw new CiSuiteServiceError(404, "CI_RUN_NOT_FOUND", `CI regression run '${id}' not found.`);
    }
    if (existing.version !== input.expectedVersion) {
      throw new CiSuiteServiceError(
        409,
        "VERSION_CONFLICT",
        `Expected version ${input.expectedVersion}, but current version is ${existing.version}.`,
      );
    }

    const signingSecret = this.resolveSigningSecret();
    const evidencePayload = buildEvidencePayload({
      tenantId,
      idempotencyKey: existing.idempotencyKey,
      suiteName: existing.suiteName,
      targetRef: existing.targetRef,
      passRate: existing.passRate,
      p95Ms: existing.p95Ms,
      status: input.status,
      degradedFallbackUsed: existing.degradedFallbackUsed,
    });
    const evidenceDigest = hmacSha256Hex(signingSecret, evidencePayload);

    const updatedResult: CiSuiteEvaluationResult = {
      ...existing.result,
      evidenceDigest,
      notes: input.notes ?? existing.result.notes,
      updatedBy: actorId,
    };

    const prevChecksum = existing.auditChecksum;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotencyKey,
      existing.payloadHash,
      input.status,
    );

    const updated = this.repo.updateWithOptimisticLock({
      id,
      tenantId,
      expectedVersion: input.expectedVersion,
      status: input.status,
      result: updatedResult,
      prevChecksum,
      auditChecksum,
      updatedAt: new Date().toISOString(),
    });

    if (!updated) {
      throw new CiSuiteServiceError(
        409,
        "VERSION_CONFLICT",
        `Optimistic lock failed for CI regression run '${id}'.`,
      );
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F15_FEATURE_ID,
      operation: "update_ci_suite_run",
      units: 1,
      latencyMs: Date.now() - startedAt,
    });

    const event = buildCloudEvent<CiSuiteEventData>(F15_EVENT_TYPE, F15_API_BASE, tenantId, {
      id: updated.id,
      suiteName: updated.suiteName,
      targetRef: updated.targetRef,
      status: updated.status,
      passRate: updated.passRate,
      p95Ms: updated.p95Ms,
      evidenceDigest: updated.result.evidenceDigest,
      degradedFallbackUsed: updated.degradedFallbackUsed,
      version: updated.version,
      actorId,
    });

    return { record: updated, event };
  }

  public deleteRun(tenantId: string, id: string): { deleted: true; id: string } {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const removed = this.repo.deleteById(tenantId, id);
    if (!removed) {
      throw new CiSuiteServiceError(404, "CI_RUN_NOT_FOUND", `CI regression run '${id}' not found.`);
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F15_FEATURE_ID,
      operation: "delete_ci_suite_run",
      units: 1,
      latencyMs: Date.now() - startedAt,
    });

    return { deleted: true, id };
  }
}
