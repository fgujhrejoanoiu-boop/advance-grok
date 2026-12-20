import { z } from "zod";

export const F41_FEATURE_ID = "R15-F41";
export const F41_CONTRACT = "internal.core.v1";
export const F41_EVENT_TYPE = "com.kestrel.r15.axtree_first_selective_vlm_fallback.v1";
export const F41_API_BASE = "/api/v2/advance_grok/axtree-first-selective-vlm-fallback";
export const F41_ALIAS_BASE = "/api/v2/r15-f41";

export const AxNodeSchema = z.object({
  nodeId: z.string().min(1).max(64),
  role: z.string().min(1).max(64),
  name: z.string().max(256),
  isCanvas: z.boolean().default(false),
  bbox: z.object({
    x: z.number().min(0),
    y: z.number().min(0),
    w: z.number().min(0),
    h: z.number().min(0),
  }),
});

export const CreateAxTreeGroundingSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  pageUrl: z.string().url(),
  targetIntent: z.string().min(2).max(256),
  axNodes: z.array(AxNodeSchema).min(1).max(500),
  screenshotContextText: z.string().max(4000).optional(),
  simulateVlmDegraded: z.boolean().optional(),
});

export type CreateAxTreeGroundingInput = z.infer<typeof CreateAxTreeGroundingSchema>;

export const UpdateAxTreeGroundingSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["grounded", "escalated_vlm", "rejected", "archived"]),
});

export const VerifyGroundingReceiptSchema = z.object({
  pageUrl: z.string().url(),
  groundingMode: z.enum(["axtree_only", "vlm_fallback"]),
  groundingReceiptHmac: z.string().regex(/^[0-9a-f]{64}$/i),
});

export interface AxTreeGroundingRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  pageUrl: string;
  groundingMode: string;
  vlmInvoked: boolean;
  piiRedactionsCount: number;
  stepLatencyMs: number;
  groundingReceiptHmac: string;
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
