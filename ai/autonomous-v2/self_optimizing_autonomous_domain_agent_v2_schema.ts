import { z } from "zod";

export const F35_FEATURE_ID = "R15-F35";
export const F35_CONTRACT = "internal.core.v1";
export const F35_EVENT_TYPE = "com.kestrel.r15.self_optimizing_autonomous_domain_agent_v2.v1";
export const F35_API_BASE = "/api/v2/advance_grok/self-optimizing-autonomous-domain-agent-v2";
export const F35_ALIAS_BASE = "/api/v2/r15-f35";

export const AutonomousDomainSchema = z.enum(["finance", "devops", "support", "research", "sales"]);
export type AutonomousDomain = z.infer<typeof AutonomousDomainSchema>;

export const PlanActionSchema = z.enum(["plan", "tool_call", "observe", "reflect", "finalize"]);
export type PlanAction = z.infer<typeof PlanActionSchema>;

export const AutonomousRunStatusSchema = z.enum([
  "completed",
  "degraded",
  "paused",
  "aborted",
  "archived",
]);
export type AutonomousRunStatus = z.infer<typeof AutonomousRunStatusSchema>;

export const PlanNodeSchema = z.object({
  id: z.string().min(1).max(64),
  action: PlanActionSchema,
  dependsOn: z.array(z.string().min(1).max(64)).max(8).default([]),
  estimatedTokens: z.number().int().min(10).max(50000).default(250),
});
export type PlanNode = z.infer<typeof PlanNodeSchema>;

export const CreateAutonomousRunSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  domain: AutonomousDomainSchema.default("devops"),
  objective: z.string().min(4).max(1000),
  maxSteps: z.number().int().min(1).max(16).default(8),
  tokenBudget: z.number().int().min(100).max(200000).default(8000),
  planNodes: z.array(PlanNodeSchema).min(1).max(16),
  simulateSandboxDegraded: z.boolean().optional(),
});
export type CreateAutonomousRunInput = z.infer<typeof CreateAutonomousRunSchema>;

export const UpdateAutonomousRunSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["completed", "paused", "aborted", "archived"]),
});
export type UpdateAutonomousRunInput = z.infer<typeof UpdateAutonomousRunSchema>;

export interface ExecutedPlanStep {
  stepIndex: number;
  nodeId: string;
  action: PlanAction;
  dependsOn: string[];
  estimatedTokens: number;
  cumulativeTokens: number;
  stepReward: number;
  state: "executed" | "degraded_simulated";
}

export interface PlanGraphExecutionResult {
  executionOrder: string[];
  steps: ExecutedPlanStep[];
  stepCount: number;
  totalEstimatedTokens: number;
  tokenBudget: number;
  budgetUtilization: number;
  rewardScore: number;
  spinupMs: number;
  slaPassed: boolean;
  sandboxMode: "isolated" | "degraded_local";
  optimizationSuggestions: string[];
}

export interface AutonomousAgentRunRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  domain: AutonomousDomain;
  stepCount: number;
  rewardScore: number;
  spinupMs: number;
  status: AutonomousRunStatus;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AutonomousAgentRunDto {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  domain: AutonomousDomain;
  stepCount: number;
  rewardScore: number;
  spinupMs: number;
  status: AutonomousRunStatus;
  version: number;
  degradedFallbackUsed: boolean;
  auditChecksum: string;
  prevChecksum: string;
  payload: CreateAutonomousRunInput;
  result: PlanGraphExecutionResult;
  createdAt: string;
  updatedAt: string;
}
