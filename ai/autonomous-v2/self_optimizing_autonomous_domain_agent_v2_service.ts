import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch7FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch7-runtime.ts";
import { AutonomousAgentV2Repository } from "./self_optimizing_autonomous_domain_agent_v2_adapter.ts";
import {
  F35_API_BASE,
  F35_EVENT_TYPE,
  F35_FEATURE_ID,
  type AutonomousAgentRunDto,
  type AutonomousAgentRunRecord,
  type CreateAutonomousRunInput,
  type ExecutedPlanStep,
  type PlanAction,
  type PlanGraphExecutionResult,
  type PlanNode,
  type UpdateAutonomousRunInput,
} from "./self_optimizing_autonomous_domain_agent_v2_schema.ts";

export const F35_SPINUP_SLA_MS = 1_500;

export class AutonomousAgentV2Error extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly envelope?: Ses2ErrorEnvelope;

  constructor(status: number, code: string, message: string, envelope?: Ses2ErrorEnvelope) {
    super(message);
    this.name = "AutonomousAgentV2Error";
    this.status = status;
    this.code = code;
    this.envelope = envelope;
  }
}

const ACTION_REWARD_WEIGHTS: Readonly<Record<PlanAction, number>> = {
  plan: 0.16,
  tool_call: 0.24,
  observe: 0.18,
  reflect: 0.22,
  finalize: 0.2,
};

function clampUnit(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return Number(value.toFixed(4));
}

function roundMs(value: number): number {
  return Number(Math.max(0.01, value).toFixed(3));
}

