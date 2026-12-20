import { z } from "zod";

export const F77_FEATURE_ID = "R15-F77";
export const F77_API_BASE = "/api/v2/recorded-har-offline-agent-eval-harness";
export const F77_ALIAS_BASE = "/api/v2/r15-f77";
export const F77_MAX_SUITE_DURATION_SECONDS = 300;

export const CreateHarEvalSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  suiteName: z.string().min(2).max(128),
  taskCount: z.number().int().min(1).max(500),
  passedTasks: z.number().int().min(0),
  durationSeconds: z.number().min(0.1).max(3600),
  frozenClockIso: z.string().min(10).max(64),
  harHeadersToScrub: z
    .array(z.string().min(1))
    .default(["authorization", "cookie", "set-cookie"]),
  promptModelTag: z.string().min(2).max(128).default("r38-vlm-default"),
  simulateProxyDegraded: z.boolean().optional().default(false),
});

export type CreateHarEvalInput = z.infer<typeof CreateHarEvalSchema>;

export const UpdateHarEvalSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["passed", "failed", "baseline_pinned", "archived"]),
  notes: z.string().max(512).optional(),
});

export type UpdateHarEvalInput = z.infer<typeof UpdateHarEvalSchema>;

export const VerifyHarEvalReceiptSchema = z.object({
  suiteName: z.string().min(2).max(128),
  frozenClockIso: z.string().min(10).max(64),
  evalReceiptHmac: z.string().min(16).max(128),
});

export type VerifyHarEvalReceiptInput = z.infer<typeof VerifyHarEvalReceiptSchema>;

export interface HarEvalHarnessRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  suiteName: string;
  taskCount: number;
  passRatePct: number;
  durationSeconds: number;
  frozenClockIso: string;
  evalReceiptHmac: string;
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
