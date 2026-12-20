import { z } from "zod";

export const F18_FEATURE_ID = "R15-F18";
export const F18_CONTRACT = "contracts.auth.rebac.grpc.v1";
export const F18_EVENT_TYPE = "com.kestrel.r15.r08_zero_knowledge_e2ee_sensitive_vault_mode.v1";
export const F18_API_BASE = "/api/v2/advance_grok/r08-zero-knowledge-e2ee-sensitive-vault-mode";
export const F18_ALIAS_BASE = "/api/v2/r15-f18";

export const VaultClassificationSchema = z.enum([
  "pii",
  "credential",
  "payment",
  "medical",
  "legal",
]);
export type VaultClassification = z.infer<typeof VaultClassificationSchema>;

export const VaultRelationSchema = z.enum(["owner", "decryptor", "auditor"]);
export type VaultRelation = z.infer<typeof VaultRelationSchema>;

export const VaultStatusSchema = z.enum(["sealed", "rotated", "revoked"]);
export type VaultStatus = z.infer<typeof VaultStatusSchema>;

export const CreateE2eeVaultEntrySchema = z.object({
  schemaVersion: z
    .enum(["internal.core.v1", "contracts.auth.rebac.grpc.v1"])
    .default("contracts.auth.rebac.grpc.v1"),
  idempotencyKey: z.string().min(4).max(128),
  vaultKeyId: z.string().min(3).max(64),
  plaintextSecret: z.string().min(1).max(4096),
  classification: VaultClassificationSchema.default("credential"),
  subjectId: z.string().min(1).max(128),
  simulateRebacDegraded: z.boolean().optional(),
});
export type CreateE2eeVaultEntryInput = z.infer<typeof CreateE2eeVaultEntrySchema>;

export const DecryptVaultEntrySchema = z.object({
  subjectId: z.string().min(1).max(128),
  minZedToken: z.number().int().min(0).optional(),
});
export type DecryptVaultEntryInput = z.infer<typeof DecryptVaultEntrySchema>;

export const UpsertVaultTupleSchema = z.object({
  objectType: z.string().min(1).max(64).default("vault_entry"),
  objectId: z.string().min(1).max(128),
  relation: VaultRelationSchema,
  subjectType: z.string().min(1).max(64).default("user"),
  subjectId: z.string().min(1).max(128),
});
export type UpsertVaultTupleInput = z.infer<typeof UpsertVaultTupleSchema>;

export const CheckVaultPermissionSchema = z.object({
  objectId: z.string().min(1).max(128),
  relation: VaultRelationSchema,
  subjectId: z.string().min(1).max(128),
  minZedToken: z.number().int().min(0).optional(),
});
export type CheckVaultPermissionInput = z.infer<typeof CheckVaultPermissionSchema>;

export const RotateVaultKeySchema = z.object({
  expectedVersion: z.number().int().positive(),
  newVaultKeyId: z.string().min(3).max(64),
  status: VaultStatusSchema.default("rotated"),
});
export type RotateVaultKeyInput = z.infer<typeof RotateVaultKeySchema>;

export interface E2eeVaultEntryRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  vault_key_id: string;
  ciphertext_b64: string;
  iv_b64: string;
  auth_tag_b64: string;
  aad_hash: string;
  rebac_zed_token: number;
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

export interface E2eeVaultPayloadMeta {
  schemaVersion: "internal.core.v1" | "contracts.auth.rebac.grpc.v1";
  vaultKeyId: string;
  classification: VaultClassification;
  subjectId: string;
  plaintextByteLength: number;
  initialAuditStatus: string;
}

export interface E2eeVaultResultMeta {
  algorithm: "aes-256-gcm";
  kdf: "scrypt";
  vaultKeyId: string;
  classification: VaultClassification;
  ciphertext_b64: string;
  iv_b64: string;
  auth_tag_b64: string;
  aad_hash: string;
  status: VaultStatus;
}

export interface E2eeVaultEntryPublicView {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  schemaVersion: "internal.core.v1" | "contracts.auth.rebac.grpc.v1";
  vaultKeyId: string;
  classification: VaultClassification;
  subjectId: string;
  ciphertextB64: string;
  ivB64: string;
  authTagB64: string;
  aadHash: string;
  rebacZedToken: number;
  status: VaultStatus;
  version: number;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface VaultTupleRow {
  id: string;
  tenant_id: string;
  object_type: string;
  object_id: string;
  relation: VaultRelation;
  subject_type: string;
  subject_id: string;
  zed_token: number;
  created_at: string;
}

export interface RebacDecisionResult {
  allowed: boolean;
  objectId: string;
  relation: VaultRelation;
  subjectId: string;
  grantedVia: VaultRelation | null;
  zedToken: number;
  cacheHit: boolean;
  decisionLatencyMs: number;
}

export interface VaultAuditVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  latestChecksum: string;
}