export function executeBoundedPlanGraph(
  input: CreateAutonomousRunInput,
  options?: { degradedMode?: boolean },
): PlanGraphExecutionResult {
  const spinupStart = performance.now();
  const degradedMode = Boolean(options?.degradedMode);

  if (input.planNodes.length > input.maxSteps) {
    throw new AutonomousAgentV2Error(
      400,
      "MAX_STEPS_EXCEEDED",
      `Plan contains ${input.planNodes.length} nodes, exceeding maxSteps (${input.maxSteps}).`,
    );
  }

  const nodeMap = new Map<string, PlanNode>();
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const node of input.planNodes) {
    if (nodeMap.has(node.id)) {
      throw new AutonomousAgentV2Error(
        400,
        "DUPLICATE_PLAN_NODE",
        `Duplicate plan node id: ${node.id}.`,
      );
    }
    nodeMap.set(node.id, node);
    inDegree.set(node.id, 0);
    adjacency.set(node.id, []);
  }

  for (const node of input.planNodes) {
    const seenDeps = new Set<string>();
    for (const depId of node.dependsOn) {
      if (depId === node.id) {
        throw new AutonomousAgentV2Error(
          400,
          "PLAN_GRAPH_CYCLE_DETECTED",
          `Self-loop cycle detected on plan node '${node.id}'.`,
        );
      }
      if (!nodeMap.has(depId)) {
        throw new AutonomousAgentV2Error(
          400,
          "UNKNOWN_PLAN_DEPENDENCY",
          `Plan node '${node.id}' depends on unknown node '${depId}'.`,
        );
      }
      if (seenDeps.has(depId)) {
        continue;
      }
      seenDeps.add(depId);
      const nextList = adjacency.get(depId);
      if (nextList) {
        nextList.push(node.id);
      }
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, degree] of inDegree.entries()) {
    if (degree === 0) {
      queue.push(id);
    }
  }
  queue.sort();

  const executionOrder: string[] = [];
  while (queue.length > 0) {
    const currentId = queue.shift();
    if (!currentId) break;
    executionOrder.push(currentId);
    const dependents = adjacency.get(currentId) ?? [];
    for (const dep of dependents) {
      const nextDeg = (inDegree.get(dep) ?? 0) - 1;
      inDegree.set(dep, nextDeg);
      if (nextDeg === 0) {
        queue.push(dep);
        queue.sort();
      }
    }
  }

  if (executionOrder.length !== nodeMap.size) {
    throw new AutonomousAgentV2Error(
      400,
      "PLAN_GRAPH_CYCLE_DETECTED",
      "Cycle detected in autonomous ReAct plan graph during topological sort.",
    );
  }

  let totalEstimatedTokens = 0;
  for (const nodeId of executionOrder) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;
    totalEstimatedTokens += node.estimatedTokens;
  }

  if (totalEstimatedTokens > input.tokenBudget) {
    throw new AutonomousAgentV2Error(
      400,
      "TOKEN_BUDGET_EXCEEDED",
      `Plan requires ${totalEstimatedTokens} tokens, exceeding tokenBudget (${input.tokenBudget}).`,
    );
  }

  let cumulativeTokens = 0;
  let weightedActionSum = 0;
  const distinctActions = new Set<PlanAction>();
  const steps: ExecutedPlanStep[] = [];

  for (let i = 0; i < executionOrder.length; i += 1) {
    const nodeId = executionOrder[i];
    if (!nodeId) continue;
    const node = nodeMap.get(nodeId);
    if (!node) continue;
    cumulativeTokens += node.estimatedTokens;
    distinctActions.add(node.action);
    const actionWeight = ACTION_REWARD_WEIGHTS[node.action];
    weightedActionSum += actionWeight;
    const budgetEfficiencyStep = 1 - Math.min(1, cumulativeTokens / input.tokenBudget) * 0.25;
    const stepReward = clampUnit(
      (actionWeight * 2.5 + 0.35) * budgetEfficiencyStep * (degradedMode ? 0.85 : 1),
    );
    steps.push({
      stepIndex: i + 1,
      nodeId: node.id,
      action: node.action,
      dependsOn: [...node.dependsOn],
      estimatedTokens: node.estimatedTokens,
      cumulativeTokens,
      stepReward,
      state: degradedMode ? "degraded_simulated" : "executed",
    });
  }

  const budgetUtilization = clampUnit(totalEstimatedTokens / input.tokenBudget);
  const coverageScore = distinctActions.size / 5;
  const efficiencyBonus = clampUnit(1 - Math.abs(budgetUtilization - 0.55));
  const actionBalance = Math.min(1, weightedActionSum / Math.max(0.4, executionOrder.length * 0.22));
  const rawReward =
    0.4 * coverageScore +
    0.35 * efficiencyBonus +
    0.25 * actionBalance -
    (degradedMode ? 0.12 : 0);
  const rewardScore = clampUnit(rawReward);

  const optimizationSuggestions: string[] = [];
  if (!distinctActions.has("reflect")) {
    optimizationSuggestions.push("Add a 'reflect' node to improve self-optimization reward stability.");
  }
  if (!distinctActions.has("finalize")) {
    optimizationSuggestions.push("Include a terminal 'finalize' node to guarantee deterministic closure.");
  }
  if (budgetUtilization > 0.85) {
    optimizationSuggestions.push("Prune redundant tool_call nodes or raise tokenBudget headroom.");
  }
  if (degradedMode) {
    optimizationSuggestions.push("Sandbox circuit degraded: rerun once isolated runtime recovers.");
  }

  const spinupMs = roundMs(performance.now() - spinupStart);
  const slaPassed = spinupMs < F35_SPINUP_SLA_MS;

  return {
    executionOrder,
    steps,
    stepCount: steps.length,
    totalEstimatedTokens,
    tokenBudget: input.tokenBudget,
    budgetUtilization,
    rewardScore,
    spinupMs,
    slaPassed,
    sandboxMode: degradedMode ? "degraded_local" : "isolated",
    optimizationSuggestions,
  };
}

