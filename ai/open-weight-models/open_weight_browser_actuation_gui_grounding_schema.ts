import { z } from "zod";

export const F79_FEATURE_ID = "R15-F79";
export const F79_API_BASE = "/api/v2/open-weight-browser-actuation-gui-grounding";
export const F79_ALIAS_BASE = "/api/v2/r15-f79";

export const LicenseSpdxSchema = z.enum(["Apache-2.0", "MIT", "BSD-3-Clause", "Qwen-Research"]);
export const QuantizationSchema = z.enum(["fp16", "bf16", "int8", "awq-4bit", "gguf-q4"]);

export const CreateOpenWeightModelSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  modelId: z.string().min(2).max(255),
  licenseSpdx: LicenseSpdxSchema,
  quantization: QuantizationSchema,
  groundingAccuracyPct: z.number().min(0).max(100),
  p95LatencyMs: z.number().min(1),
  vramGb: z.number().min(1),
  sovereignOfflineReady: z.boolean().default(true),
});

export const UpdateOpenWeightModelSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["approved", "rejected", "evaluating", "deprecated", "archived"]),
  notes: z.string().max(1000).optional(),
});

export const VerifyModelReceiptSchema = z.object({
  modelId: z.string().min(2).max(255),
  quantization: QuantizationSchema,
  benchmarkReceiptHmac: z.string().min(32).max(128),
});

export type LicenseSpdx = z.infer<typeof LicenseSpdxSchema>;
export type QuantizationTier = z.infer<typeof QuantizationSchema>;
export type CreateOpenWeightModelInput = z.infer<typeof CreateOpenWeightModelSchema>;
export type UpdateOpenWeightModelInput = z.infer<typeof UpdateOpenWeightModelSchema>;
export type VerifyModelReceiptInput = z.infer<typeof VerifyModelReceiptSchema>;

export interface OpenWeightModelRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  modelId: string;
  quantization: QuantizationTier;
  groundingAccuracyPct: number;
  p95LatencyMs: number;
  benchmarkReceiptHmac: string;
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
