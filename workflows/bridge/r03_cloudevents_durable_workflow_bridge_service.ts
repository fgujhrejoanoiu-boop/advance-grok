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
import { WorkflowBridgeRepository } from "./r03_cloudevents_durable_workflow_bridge_adapter.ts";
import {
  F13_API_BASE,
  F13_EVENT_TYPE,
  F13_FEATURE_ID,
  type CreateWorkflowBridgeInput,
  type SignedWorkflowBridgeResult,
  type UpdateWorkflowBridgeInput,
  type WorkflowBridgeCloudEventData,
  type WorkflowBridgeRecord,
  type WorkflowBridgeStatus,
  type WorkflowBridgeWithSteps,
  type WorkflowStepRecord,
} from "./r03_cloudevents_durable_workflow_bridge_schema.ts";

export const VALID_STATUS_TRANSITIONS: Record<WorkflowBridgeStatus, readonly WorkflowBridgeStatus[]> = {
  queued: ["running", "completed", "compensated", "failed", "degraded_fallback"],
  running: ["completed", "compensated", "failed", "degraded_fallback"],
  degraded_fallback: ["queued", "running", "completed", "compensated", "failed"],
  failed: ["queued", "compensated"],
  completed: ["compensated"],
  compensated: [],
};

export class WorkflowBridgeServiceError extends Error {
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
    this.name = "WorkflowBridgeServiceError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = options?.retryAfterSec;
    this.details = options?.details;
  }
}

export interface WorkflowBridgeServiceDeps {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}

export interface CreateWorkflowBridgeOutcome {
  item: WorkflowBridgeWithSteps;
  idempotentReplay: boolean;
  usageRecordId: string | null;
}

export interface UpdateWorkflowBridgeOutcome {
  item: WorkflowBridgeWithSteps;
  usageRecordId: string;
}

export interface DeleteWorkflowBridgeOutcome {
  deleted: true;
  id: string;
  usageRecordId: string;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function parseSignedResult(raw: string): SignedWorkflowBridgeResult {
  return JSON.parse(raw) as SignedWorkflowBridgeResult;
}

export class WorkflowBridgeService {
  private readonly db: DatabaseSync;
  private readonly repo: WorkflowBridgeRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;

  constructor(deps: WorkflowBridgeServiceDeps) {
    this.db = deps.db;
    this.repo = new WorkflowBridgeRepository(deps.db);
    this.env = deps.env ?? process.env;
    this.breaker = deps.breaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.limiter = deps.limiter ?? new TenantTokenBucketLimiter(30, 10);
  }

  public getCircuitState(): "closed" | "open" | "half-open" {
    return this.breaker.getState();
  }

  private getSigningSecret(): string {
    try {
      return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    } catch (error) {
      throw new WorkflowBridgeServiceError(
        500,
        "SIGNING_SECRET_MISCONFIGURED",
        error instanceof Error ? error.message : "Invalid signing secret configuration.",
      );
    }
  }

  private enforceRateLimit(tenantId: string): void {
    const decision = this.limiter.consume(tenantId, 1);
    if (!decision.allowed) {
      throw new WorkflowBridgeServiceError(
        429,
        "RATE_LIMITED",
        "Tenant rate limit exceeded. Retry after cooldown.",
        { retryAfterSec: decision.retryAfterSec },
      );
    }
  }

  public signCloudEvent(
    cloudEvent: CloudEventEnvelope<WorkflowBridgeCloudEventData>,
  ): string {
    const secret = this.getSigningSecret();
    return hmacSha256Hex(secret, canonicalJson(cloudEvent));
  }

  public verifyCloudEventSignature(
    cloudEvent: CloudEventEnvelope<WorkflowBridgeCloudEventData>,
    signatureHex: string,
  ): boolean {
    const secret = this.getSigningSecret();
    return verifyHmacSha256Hex(secret, canonicalJson(cloudEvent), signatureHex);
  }

