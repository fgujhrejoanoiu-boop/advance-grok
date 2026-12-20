import { z } from "zod";

export const F78_FEATURE_ID = "R15-F78";
export const F78_API_BASE = "/api/v2/autonomous-browser-farm-snapshot-optimizer";
export const F78_ALIAS_BASE = "/api/v2/r15-f78";

export const SnapshotOptimizerStatusSchema = z.enum([
  "tuned",
  "scaling_up",
  "scaling_down",
  "steady",
  "draining",
  "degraded",
  "archived",
]);

export const CreateSnapshotOptimizerSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  poolName: z.string().min(2).max(128),
  activeSessions: z.number().int().min(0).max(100_000),
  forecastSessions: z.number().int().min(1).max(100_000),
  currentWarmVms: z.number().int().min(1).max(50_000),
  spikeDetected: z.boolean().default(false),
  wakeLatencyMs: z.number().min(1).max(10_000).default(180),
});

export const UpdateSnapshotOptimizerSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: SnapshotOptimizerStatusSchema,
  notes: z.string().max(1000).optional(),
});

export const VerifyOptimizerReceiptSchema = z.object({
  poolName: z.string().min(2).max(128),
  targetWarmVms: z.number().int().min(1).max(50_000),
  optimizerReceiptHmac: z.string().min(32).max(128),
});

export type SnapshotOptimizerStatus = z.infer<typeof SnapshotOptimizerStatusSchema>;
export type CreateSnapshotOptimizerInput = z.infer<typeof CreateSnapshotOptimizerSchema>;
export type UpdateSnapshotOptimizerInput = z.infer<typeof UpdateSnapshotOptimizerSchema>;
export type VerifyOptimizerReceiptInput = z.infer<typeof VerifyOptimizerReceiptSchema>;

export interface SnapshotOptimizerRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  poolName: string;
  targetWarmVms: number;
  burstBufferVms: number;
  fleetUtilizationPct: number;
  wakeLatencyMs: number;
  optimizerReceiptHmac: string;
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
