import { z } from "zod";

export const F03_FEATURE_ID = "R15-F03" as const;
export const F03_EVENT_TYPE = "com.kestrel.r15.zero_knowledge_bot_login_2fa_vault.v1" as const;
export const F03_API_BASE = "/api/v2/advance_grok/zero-knowledge-bot-login-2fa-vault" as const;
export const F03_ALIAS_BASE = "/api/v2/r15-f03" as const;

export const VaultEntryStatusSchema = z.enum(["active", "rotated", "revoked"]);
export type VaultEntryStatus = z.infer<typeof VaultEntryStatusSchema>;

export const CreateVaultEntrySchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  siteDomain: z.string().min(3).max(255),
  username: z.string().min(1).max(255),
  secretPayload: z.string().min(1).max(4096),
  totpSeed: z.string().min(8).max(128).optional(),
  lamportClock: z.number().int().positive().default(1),
});
export type CreateVaultEntryInput = z.infer<typeof CreateVaultEntrySchema>;

export const UpdateVaultEntrySchema = z.object({
  expectedVersion: z.number().int().positive(),
  lamportClock: z.number().int().positive(),
  secretPayload: z.string().min(1).max(4096).optional(),
  status: VaultEntryStatusSchema.optional(),
});
export type UpdateVaultEntryInput = z.infer<typeof UpdateVaultEntrySchema>;

export const GenerateTotpSchema = z.object({
  entryId: z.string().min(1),
  timestampMs: z.number().int().positive().optional(),
});
export type GenerateTotpInput = z.infer<typeof GenerateTotpSchema>;

export interface VaultMetadataPayload {
  siteDomain: string;
  username: string;
  hasTotp: boolean;
  keyFingerprint: string;
}

export interface VaultEncryptedSecretBundle {
  secretPayload: string;
  totpSeed?: string;
}

export interface VaultEntryRecord {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  lamport_clock: number;
  status: VaultEntryStatus;
  version: number;
  payload_json: string;
  encrypted_blob_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface VaultPublicDto {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  siteDomain: string;
  username: string;
  hasTotp: boolean;
  keyFingerprint: string;
  lamportClock: number;
  status: VaultEntryStatus;
  version: number;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TotpTokenResult {
  entryId: string;
  code: string;
  stepSeconds: number;
  expiresAt: string;
  remainingSeconds: number;
}
