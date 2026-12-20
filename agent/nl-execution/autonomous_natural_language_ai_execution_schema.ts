import { z } from "zod";

export const F80_FEATURE_ID = "R15-F80";
export const F80_API_BASE = "/api/v2/autonomous-natural-language-ai-execution";
export const F80_ALIAS_BASE = "/api/v2/r15-f80";

export const NlExecutionStatusSchema = z.enum([
  "planned",
  "approval_required",
  "approved",
  "executing",
  "completed",
  "dry_run",
  "rolled_back",
  "cancelled",
]);

export const CreateNlExecutionSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  naturalLanguageGoal: z.string().min(5).max(2000),
  targetOrigin: z.string().min(1).max(512),
  maxSteps: z.number().int().min(1).max(50).default(12),
  requireApprovalForDestructive: z.boolean().default(true),
  dryRun: z.boolean().default(false),
});

export const UpdateNlExecutionSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: NlExecutionStatusSchema,
  notes: z.string().max(1000).optional(),
});

export const VerifyNlExecutionReceiptSchema = z.object({
  goalSummary: z.string().min(1).max(512),
  plannedSteps: z.number().int().min(1),
  executionReceiptHmac: z.string().min(32).max(128),
});

export type NlExecutionStatus = z.infer<typeof NlExecutionStatusSchema>;
export type CreateNlExecutionInput = z.infer<typeof CreateNlExecutionSchema>;
export type UpdateNlExecutionInput = z.infer<typeof UpdateNlExecutionSchema>;
export type VerifyNlExecutionReceiptInput = z.infer<typeof VerifyNlExecutionReceiptSchema>;

export interface NlExecutionStep {
  stepId: string;
  stepIndex: number;
  action: "navigate" | "inspect" | "interact" | "verify" | "destructive_action";
  description: string;
  dependsOn: string[];
  destructive: boolean;
  matchedKeywords: string[];
  guardrailRequired: boolean;
  checkpointId: string;
  rollbackAction: string;
  dryRunSimulated: boolean;
}

export interface NlAiExecutionRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  goalSummary: string;
  plannedSteps: number;
  guardrailStatus: string;
  executionReceiptHmac: string;
  status: string;
  version: number;
  payload: Record<string, unknown>;
  result: Record<string, unknown>;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
