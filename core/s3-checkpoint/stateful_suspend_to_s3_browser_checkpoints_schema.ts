import { z } from "zod";

export const F60_FEATURE_ID = "R15-F60";
export const F60_EVENT_TYPE = "com.advancegrok.r15.f60.s3_browser_checkpoint";
export const F60_API_BASE = "/api/v2/advance_grok/stateful-suspend-to-s3-browser-checkpoints";
export const F60_ALIAS_BASE = "/api/v2/r15-f60";
export const F60_WAKE_SLA_MS = 1500;
export const F60_S3_BUCKET = "advance-grok-checkpoints";
export const F60_TABLE_NAME = "advance_grok_s3_browser_checkpoints_f60";

export const CheckpointStatusSchema = z.enum([
  "suspended",
  "resumed",
  "resumed_auth_refresh",
  "degraded",
]);
export type CheckpointStatus = z.infer<typeof CheckpointStatusSchema>;

export const CreateCheckpointRequestSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  vmId: z
    .string()
    .min(2)
    .max(96)
    .regex(/^[a-zA-Z0-9._-]+$/, "vmId must be alphanumeric with . _ -"),
  memorySnapshotB64: z.string().min(4).max(65536),
  sessionTokens: z.record(z.string(), z.string()).default({}),
  cookiesCount: z.number().int().min(0).max(5000).default(0),
  pageUrl: z.string().url().max(1024),
  wakeLatencyMs: z.number().finite().min(0).max(60000).default(420),
  authExpiresAtMs: z.number().finite().optional(),
  authExpired: z.boolean().optional(),
  simulateS3Failure: z.boolean().optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});
export type CreateCheckpointRequest = z.infer<typeof CreateCheckpointRequestSchema>;

export const UpdateCheckpointRequestSchema = z.object({
  expectedVersion: z.number().int().min(1),
  action: z.enum(["wake", "suspend", "refresh_auth"]).default("wake"),
  wakeLatencyMs: z.number().finite().min(0).max(60000).optional(),
  authExpiresAtMs: z.number().finite().optional(),
  authExpired: z.boolean().optional(),
});
export type UpdateCheckpointRequest = z.infer<typeof UpdateCheckpointRequestSchema>;

export const VerifyReceiptRequestSchema = z.object({
  checkpointId: z.string().min(4).max(128),
  receiptHmac: z.string().min(16).max(256),
});
export type VerifyReceiptRequest = z.infer<typeof VerifyReceiptRequestSchema>;

export interface CheckpointRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  vm_id: string;
  s3_object_key: string;
  snapshot_ciphertext_b64: string;
  wake_latency_ms: number;
  auth_refresh_hook_triggered: number;
  checkpoint_receipt_hmac: string;
  status: CheckpointStatus;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface CheckpointResult {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  vmId: string;
  s3ObjectKey: string;
  snapshotCiphertextB64: string;
  encryptionAlgorithm: "aes-256-gcm";
  wakeLatencyMs: number;
  wakeSlaMs: number;
  wakeSlaMet: boolean;
  authRefreshHookTriggered: boolean;
  checkpointReceiptHmac: string;
  status: CheckpointStatus;
  version: number;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuditVerificationResult {
  tenantId: string;
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  reason: string | null;
}

export function buildTenantS3ObjectKey(
  tenantId: string,
  vmId: string,
  checkpointId: string,
): string {
  const safeTenant = tenantId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeVm = vmId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeCheckpoint = checkpointId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `s3://${F60_S3_BUCKET}/${safeTenant}/${safeVm}/${safeCheckpoint}.snap.enc`;
}

export function scrubSensitivePayloadFields(
  input: CreateCheckpointRequest,
): Record<string, unknown> {
  const scrubbed: Record<string, unknown> = {
    idempotencyKey: input.idempotencyKey,
    vmId: input.vmId,
    pageUrl: input.pageUrl,
    cookiesCount: input.cookiesCount,
    wakeLatencyMs: input.wakeLatencyMs,
    snapshotBytesApprox: Math.floor((input.memorySnapshotB64.length * 3) / 4),
    sessionTokenKeyCount: Object.keys(input.sessionTokens).length,
    redactedFields: ["memorySnapshotB64", "sessionTokens"],
  };
  if (typeof input.authExpiresAtMs === "number") {
    scrubbed.authExpiresAtMs = input.authExpiresAtMs;
  }
  if (typeof input.authExpired === "boolean") {
    scrubbed.authExpired = input.authExpired;
  }
  if (input.metadata) {
    scrubbed.metadata = input.metadata;
  }
  return scrubbed;
}
