import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch16FeatureFlag,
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
} from "../../server/prod/batch16-runtime.ts";
import { NlAiExecutionRepository } from "./autonomous_natural_language_ai_execution_adapter.ts";
import {
  F80_FEATURE_ID,
  type CreateNlExecutionInput,
  type NlAiExecutionRecord,
  type NlExecutionStep,
} from "./autonomous_natural_language_ai_execution_schema.ts";

const DESTRUCTIVE_TERMS = ["delete", "drop", "wire transfer", "terminate"] as const;

export interface NlAiExecutionOutcome {
  status: 200 | 201;
  replayed: boolean;
  record: NlAiExecutionRecord;
  event: CloudEventEnvelope;
}

export interface NlAiExecutionErrorOutcome {
  status: 400 | 404 | 409 | 429 | 503;
  error: string;
  ses2?: Ses2ErrorEnvelope;
}

function summarizeGoal(goal: string): string {
  const normalized = goal.replace(/\s+/g, " ").trim();
  if (normalized.length <= 160) return normalized;
  return `${normalized.slice(0, 157)}...`;
}

function findDestructiveMatches(text: string): string[] {
  const lower = text.toLowerCase();
  return DESTRUCTIVE_TERMS.filter((term) => lower.includes(term));
}

function classifyStepAction(
  clause: string,
  index: number,
  total: number,
  destructive: boolean,
): NlExecutionStep["action"] {
  if (destructive) return "destructive_action";
  const lower = clause.toLowerCase();
  if (index === 0 && (lower.includes("open") || lower.includes("go to") || lower.includes("navigate"))) {
    return "navigate";
  }
  if (
    index === total - 1 ||
    lower.includes("verify") ||
    lower.includes("confirm") ||
    lower.includes("assert") ||
    lower.includes("check")
  ) {
    return "verify";
  }
  if (lower.includes("read") || lower.includes("extract") || lower.includes("inspect") || lower.includes("list")) {
    return "inspect";
  }
  return "interact";
}

function splitGoalIntoClauses(goal: string): string[] {
  const parts = goal
    .split(/(?:\b(?:and then|then|after that|finally)\b|[.;|\n]+|->)/i)
    .map((segment) => segment.replace(/\s+/g, " ").trim())
    .filter((segment) => segment.length > 0);
  return parts.length > 0 ? parts : [goal.trim()];
}

export class NlAiExecutionService {
  private readonly db: DatabaseSync;
  private readonly repo: NlAiExecutionRepository;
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
    this.repo = new NlAiExecutionRepository(db);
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

  private signReceipt(tenantId: string, goalSummary: string, plannedSteps: number): string {
    return hmacSha256Hex(
      this.signingSecret,
      canonicalJson({
        featureId: F80_FEATURE_ID,
        tenantId,
        goalSummary,
        plannedSteps,
      }),
    );
  }

