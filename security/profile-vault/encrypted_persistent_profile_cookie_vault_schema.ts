import { z } from "zod";
import type { CloudEventEnvelope } from "../../server/prod/batch11-runtime.ts";

export const F52_FEATURE_ID = "R15-F52";
export const F52_API_BASE = "/api/v2/advance_grok/encrypted-persistent-profile-cookie-vault";
export const F52_ALIAS_BASE = "/api/v2/r15-f52";
export const F52_EVENT_TYPE = "com.advancegrok.r15.f52.encrypted_profile_vault";
export const F52_TABLE_NAME = "advance_grok_encrypted_profile_vaults_f52";
export const F52_HYDRATE_SLA_MS = 300;
export const F52_DEFAULT_COOKIE_STALE_SECONDS = 24 * 60 * 60;
export const F52_DEFAULT_KMS_KEY_ID = "kms-f52-default-v1";

export const ProfileVaultStatusSchema = z.enum([
  "active",
  "reauth_required",
  "degraded",
  "revoked",
]);

export type ProfileVaultStatus = z.infer<typeof ProfileVaultStatusSchema>;

export const CookieEntrySchema = z.object({
  name: z.string().min(1).max(128),
  value: z.string().min(1).max(4096),
  domain: z.string().min(1).max(255),
  path: z.string().min(1).max(512).default("/"),
  expiresAt: z.string().datetime().optional(),
  lastRefreshedAt: z.string().datetime().optional(),
  httpOnly: z.boolean().default(true),
  secure: z.boolean().default(true),
  sameSite: z.enum(["Strict", "Lax", "None"]).default("Lax"),
});

export type CookieEntry = z.infer<typeof CookieEntrySchema>;

export const EncryptedProfileVaultCreateSchema = z.object({
  idempotencyKey: z.string().min(3).max(128),
  profileKey: z.string().min(2).max(128),
  kmsKeyId: z.string().min(3).max(128).default(F52_DEFAULT_KMS_KEY_ID),
  originDomain: z.string().min(1).max(255),
  cookies: z.array(CookieEntrySchema).min(1).max(200),
  localStorage: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
  staleAfterSeconds: z.number().int().positive().max(365 * 24 * 60 * 60).default(F52_DEFAULT_COOKIE_STALE_SECONDS),
  simulatedHydrateLatencyMs: z.number().min(0).max(10_000).optional(),
  nowIso: z.string().datetime().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type EncryptedProfileVaultCreateInput = z.infer<typeof EncryptedProfileVaultCreateSchema>;

export const EncryptedProfileVaultUpdateSchema = z.object({
  expectedVersion: z.number().int().min(1),
  kmsKeyId: z.string().min(3).max(128).optional(),
  cookies: z.array(CookieEntrySchema).min(1).max(200).optional(),
  localStorage: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
  staleAfterSeconds: z.number().int().positive().max(365 * 24 * 60 * 60).optional(),
  simulatedHydrateLatencyMs: z.number().min(0).max(10_000).optional(),
  nowIso: z.string().datetime().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type EncryptedProfileVaultUpdateInput = z.infer<typeof EncryptedProfileVaultUpdateSchema>;

export const EncryptedProfileVaultHydrateSchema = z.object({
  nowIso: z.string().datetime().optional(),
  simulatedHydrateLatencyMs: z.number().min(0).max(10_000).optional(),
});

export type EncryptedProfileVaultHydrateInput = z.infer<typeof EncryptedProfileVaultHydrateSchema>;

export const EncryptedProfileVaultReceiptVerifySchema = z.object({
  recordId: z.string().min(1).max(128),
  receiptHmac: z.string().min(32).max(128),
});

export type EncryptedProfileVaultReceiptVerifyInput = z.infer<
  typeof EncryptedProfileVaultReceiptVerifySchema
>;

export interface EncryptedCookieEnvelope {
  version: "aes-256-gcm.v1";
  kmsKeyId: string;
  ivB64: string;
  tagB64: string;
  ciphertextB64: string;
  keyFingerprint: string;
  aadHash: string;
}

export interface DecryptedVaultSecretPayload {
  profileKey: string;
  originDomain: string;
  cookies: CookieEntry[];
  localStorage: Record<string, string>;
}

export interface ScrubbedCookieMetadata {
  name: string;
  domain: string;
  path: string;
  expiresAt: string | null;
  lastRefreshedAt: string | null;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
  stale: boolean;
}

export interface ScrubbedProfileVaultPayload {
  idempotencyKey: string;
  profileKey: string;
  kmsKeyId: string;
  originDomain: string;
  cookieCount: number;
  cookies: ScrubbedCookieMetadata[];
  localStorageKeys: string[];
  staleAfterSeconds: number;
  metadata: Record<string, unknown>;
}

export interface ProfileVaultResultData {
  profileKey: string;
  kmsKeyId: string;
  cipherAlgorithm: "aes-256-gcm";
  keyFingerprint: string;
  cookieCount: number;
  localStorageKeyCount: number;
  hydrateLatencyMs: number;
  hydrateSlaMs: number;
  hydrateSlaMet: boolean;
  reauthHookTriggered: boolean;
  staleCookieNames: string[];
  profileReceiptHmac: string;
  degradedFallbackUsed: boolean;
  cloudEvent: CloudEventEnvelope<{
    recordId: string;
    profileKey: string;
    kmsKeyId: string;
    status: ProfileVaultStatus;
    reauthHookTriggered: boolean;
    hydrateSlaMet: boolean;
    hydrateLatencyMs: number;
    cookieCount: number;
  }>;
}

export interface ProfileVaultRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  profile_key: string;
  kms_key_id: string;
  vault_ciphertext_b64: string;
  hydrate_latency_ms: number;
  reauth_hook_triggered: number;
  profile_receipt_hmac: string;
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

export interface ProfileVaultRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  profileKey: string;
  kmsKeyId: string;
  hydrateLatencyMs: number;
  hydrateSlaMet: boolean;
  reauthHookTriggered: boolean;
  profileReceiptHmac: string;
  status: ProfileVaultStatus;
  version: number;
  payload: ScrubbedProfileVaultPayload;
  result: ProfileVaultResultData;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HydratedProfileVaultResponse {
  id: string;
  tenantId: string;
  profileKey: string;
  kmsKeyId: string;
  originDomain: string;
  cookies: CookieEntry[];
  localStorage: Record<string, string>;
  hydrateLatencyMs: number;
  hydrateSlaMs: number;
  hydrateSlaMet: boolean;
  reauthHookTriggered: boolean;
  staleCookieNames: string[];
  status: ProfileVaultStatus;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  reason: string | null;
}

export interface ReceiptVerificationResult {
  valid: boolean;
  recordId: string;
  status: ProfileVaultStatus | null;
  reason: string | null;
}
