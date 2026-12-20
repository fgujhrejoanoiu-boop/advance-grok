import { z } from "zod";

export const F33_FEATURE_ID = "R15-F33";
export const F33_CONTRACT = "internal.core.v1";
export const F33_EVENT_TYPE = "com.kestrel.r15.full_i18n_rtl_regional_compliance_pack.v1";
export const F33_API_BASE = "/api/v2/advance_grok/full-i18n-rtl-regional-compliance-pack";
export const F33_ALIAS_BASE = "/api/v2/r15-f33";
export const F33_MAX_GZIP_BYTES = 15_360;

export const ComplianceRegimeSchema = z.enum(["GDPR", "DPDP", "CCPA", "LGPD", "GLOBAL"]);
export type ComplianceRegime = z.infer<typeof ComplianceRegimeSchema>;

export const BundleStatusSchema = z.enum(["published", "draft", "archived"]);
export type BundleStatus = z.infer<typeof BundleStatusSchema>;

export const TextDirectionSchema = z.enum(["ltr", "rtl"]);
export type TextDirection = z.infer<typeof TextDirectionSchema>;

export const CreateI18nBundleSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  locale: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/),
  complianceRegime: ComplianceRegimeSchema.default("GDPR"),
  messages: z.record(z.string().min(1).max(128), z.string().min(1).max(2000)),
  simulateI18nDegraded: z.boolean().optional(),
});
export type CreateI18nBundleInput = z.infer<typeof CreateI18nBundleSchema>;

export const FormatIcuMessageSchema = z.object({
  template: z.string().min(1).max(2000),
  params: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
  locale: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).default("en-US"),
});
export type FormatIcuMessageInput = z.infer<typeof FormatIcuMessageSchema>;

export const UpdateI18nBundleSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: BundleStatusSchema,
});
export type UpdateI18nBundleInput = z.infer<typeof UpdateI18nBundleSchema>;

export interface CompliancePolicyPack {
  regime: ComplianceRegime;
  consentBannerRequired: boolean;
  consentMode: "opt-in" | "opt-out" | "notice-only";
  retentionDays: number;
  dataResidencyRegion: string;
  requiresDpoContact: boolean;
  rightToErasure: boolean;
  noticeSummary: string;
}

export interface I18nBundleRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  locale: string;
  direction: TextDirection;
  compliance_regime: ComplianceRegime;
  gzip_bytes: number;
  status: BundleStatus;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface I18nBundleResult {
  messageCount: number;
  extractedPlaceholders: Record<string, string[]>;
  gzipBytes: number;
  maxGzipBytes: number;
  slaMet: boolean;
  direction: TextDirection;
  compliancePolicy: CompliancePolicyPack;
  featureFlagEnabled: boolean;
  degradedFallbackUsed: boolean;
  fallbackLocale?: string;
}

export interface I18nBundleRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  locale: string;
  direction: TextDirection;
  complianceRegime: ComplianceRegime;
  gzipBytes: number;
  status: BundleStatus;
  version: number;
  payload: CreateI18nBundleInput;
  result: I18nBundleResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FormatIcuMessageResult {
  locale: string;
  direction: TextDirection;
  formatted: string;
  placeholders: string[];
}

export interface AuditVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  reason: string | null;
}
