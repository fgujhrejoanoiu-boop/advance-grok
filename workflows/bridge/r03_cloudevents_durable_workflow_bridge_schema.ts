import { z } from "zod";
import type { CloudEventEnvelope } from "../../server/prod/batch3-runtime.ts";

export const F13_FEATURE_ID = "R15-F13" as const;
export const F13_EVENT_TYPE = "com.kestrel.r15.r03_cloudevents_durable_workflow_bridge.v1" as const;
export const F13_API_BASE = "/api/v2/advance_grok/r03-cloudevents-durable-workflow-bridge" as const;
export const F13_ALIAS_BASE = "/api/v2/r15-f13" as const;

export const WorkflowBridgeStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "compensated",
  "failed",
  "degraded_fallback",
]);

export type WorkflowBridgeStatus = z.infer<typeof WorkflowBridgeStatusSchema>;

export const CreateWorkflowBridgeSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  workflowId: z.string().min(2).max(128),
  eventType: z.string().min(3).max(128),
  steps: z.array(z.string().min(1).max(64)).min(1).max(20),
  payload: z.record(z.string(), z.unknown()).default({}),
  simulatePoolDegraded: z.boolean().optional(),
});

export type CreateWorkflowBridgeInput = z.infer<typeof CreateWorkflowBridgeSchema>;

export const UpdateWorkflowBridgeSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: WorkflowBridgeStatusSchema,
  stepState: z.string().max(64).optional(),
});

export type UpdateWorkflowBridgeInput = z.infer<typeof UpdateWorkflowBridgeSchema>;

export type WorkflowStepStatus = "pending" | "running" | "completed" | "compensated" | "failed" | "degraded_fallback";

export interface WorkflowStepRecord {
  stepId: string;
  bridgeId: string;
  tenantId: string;
  stepName: string;
  stepStatus: WorkflowStepStatus;
  createdAt: string;
}

export interface WorkflowBridgeRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  workflowId: string;
  eventType: string;
  stepState: string;
  status: WorkflowBridgeStatus;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowBridgeCloudEventData {
  bridgeId: string;
  workflowId: string;
  eventType: string;
  stepState: string;
  status: WorkflowBridgeStatus;
  steps: string[];
  payload: Record<string, unknown>;
  degradedFallbackUsed: boolean;
}

export interface SignedWorkflowBridgeResult {
  cloudEvent: CloudEventEnvelope<WorkflowBridgeCloudEventData>;
  signatureAlg: "hmac-sha256";
  signature: string;
  degradedFallbackUsed: boolean;
  circuitState: "closed" | "open" | "half-open";
}

export interface WorkflowBridgeWithSteps {
  record: WorkflowBridgeRecord;
  steps: WorkflowStepRecord[];
  result: SignedWorkflowBridgeResult;
}
