import { z } from "zod";

export const F57_FEATURE_ID = "R15-F57";
export const F57_EVENT_TYPE = "com.advancegrok.r15.f57.speculative_cdp_loop";
export const F57_API_BASE = "/api/v2/advance_grok/speculative-prefetch-sub-300ms-cdp-loop";
export const F57_ALIAS_BASE = "/api/v2/r15-f57";
export const F57_TABLE_NAME = "advance_grok_speculative_cdp_loops_f57";
export const F57_SLA_MEDIAN_MS = 300;
export const F57_MAX_BATCH_SIZE = 32;

export const SpeculativeCdpActionKindSchema = z.enum([
  "click",
  "type",
  "hover",
  "scroll",
  "wait_selector",
  "prefetch_route",
  "snapshot",
]);

export type SpeculativeCdpActionKind = z.infer<typeof SpeculativeCdpActionKindSchema>;

export const SpeculativeCdpLoopStatusSchema = z.enum([
  "completed",
  "rolled_back",
  "degraded",
  "failed",
]);

export type SpeculativeCdpLoopStatus = z.infer<typeof SpeculativeCdpLoopStatusSchema>;

export const SpeculativeCdpStepSchema = z.object({
  stepId: z.string().min(1).max(128),
  kind: SpeculativeCdpActionKindSchema,
  target: z.string().min(1).max(512),
  value: z.string().max(4096).optional(),
  expectedDomHash: z.string().min(1).max(128).optional(),
  observedDomHash: z.string().min(1).max(128).optional(),
  estimatedLatencyMs: z.number().finite().min(0).max(10_000).optional(),
  reversible: z.boolean().optional(),
});

export type SpeculativeCdpStep = z.infer<typeof SpeculativeCdpStepSchema>;

export const CreateSpeculativeCdpLoopSchema = z.object({
  sessionId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(256).optional(),
  expectedDomHash: z.string().min(1).max(128),
  observedDomHash: z.string().min(1).max(128).optional(),
  prefetchUrls: z.array(z.string().min(1).max(2048)).max(16).optional(),
  steps: z.array(SpeculativeCdpStepSchema).min(1).max(F57_MAX_BATCH_SIZE),
  abortOnMismatch: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type CreateSpeculativeCdpLoopInput = z.infer<typeof CreateSpeculativeCdpLoopSchema>;

export const UpdateSpeculativeCdpLoopSchema = z.object({
  version: z.number().int().min(1),
  status: SpeculativeCdpLoopStatusSchema.optional(),
  expectedDomHash: z.string().min(1).max(128).optional(),
  observedDomHash: z.string().min(1).max(128).optional(),
  notes: z.string().max(1024).optional(),
});

export type UpdateSpeculativeCdpLoopInput = z.infer<typeof UpdateSpeculativeCdpLoopSchema>;

export const VerifyLoopReceiptSchema = z.object({
  loopId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  payloadHash: z.string().min(1).max(128),
  medianStepMs: z.number().finite().min(0),
  domMismatchRolledBack: z.boolean(),
  receiptHmac: z.string().min(16).max(256),
});

export type VerifyLoopReceiptInput = z.infer<typeof VerifyLoopReceiptSchema>;

export interface SpeculativeCdpStepResult {
  stepId: string;
  kind: SpeculativeCdpActionKind;
  target: string;
  outcome: "executed" | "rolled_back" | "aborted_speculative";
  latencyMs: number;
  expectedDomHash: string;
  observedDomHash: string;
  domMatched: boolean;
}

export interface SpeculativeCdpExecutionResult {
  sessionId: string;
  batchSize: number;
  executedCount: number;
  rolledBackCount: number;
  abortedCount: number;
  prefetchedCount: number;
  expectedDomHash: string;
  observedDomHash: string;
  domMismatchRolledBack: boolean;
  mismatchStepId: string | null;
  medianStepMs: number;
  medianSlaMet: boolean;
  status: SpeculativeCdpLoopStatus;
  degradedFallbackUsed: boolean;
  steps: SpeculativeCdpStepResult[];
  notes?: string;
}

export interface SpeculativeCdpLoopRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  sessionId: string;
  batchSize: number;
  medianStepMs: number;
  medianSlaMet: boolean;
  domMismatchRolledBack: boolean;
  loopReceiptHmac: string;
  status: SpeculativeCdpLoopStatus;
  version: number;
  result: SpeculativeCdpExecutionResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SpeculativeCdpLoopRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  session_id: string;
  batch_size: number;
  median_step_ms: number;
  dom_mismatch_rolled_back: number;
  loop_receipt_hmac: string;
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

export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Number((sorted[mid] ?? 0).toFixed(3));
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return Number(((left + right) / 2).toFixed(3));
}
