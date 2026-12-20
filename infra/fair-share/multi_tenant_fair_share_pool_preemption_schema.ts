import { z } from "zod";

export const F73_FEATURE_ID = "R15-F73";
export const F73_API_BASE = "/api/v2/multi-tenant-fair-share-pool-preemption";
export const F73_ALIAS_BASE = "/api/v2/r15-f73";

export const WorkloadClassSchema = z.enum(["interactive", "batch"]);
export const FairShareStatusSchema = z.enum([
  "scheduled",
  "queued",
  "preempted",
  "running",
  "completed",
  "cancelled",
]);

export const CreateFairShareScheduleSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  workloadClass: WorkloadClassSchema,
  requestedSlots: z.number().int().min(1).max(1000),
  poolQuotaSlots: z.number().int().min(1).max(10000),
  activeClusterUtilizationPct: z.number().min(0).max(100),
  tenantWeight: z.number().min(1).max(100).default(1),
  preemptibleBatchRunId: z.string().min(3).max(128).optional(),
});

export const UpdateFairShareScheduleSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: FairShareStatusSchema,
  notes: z.string().max(1000).optional(),
});

export const VerifySchedulerReceiptSchema = z.object({
  workloadClass: WorkloadClassSchema,
  poolQuotaSlots: z.number().int().min(1).max(10000),
  schedulerReceiptHmac: z.string().min(32).max(128),
});

export type WorkloadClass = z.infer<typeof WorkloadClassSchema>;
export type FairShareStatus = z.infer<typeof FairShareStatusSchema>;
export type CreateFairShareScheduleInput = z.infer<typeof CreateFairShareScheduleSchema>;
export type UpdateFairShareScheduleInput = z.infer<typeof UpdateFairShareScheduleSchema>;
export type VerifySchedulerReceiptInput = z.infer<typeof VerifySchedulerReceiptSchema>;

export interface FairSharePoolRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  workloadClass: WorkloadClass;
  poolQuotaSlots: number;
  bootLatencyMs: number;
  preemptedCheckpointId: string | null;
  schedulerReceiptHmac: string;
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