function toDto(record: AutonomousAgentRunRecord): AutonomousAgentRunDto {
  return {
    id: record.id,
    tenantId: record.tenantId,
    idempotencyKey: record.idempotencyKey,
    domain: record.domain,
    stepCount: record.stepCount,
    rewardScore: record.rewardScore,
    spinupMs: record.spinupMs,
    status: record.status,
    version: record.version,
    degradedFallbackUsed: record.degradedFallbackUsed,
    auditChecksum: record.auditChecksum,
    prevChecksum: record.prevChecksum,
    payload: JSON.parse(record.payloadJson) as CreateAutonomousRunInput,
    result: JSON.parse(record.resultJson) as PlanGraphExecutionResult,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export interface CreateRunResponse {
  run: AutonomousAgentRunDto;
  idempotentReplay: boolean;
  event: CloudEventEnvelope<AutonomousAgentRunDto>;
  ses2Envelope?: Ses2ErrorEnvelope;
}

export interface AuditVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  reason: string | null;
}

export interface AutonomousAgentServiceHealth {
  featureId: string;
  status: "ok" | "degraded";
  circuitState: string;
  boundedReactGraphFlag: boolean;
  otelSpanCount: number;
  spinupSlaMs: number;
  timestamp: string;
}

export class AutonomousAgentV2Service {
  private readonly db: DatabaseSync;
  private readonly repo: AutonomousAgentV2Repository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;

  constructor(options: { db: DatabaseSync; rateLimitCapacity?: number }) {
    this.db = options.db;
    this.repo = new AutonomousAgentV2Repository(options.db);
    this.breaker = new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.limiter = new TenantTokenBucketLimiter(options.rateLimitCapacity ?? 60, 1);
    this.spans = new OtelSpanRingBuffer(1_000);
  }

  public checkRateLimit(tenantId: string): { allowed: boolean; retryAfterSec: number } {
    return this.limiter.consume(tenantId, 1);
  }

  public getHealth(): AutonomousAgentServiceHealth {
    const circuitState = this.breaker.getState();
    const flagEnabled = evaluateBatch7FeatureFlag("r15.f35.bounded_react_graph");
    return {
      featureId: F35_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "ok",
      circuitState,
      boundedReactGraphFlag: flagEnabled,
      otelSpanCount: this.spans.size(),
      spinupSlaMs: F35_SPINUP_SLA_MS,
      timestamp: new Date().toISOString(),
    };
  }

  public listRuns(tenantId: string, limit = 50): AutonomousAgentRunDto[] {
    const started = performance.now();
    const records = this.repo.listByTenant(tenantId, limit);
    this.spans.record({
      featureId: F35_FEATURE_ID,
      operation: "list_runs",
      tenantId,
      status: "ok",
      durationMs: roundMs(performance.now() - started),
      attributes: { count: records.length },
    });
    return records.map(toDto);
  }

  public getRun(tenantId: string, id: string): AutonomousAgentRunDto {
    const started = performance.now();
    const record = this.repo.findById(tenantId, id);
    if (!record) {
      throw new AutonomousAgentV2Error(404, "RUN_NOT_FOUND", `Autonomous agent run '${id}' not found.`);
    }
    this.spans.record({
      featureId: F35_FEATURE_ID,
      operation: "get_run",
      tenantId,
      status: "ok",
      durationMs: roundMs(performance.now() - started),
      attributes: { runId: id },
    });
    return toDto(record);
  }

  public createRun(tenantId: string, input: CreateAutonomousRunInput): CreateRunResponse {
    const started = performance.now();
    if (!evaluateBatch7FeatureFlag("r15.f35.bounded_react_graph")) {
      throw new AutonomousAgentV2Error(
        503,
        "FEATURE_DISABLED",
        "Feature flag r15.f35.bounded_react_graph is disabled.",
      );
    }

    const payloadJson = canonicalJson(input);
    const payloadHash = sha256Hex(payloadJson);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new AutonomousAgentV2Error(
          409,
          "IDEMPOTENCY_CONFLICT",
          `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        );
      }
      const dto = toDto(existing);
      this.spans.record({
        featureId: F35_FEATURE_ID,
        operation: "create_run_replay",
        tenantId,
        status: "ok",
        durationMs: roundMs(performance.now() - started),
        attributes: { idempotentReplay: true, runId: existing.id },
      });
      return {
        run: dto,
        idempotentReplay: true,
        event: buildCloudEvent(F35_EVENT_TYPE, F35_API_BASE, tenantId, dto),
      };
    }

    let degradedFallbackUsed = false;
    let ses2Envelope: Ses2ErrorEnvelope | undefined;
    if (input.simulateSandboxDegraded === true || !this.breaker.allowRequest()) {
      degradedFallbackUsed = true;
      this.breaker.recordFailure();
      ses2Envelope = buildSes2ErrorEnvelope(
        "CORE_F35",
        "Isolated agent sandbox unavailable; executed bounded ReAct plan in degraded local mode.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.breaker.recordSuccess();
    }

    const execution = executeBoundedPlanGraph(input, { degradedMode: degradedFallbackUsed });
    const status = degradedFallbackUsed ? "degraded" : "completed";
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: AutonomousAgentRunRecord = {
      id: `run_f35_${randomUUID()}`,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      domain: input.domain,
      stepCount: execution.stepCount,
      rewardScore: execution.rewardScore,
      spinupMs: execution.spinupMs,
      status,
      version: 1,
      payloadJson,
      resultJson: JSON.stringify(execution),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    };

    const inserted = this.repo.insert(record);
    const dto = toDto(inserted);
    const durationMs = roundMs(performance.now() - started);

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F35_FEATURE_ID,
      operation: "execute_plan_graph",
      units: execution.totalEstimatedTokens,
      latencyMs: durationMs,
    });

    this.spans.record({
      featureId: F35_FEATURE_ID,
      operation: "create_run",
      tenantId,
      status: degradedFallbackUsed ? "degraded" : "ok",
      durationMs,
      attributes: {
        domain: input.domain,
        stepCount: execution.stepCount,
        rewardScore: execution.rewardScore,
        spinupMs: execution.spinupMs,
        degradedFallbackUsed,
      },
    });

    return {
      run: dto,
      idempotentReplay: false,
      event: buildCloudEvent(F35_EVENT_TYPE, F35_API_BASE, tenantId, dto),
      ses2Envelope,
    };
  }

  public updateRun(
    tenantId: string,
    id: string,
    input: UpdateAutonomousRunInput,
  ): AutonomousAgentRunDto {
    const started = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      throw new AutonomousAgentV2Error(404, "RUN_NOT_FOUND", `Autonomous agent run '${id}' not found.`);
    }
    if (existing.version !== input.expectedVersion) {
      throw new AutonomousAgentV2Error(
        409,
        "VERSION_CONFLICT",
        `Expected version ${input.expectedVersion}, but current version is ${existing.version}.`,
      );
    }

    const nextAuditChecksum = computeAuditChecksum(
      existing.prevChecksum,
      existing.tenantId,
      existing.idempotencyKey,
      existing.payloadHash,
      input.status,
    );
    const updated = this.repo.updateWithOptimisticLock(
      tenantId,
      id,
      input.expectedVersion,
      input.status,
      nextAuditChecksum,
      new Date().toISOString(),
    );
    if (!updated) {
      throw new AutonomousAgentV2Error(
        409,
        "VERSION_CONFLICT",
        `Concurrent update detected for run '${id}'.`,
      );
    }

    this.spans.record({
      featureId: F35_FEATURE_ID,
      operation: "update_run",
      tenantId,
      status: "ok",
      durationMs: roundMs(performance.now() - started),
      attributes: { runId: id, nextStatus: input.status, version: updated.version },
    });
    return toDto(updated);
  }

  public deleteRun(tenantId: string, id: string): void {
    const started = performance.now();
    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      throw new AutonomousAgentV2Error(404, "RUN_NOT_FOUND", `Autonomous agent run '${id}' not found.`);
    }
    this.spans.record({
      featureId: F35_FEATURE_ID,
      operation: "delete_run",
      tenantId,
      status: "ok",
      durationMs: roundMs(performance.now() - started),
      attributes: { runId: id },
    });
  }

  public verifyAuditChain(tenantId?: string): AuditVerificationResult {
    const records = this.repo.listAllForAudit(tenantId);
    const lastByTenant = new Map<string, string>();
    for (const record of records) {
      const expectedPrev = lastByTenant.get(record.tenantId) ?? GENESIS_CHECKSUM;
      if (record.prevChecksum !== expectedPrev) {
        return {
          valid: false,
          checkedCount: records.length,
          brokenAtId: record.id,
          reason: `prev_checksum mismatch for run '${record.id}'.`,
        };
      }
      const expectedChecksum = computeAuditChecksum(
        record.prevChecksum,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.status,
      );
      if (record.auditChecksum !== expectedChecksum) {
        return {
          valid: false,
          checkedCount: records.length,
          brokenAtId: record.id,
          reason: `audit_checksum mismatch for run '${record.id}'.`,
        };
      }
      lastByTenant.set(record.tenantId, record.auditChecksum);
    }
    return {
      valid: true,
      checkedCount: records.length,
      brokenAtId: null,
      reason: null,
    };
  }
}
