import { z } from "zod";
import type { Ses2ErrorEnvelope } from "../../server/prod/batch4-runtime.ts";

export const F19_FEATURE_ID = "R15-F19";
export const F19_EVENT_TYPE = "com.kestrel.r15.zero_friction_importer_interactive_templates.v1";
export const F19_API_BASE = "/api/v2/advance_grok/zero-friction-importer-interactive-templates";
export const F19_ALIAS_BASE = "/api/v2/r15-f19";

export const ONBOARDING_STAGES = [
  "discover",
  "import",
  "configure",
  "verify",
  "live",
] as const;

export type OnboardingStage = (typeof ONBOARDING_STAGES)[number];

export const TEMPLATE_IDS = [
  "saas-browser-bot",
  "invoice-ocr-pipeline",
  "support-triage-agent",
  "compliance-audit-flow",
  "custom-import",
] as const;

export type TemplateId = (typeof TEMPLATE_IDS)[number];

export const SOURCE_FORMATS = ["json", "csv", "har", "openapi"] as const;

export type SourceFormat = (typeof SOURCE_FORMATS)[number];

export const LCP_SLA_BUDGET_MS = 1200;

export const CreateOnboardingSessionSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  templateId: z.enum(TEMPLATE_IDS),
  sourceFormat: z.enum(SOURCE_FORMATS).default("json"),
  rawPayload: z.string().min(2).max(65536).optional(),
  lcpMs: z.number().min(0).max(10000).default(420),
  simulateImporterDegraded: z.boolean().optional(),
});

export type CreateOnboardingSessionInput = z.infer<typeof CreateOnboardingSessionSchema>;

export const AdvanceOnboardingStageSchema = z.object({
  expectedVersion: z.number().int().positive(),
  targetStage: z.enum(ONBOARDING_STAGES),
  completedChecklistItems: z.array(z.string().min(1)).max(20).optional(),
});

export type AdvanceOnboardingStageInput = z.infer<typeof AdvanceOnboardingStageSchema>;

export const DryRunImportSchema = z.object({
  sourceFormat: z.enum(SOURCE_FORMATS),
  rawPayload: z.string().min(2).max(65536),
});

export type DryRunImportInput = z.infer<typeof DryRunImportSchema>;

export interface ImportedWorkflowStep {
  id: string;
  order: number;
  name: string;
  action: string;
  target: string;
  metadata: Record<string, string | number | boolean>;
}

export interface ParsedImportResult {
  sourceFormat: SourceFormat;
  stepCount: number;
  steps: ImportedWorkflowStep[];
  importDigest: string;
  warnings: string[];
}

export interface InteractiveTemplateDefinition {
  templateId: TemplateId;
  name: string;
  category: string;
  description: string;
  estimatedSetupSeconds: number;
  schema: Record<string, unknown>;
  defaultSteps: ImportedWorkflowStep[];
  checklistItems: string[];
}

export interface StageTransitionEntry {
  stage: OnboardingStage;
  completionPct: number;
  transitionedAt: string;
  actorId: string;
}

export interface OnboardingProgressResult {
  templateId: TemplateId;
  templateName: string;
  sourceFormat: SourceFormat;
  importedSteps: ImportedWorkflowStep[];
  importDigest: string;
  completedChecklistItems: string[];
  lcpMs: number;
  lcpBudgetMs: number;
  lcpWithinSla: boolean;
  lifecycleState: "in_progress" | "completed";
  stageHistory: StageTransitionEntry[];
  degradedFallbackUsed: boolean;
  fallbackEnvelope?: Ses2ErrorEnvelope;
  featureFlags: Record<string, boolean>;
}

export interface OnboardingProgressRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  template_id: string;
  current_stage: string;
  completion_pct: number;
  status: string;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface OnboardingProgressRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  templateId: TemplateId;
  currentStage: OnboardingStage;
  completionPct: number;
  status: string;
  version: number;
  payload: CreateOnboardingSessionInput;
  result: OnboardingProgressResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
