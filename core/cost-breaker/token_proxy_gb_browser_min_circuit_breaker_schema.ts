import { z } from "zod";

export const F61_FEATURE_ID = "R15-F61";
export const F61_API_BASE = "/api/v2/token-proxy-gb-browser-min-circuit-breaker";
export const F61_ALIAS_BASE = "/api/v2/r15-f61";

export const CostBudgetCapsSchema = z.object({
  maxTokens: z.number().int().min(1000).max(50_000_000).default(250_000),
  maxProxyGb: z.number().min(0.01).max(10_000).default(5),
  maxBrowserMin: z.number().min(1).max(100_000).default(60),
  alertThresholdPct: z.number().min(50).max(99).default(80),
});

export const CreateCostCircuitBreakerSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  sessionId: z.string().min(3).max(128),
  tokensUsed: z.number().int().min(0).max(100_000_000),
  proxyGbUsed: z.number().min(0).max(50_000),
  browserMinUsed: z.number().min(0).max(500_000),
  caps: CostBudgetCapsSchema.default({
    maxTokens: 250_000,
    maxProxyGb: 5,
    maxBrowserMin: 60,
    alertThresholdPct: 80,
  }),
  autoCheckpointOnKill: z.boolean().default(true),
  estimatedUnitCostUsd: z.number().min(0).max(100_000).optional(),
});

export const UpdateCostCircuitBreakerSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["monitoring", "alerted", "halted_checkpointed", "override_approved"]),
  operatorNotes: z.string().max(1000).optional(),
});

export const VerifyCostBreakerReceiptSchema = z.object({
  sessionId: z.string().min(3).max(128),
  capTripped: z.boolean(),
  breakerReceiptHmac: z.string().min(32).max(128),
});

export type CreateCostCircuitBreakerInput = z.infer<typeof CreateCostCircuitBreakerSchema>;
export type UpdateCostCircuitBreakerInput = z.infer<typeof UpdateCostCircuitBreakerSchema>;
export type VerifyCostBreakerReceiptInput = z.infer<typeof VerifyCostBreakerReceiptSchema>;

export interface CostCircuitBreakerRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  sessionId: string;
  tokensUsed: number;
  proxyGbUsed: number;
  browserMinUsed: number;
  capTripped: boolean;
  checkpointId: string | null;
  breakerReceiptHmac: string;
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
