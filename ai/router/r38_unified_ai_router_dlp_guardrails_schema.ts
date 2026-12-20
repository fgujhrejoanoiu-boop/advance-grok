import { z } from "zod";
import type { Ses2ErrorEnvelope } from "../../server/prod/batch2-runtime.ts";

export const F10_FEATURE_ID = "R15-F10";
export const F10_EVENT_TYPE = "com.kestrel.r15.r38_unified_ai_router_dlp_guardrails.v1";
export const F10_API_BASE = "/api/v2/advance_grok/r38-unified-ai-router-dlp-guardrails";
export const F10_ALIAS_BASE = "/api/v2/r15-f10";

export const AiRouterSchemaVersionSchema = z.enum([
  "internal.core.v1",
  "contracts.ai.router.openai.v1",
]);

export const ByokProviderSchema = z.enum(["openai", "anthropic", "google", "local_mcp"]);

export const AiRoutePrioritySchema = z.enum(["cost", "latency", "quality", "balanced"]);
export const AiRouteStatusSchema = z.enum([
  "routed",
  "completed",
  "blocked_dlp",
  "degraded_fallback",
]);
export const ModelTierSchema = z.enum([
  "fast-mini",
  "balanced-pro",
  "deep-reasoning",
  "local-fallback",
]);

export const CreateAiRouteSchema = z.object({
  schemaVersion: AiRouterSchemaVersionSchema.default("contracts.ai.router.openai.v1"),
  idempotencyKey: z.string().min(4).max(128),
  prompt: z.string().min(1).max(8000),
  priority: AiRoutePrioritySchema.default("balanced"),
  maxLatencyMs: z.number().int().min(50).max(30000).default(2000),
  maxCostUsd: z.number().positive().max(100).optional(),
  byokProvider: ByokProviderSchema.optional(),
  dlpRedact: z.boolean().default(true),
  simulatePoolDegraded: z.boolean().optional(),
});

export const OpenAiChatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string().min(1).max(32_000),
});

export const OpenAiChatCompletionsSchema = z.object({
  model: z.string().min(1).default("auto"),
  messages: z.array(OpenAiChatMessageSchema).min(1).max(100),
  priority: z.enum(["cost", "latency", "balanced", "quality"]).default("balanced"),
  max_latency_ms: z.number().int().min(50).max(30_000).default(2000),
  max_cost_usd: z.number().positive().max(100).optional(),
  byok_provider: ByokProviderSchema.optional(),
  dlp_redact: z.boolean().default(true),
  idempotency_key: z.string().min(4).max(128).optional(),
  simulate_pool_degraded: z.boolean().optional(),
});

export const UpdateAiRouteSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: AiRouteStatusSchema,
  notes: z.string().max(500).optional(),
});

export type AiRouterSchemaVersion = z.infer<typeof AiRouterSchemaVersionSchema>;
export type ByokProvider = z.infer<typeof ByokProviderSchema>;
export type AiRoutePriority = z.infer<typeof AiRoutePrioritySchema>;
export type AiRouteStatus = z.infer<typeof AiRouteStatusSchema>;
export type ModelTier = z.infer<typeof ModelTierSchema>;
export type CreateAiRouteInput = z.infer<typeof CreateAiRouteSchema>;
export type OpenAiChatMessage = z.infer<typeof OpenAiChatMessageSchema>;
export type OpenAiChatCompletionsInput = z.infer<typeof OpenAiChatCompletionsSchema>;
export type UpdateAiRouteInput = z.infer<typeof UpdateAiRouteSchema>;

export type DlpFindingCategory =
  | "email"
  | "api_key"
  | "credit_card"
  | "ssn"
  | "jwt"
  | "private_key";

export interface DlpRedactionSummary {
  redactedPrompt: string;
  totalRedactions: number;
  countsByCategory: Record<DlpFindingCategory, number>;
  hadSensitiveData: boolean;
}

export interface ParetoModelSpec {
  tier: ModelTier;
  estimatedCostPer1kUsd: number;
  estimatedLatencyMs: number;
  qualityScore: number;
}

export interface StoredAiRoutePayload {
  schemaVersion: AiRouterSchemaVersion;
  redactedPrompt: string;
  priority: AiRoutePriority;
  maxLatencyMs: number;
  maxCostUsd?: number;
  byokProvider?: ByokProvider;
  dlpRedact: boolean;
  simulatePoolDegraded: boolean;
}

export interface StoredAiRouteResult {
  selectedModel: ModelTier;
  estimatedCostPer1kUsd: number;
  estimatedLatencyMs: number;
  qualityScore: number;
  dlpRedactions: number;
  dlpCategories: Record<DlpFindingCategory, number>;
  dlpBlocked: boolean;
  degradedFallbackUsed: boolean;
  circuitState: "closed" | "open" | "half-open";
  routerOverheadMs?: number;
  providerError?: Ses2ErrorEnvelope;
  notes?: string;
}

export interface AiRoutingTraceRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  selectedModel: ModelTier;
  dlpRedactions: number;
  status: AiRouteStatus;
  version: number;
  payload: StoredAiRoutePayload;
  result: StoredAiRouteResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface OpenAiChatCompletionChoice {
  index: number;
  message: {
    role: "assistant";
    content: string;
  };
  finish_reason: "stop";
}

export interface OpenAiChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: ModelTier;
  choices: OpenAiChatCompletionChoice[];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  x_r38: {
    traceId: string;
    dlpRedactions: number;
    routerOverheadMs: number;
    degradedFallbackUsed: boolean;
    auditChecksum: string;
    providerError?: Ses2ErrorEnvelope;
  };
}

export interface AuditChainVerificationResult {
  featureId: string;
  tenantId: string;
  valid: boolean;
  checkedCount: number;
  headChecksum: string;
  brokenIds: string[];
  verifiedAt: string;
}