  public create(tenantId: string, input: CreateWorkflowBridgeInput): CreateWorkflowBridgeOutcome {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const canonicalPayload = canonicalJson({
      schemaVersion: input.schemaVersion,
      workflowId: input.workflowId,
      eventType: input.eventType,
      steps: input.steps,
      payload: input.payload,
    });
    const payloadHash = sha256Hex(canonicalPayload);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing !== null) {
      if (existing.payloadHash !== payloadHash) {
        throw new WorkflowBridgeServiceError(
          409,
          "IDEMPOTENCY_CONFLICT",
          `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        );
      }
      const steps = this.repo.listSteps(tenantId, existing.id);
      return {
        item: {
          record: existing,
          steps,
          result: parseSignedResult(existing.resultJson),
        },
        idempotentReplay: true,
        usageRecordId: null,
      };
    }

    let degradedFallbackUsed = false;
    let status: WorkflowBridgeStatus = "queued";
    let stepState = input.steps[0] ?? "init";

    if (input.simulatePoolDegraded === true) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
      status = "degraded_fallback";
      stepState = "degraded_pool_fallback";
    } else if (!this.breaker.allowRequest()) {
      degradedFallbackUsed = true;
      status = "degraded_fallback";
      stepState = "circuit_open_fallback";
    } else {
      this.breaker.recordSuccess();
    }

    const now = new Date().toISOString();
    const bridgeId = `wfb_${randomUUID()}`;
    const cloudEvent = buildCloudEvent<WorkflowBridgeCloudEventData>(
      F13_EVENT_TYPE,
      F13_API_BASE,
      tenantId,
      {
        bridgeId,
        workflowId: input.workflowId,
        eventType: input.eventType,
        stepState,
        status,
        steps: [...input.steps],
        payload: input.payload,
        degradedFallbackUsed,
      },
    );
    const signature = this.signCloudEvent(cloudEvent);
    const signedResult: SignedWorkflowBridgeResult = {
      cloudEvent,
      signatureAlg: "hmac-sha256",
      signature,
      degradedFallbackUsed,
      circuitState: this.breaker.getState(),
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: WorkflowBridgeRecord = {
      id: bridgeId,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      workflowId: input.workflowId,
      eventType: input.eventType,
      stepState,
      status,
      version: 1,
      payloadJson: canonicalJson(input.payload),
      resultJson: canonicalJson(signedResult),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    };

    const steps: WorkflowStepRecord[] = input.steps.map((stepName) => ({
      stepId: `stp_${randomUUID()}`,
      bridgeId,
      tenantId,
      stepName,
      stepStatus: degradedFallbackUsed ? "degraded_fallback" : "pending",
      createdAt: now,
    }));

    this.repo.insertWithSteps(record, steps);

    const usageRecordId = recordImmutableUsage(this.db, {
      tenantId,
      featureId: F13_FEATURE_ID,
      operation: degradedFallbackUsed ? "create_degraded_fallback" : "create",
      units: Math.max(1, steps.length),
      latencyMs: Math.max(1, Date.now() - startedAt),
    });

    return {
      item: {
        record,
        steps,
        result: signedResult,
      },
      idempotentReplay: false,
      usageRecordId,
    };
  }

  public list(tenantId: string, limit = 50): WorkflowBridgeWithSteps[] {
    this.enforceRateLimit(tenantId);
    const records = this.repo.listByTenant(tenantId, limit);
    return records.map((record) => ({
      record,
      steps: this.repo.listSteps(tenantId, record.id),
      result: parseSignedResult(record.resultJson),
    }));
  }

  public getById(tenantId: string, id: string): WorkflowBridgeWithSteps {
    this.enforceRateLimit(tenantId);
    const record = this.repo.findById(tenantId, id);
    if (record === null) {
      throw new WorkflowBridgeServiceError(404, "NOT_FOUND", `Workflow bridge '${id}' not found.`);
    }
    const steps = this.repo.listSteps(tenantId, record.id);
    return {
      record,
      steps,
      result: parseSignedResult(record.resultJson),
    };
  }

  public update(
    tenantId: string,
    id: string,
    input: UpdateWorkflowBridgeInput,
  ): UpdateWorkflowBridgeOutcome {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const existing = this.repo.findById(tenantId, id);
    if (existing === null) {
      throw new WorkflowBridgeServiceError(404, "NOT_FOUND", `Workflow bridge '${id}' not found.`);
    }

    if (existing.version !== input.expectedVersion) {
      throw new WorkflowBridgeServiceError(
        409,
        "VERSION_CONFLICT",
        `Optimistic lock conflict: expected version ${input.expectedVersion}, actual version ${existing.version}.`,
      );
    }

    if (
      input.status !== existing.status &&
      !VALID_STATUS_TRANSITIONS[existing.status].includes(input.status)
    ) {
      throw new WorkflowBridgeServiceError(
        409,
        "INVALID_STATE_TRANSITION",
        `Cannot transition workflow bridge from '${existing.status}' to '${input.status}'.`,
      );
    }

    const nextStepState = input.stepState ?? existing.stepState;
    const existingSteps = this.repo.listSteps(tenantId, existing.id);
    const payloadObj = parseJsonObject(existing.payloadJson);

    const cloudEvent = buildCloudEvent<WorkflowBridgeCloudEventData>(
      F13_EVENT_TYPE,
      F13_API_BASE,
      tenantId,
      {
        bridgeId: existing.id,
        workflowId: existing.workflowId,
        eventType: existing.eventType,
        stepState: nextStepState,
        status: input.status,
        steps: existingSteps.map((s) => s.stepName),
        payload: payloadObj,
        degradedFallbackUsed: existing.degradedFallbackUsed || input.status === "degraded_fallback",
      },
    );
    const signature = this.signCloudEvent(cloudEvent);
    const signedResult: SignedWorkflowBridgeResult = {
      cloudEvent,
      signatureAlg: "hmac-sha256",
      signature,
      degradedFallbackUsed: existing.degradedFallbackUsed || input.status === "degraded_fallback",
      circuitState: this.breaker.getState(),
    };

    const prevChecksum = existing.auditChecksum;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotencyKey,
      existing.payloadHash,
      input.status,
    );
    const updatedAt = new Date().toISOString();

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id: existing.id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      stepState: nextStepState,
      resultJson: canonicalJson(signedResult),
      prevChecksum,
      auditChecksum,
      updatedAt,
    });

    if (updated === null) {
      throw new WorkflowBridgeServiceError(
        409,
        "VERSION_CONFLICT",
        `Optimistic lock conflict while updating workflow bridge '${id}'.`,
      );
    }

    const usageRecordId = recordImmutableUsage(this.db, {
      tenantId,
      featureId: F13_FEATURE_ID,
      operation: "update",
      units: 1,
      latencyMs: Math.max(1, Date.now() - startedAt),
    });

    const updatedSteps = this.repo.listSteps(tenantId, updated.id);
    return {
      item: {
        record: updated,
        steps: updatedSteps,
        result: signedResult,
      },
      usageRecordId,
    };
  }

  public delete(tenantId: string, id: string): DeleteWorkflowBridgeOutcome {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      throw new WorkflowBridgeServiceError(404, "NOT_FOUND", `Workflow bridge '${id}' not found.`);
    }

    const usageRecordId = recordImmutableUsage(this.db, {
      tenantId,
      featureId: F13_FEATURE_ID,
      operation: "delete",
      units: 1,
      latencyMs: Math.max(1, Date.now() - startedAt),
    });

    return {
      deleted: true,
      id,
      usageRecordId,
    };
  }
}
