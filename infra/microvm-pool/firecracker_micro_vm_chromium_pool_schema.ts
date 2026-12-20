import { z } from "zod";

export const F44_FEATURE_ID = "R15-F44";
export const F44_CONTRACT = "internal.core.v1";
export const F44_EVENT_TYPE = "com.kestrel.r15.firecracker_micro_vm_chromium_pool.v1";
export const F44_API_BASE = "/api/v2/advance_grok/firecracker-micro-vm-chromium-pool";
export const F44_ALIAS_BASE = "/api/v2/r15-f44";
export const F44_WAKE_SLA_MS = 450;

export const IsolationProfileSchema = z.enum([
  "finserv_strict",
  "gov_airgap",
  "standard_jailer",
]);

export const MicroVmLeaseStatusSchema = z.enum([
  "leased",
  "hibernated",
  "terminated",
  "archived",
]);

export const CreateMicroVmLeaseSchema = z.object({
  schemaVersion: z.literal(F44_CONTRACT).default(F44_CONTRACT),
  idempotencyKey: z.string().min(4).max(128),
  snapshotId: z.string().min(3).max(128),
  isolationProfile: IsolationProfileSchema.default("finserv_strict"),
  vcpuCount: z.number().int().min(1).max(8).default(2),
  memoryMib: z.number().int().min(256).max(8192).default(1024),
  cowMemoryPool: z.boolean().default(true),
  measuredWakeMs: z.number().min(10).max(5000).default(210),
  simulatePoolExhausted: z.boolean().optional(),
});

export const UpdateMicroVmLeaseSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: MicroVmLeaseStatusSchema,
});

export const VerifyCdpEndpointSchema = z.object({
  snapshotId: z.string().min(3).max(128),
  cdpWsUrl: z.string().min(10).max(256),
  cdpEndpointHmac: z.string().regex(/^[0-9a-f]{64}$/i),
});

export type IsolationProfile = z.infer<typeof IsolationProfileSchema>;
export type MicroVmLeaseStatus = z.infer<typeof MicroVmLeaseStatusSchema>;
export type CreateMicroVmLeaseInput = z.infer<typeof CreateMicroVmLeaseSchema>;
export type UpdateMicroVmLeaseInput = z.infer<typeof UpdateMicroVmLeaseSchema>;
export type VerifyCdpEndpointInput = z.infer<typeof VerifyCdpEndpointSchema>;

export interface MicroVmLeaseRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  snapshotId: string;
  isolationProfile: IsolationProfile;
  wakeLatencyMs: number;
  cdpEndpointHmac: string;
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