  verifyReceipt(
    tenantId: string,
    goalSummary: string,
    plannedSteps: number,
    providedHmac: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.signingSecret,
      canonicalJson({
        featureId: F80_FEATURE_ID,
        tenantId,
        goalSummary,
        plannedSteps,
      }),
      providedHmac,
    );
  }

  private buildExecutionDag(
    tenantId: string,
    executionId: string,
    input: CreateNlExecutionInput,
  ): {
    steps: NlExecutionStep[];
    flaggedKeywords: string[];
    degradedFallbackUsed: boolean;
  } {
    const rawClauses = splitGoalIntoClauses(input.naturalLanguageGoal);
    const candidateClauses: string[] = [];

    const firstLower = rawClauses[0]?.toLowerCase() ?? "";
    const startsWithNav =
      firstLower.startsWith("open ") ||
      firstLower.startsWith("go to ") ||
      firstLower.startsWith("navigate ");
    if (!startsWithNav && input.maxSteps > 1) {
      candidateClauses.push(`Navigate to ${input.targetOrigin} and establish verified session`);
    }
    candidateClauses.push(...rawClauses);

    const truncated = candidateClauses.length > input.maxSteps;
    const boundedClauses = candidateClauses.slice(0, input.maxSteps);
    const flaggedSet = new Set<string>();

    const steps: NlExecutionStep[] = boundedClauses.map((clause, index) => {
      const matchedKeywords = findDestructiveMatches(clause);
      for (const term of matchedKeywords) {
        flaggedSet.add(term);
      }
      const destructive = matchedKeywords.length > 0;
      const stepId = `step_${String(index + 1).padStart(2, "0")}`;
      const checkpointId = `chk_${sha256Hex(`${tenantId}:${executionId}:${stepId}:${clause}`).slice(0, 12)}`;
      const action = classifyStepAction(clause, index, boundedClauses.length, destructive);
      const guardrailRequired = destructive && input.requireApprovalForDestructive;

      return {
        stepId,
        stepIndex: index + 1,
        action,
        description: clause,
        dependsOn: index === 0 ? [] : [`step_${String(index).padStart(2, "0")}`],
        destructive,
        matchedKeywords,
        guardrailRequired,
        checkpointId,
        rollbackAction: destructive
          ? `halt_and_restore:${checkpointId}`
          : `restore_snapshot:${checkpointId}`,
        dryRunSimulated: input.dryRun,
      };
    });

    return {
      steps,
      flaggedKeywords: Array.from(flaggedSet),
      degradedFallbackUsed: truncated,
    };
  }

  planExecution(
    tenantId: string,
    input: CreateNlExecutionInput,
  ): NlAiExecutionOutcome | NlAiExecutionErrorOutcome {
    const startMs = performance.now();

    if (!evaluateBatch16FeatureFlag("r15.f80.autonomous_nl_ai_execution")) {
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
          "Autonomous NL execution planner temporarily unavailable",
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
          "ai.advancegrok.nl_ai_execution.replayed",
          `/advance-grok/${F80_FEATURE_ID.toLowerCase()}`,
          tenantId,
          {
            id: existing.id,
            goalSummary: existing.goalSummary,
            plannedSteps: existing.plannedSteps,
            guardrailStatus: existing.guardrailStatus,
            status: existing.status,
          },
        ),
      };
    }

    const id = `nl80_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const goalSummary = summarizeGoal(input.naturalLanguageGoal);
    const { steps, flaggedKeywords, degradedFallbackUsed } = this.buildExecutionDag(
      tenantId,
      id,
      input,
    );
    const plannedSteps = steps.length;
    const hasDestructiveAction = flaggedKeywords.length > 0;
    const guardrailStatus =
      hasDestructiveAction && input.requireApprovalForDestructive
        ? "approval_required"
        : "approved";
    const status =
      guardrailStatus === "approval_required"
        ? "approval_required"
        : input.dryRun
          ? "dry_run"
          : "planned";

    const rollbackCheckpoints = steps.map((step) => step.checkpointId);
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const executionReceiptHmac = this.signReceipt(tenantId, goalSummary, plannedSteps);

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F80_FEATURE_ID,
      goalSummary,
      targetOrigin: input.targetOrigin,
      plannedSteps,
      guardrailStatus,
      hitlApprovalRequired: guardrailStatus === "approval_required",
      destructiveVerbsDetected: flaggedKeywords,
      requireApprovalForDestructive: input.requireApprovalForDestructive,
      dryRun: input.dryRun,
      rollbackCheckpoints,
      steps,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      goalSummary,
      plannedSteps,
      guardrailStatus,
      status,
      payloadHash,
      createdAt: now,
    });

    const record: NlAiExecutionRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      goalSummary,
      plannedSteps,
      guardrailStatus,
      executionReceiptHmac,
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

    const durationMs = Number((performance.now() - startMs).toFixed(2));

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F80_FEATURE_ID,
      operation: "plan_nl_execution",
      units: 1,
      latencyMs: durationMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f80.plan_nl_execution",
      tenantId,
      durationMs,
      status: "ok",
      attributes: {
        targetOrigin: input.targetOrigin,
        plannedSteps,
        guardrailStatus,
        dryRun: input.dryRun,
        hasDestructiveAction,
      },
      timestamp: now,
    });

    const event = buildCloudEvent(
      "ai.advancegrok.nl_ai_execution.planned",
      `/advance-grok/${F80_FEATURE_ID.toLowerCase()}`,
      tenantId,
      {
        id: record.id,
        goalSummary: record.goalSummary,
        plannedSteps: record.plannedSteps,
        guardrailStatus: record.guardrailStatus,
        status: record.status,
      },
    );

    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): NlAiExecutionRecord | null {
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
  ): { record: NlAiExecutionRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    const updatedResult: Record<string, unknown> = {
      ...existing.result,
      ...(notes !== undefined ? { notes } : {}),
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
        goalSummary: row.goalSummary,
        plannedSteps: row.plannedSteps,
        guardrailStatus: row.guardrailStatus,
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
      featureId: F80_FEATURE_ID,
      status: "healthy",
      circuitBreakerState: this.breaker.getState(),
      recentSpans: this.spans.snapshot(5),
    };
  }

  getTenantUsage(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F80_FEATURE_ID);
  }
}
