import { z } from "zod";

export const F76_FEATURE_ID = "R15-F76";
export const F76_API_BASE = "/api/v2/soc2-hipaa-immutable-session-vault";
export const F76_ALIAS_BASE = "/api/v2/r15-f76";
export const F76_MIN_RETENTION_YEARS = 7;

export const CreateSessionVaultSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  sessionId: z.string().min(2).max(128),
  complianceRegime: z.enum(["SOC2_TYPE_II", "HIPAA_BAA", "FINRA_17A4", "SOC2_HIPAA_DUAL"]),
  retentionYears: z.number().int().min(7).max(25).default(7),
  sessionTranscriptPayload: z.string().min(4).max(65536),
  siemEndpoint: z.string().url().optional(),
  glacierTierAfterDays: z.number().int().min(30).max(365).default(90),
  simulateVaultDegraded: z.boolean().optional().default(false),
});

export type CreateSessionVaultInput = z.infer<typeof CreateSessionVaultSchema>;

export const UpdateSessionVaultSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["worm_locked", "glacier_tiered", "legal_hold", "audited"]),
  auditNote: z.string().max(512).optional(),
});

export type UpdateSessionVaultInput = z.infer<typeof UpdateSessionVaultSchema>;

export const VerifyWormProofSchema = z.object({
  sessionId: z.string().min(2).max(128),
  complianceRegime: z.enum(["SOC2_TYPE_II", "HIPAA_BAA", "FINRA_17A4", "SOC2_HIPAA_DUAL"]),
  wormProofHmac: z.string().min(16).max(128),
});

export type VerifyWormProofInput = z.infer<typeof VerifyWormProofSchema>;

export interface SessionVaultRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  sessionId: string;
  complianceRegime: "SOC2_TYPE_II" | "HIPAA_BAA" | "FINRA_17A4" | "SOC2_HIPAA_DUAL";
  retentionYears: number;
  storageTier: "s3_standard_worm" | "s3_glacier_deep_archive";
  encryptedWormB64: string;
  siemDispatched: boolean;
  wormProofHmac: string;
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
