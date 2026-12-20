import { z } from "zod";

export const F25_FEATURE_ID = "R15-F25";
export const F25_CONTRACT = "contracts.telemetry.otel.v1";
export const F25_EVENT_TYPE = "com.kestrel.r15.r16_feature_flags_controlled_rollout_sdk.v1";
export const F25_API_BASE = "/api/v2/advance_grok/r16-feature-flags-controlled-rollout-sdk";
export const F25_ALIAS_BASE = "/api/v2/r15-f25";

export const F25_SCHEMA_VERSIONS = ["internal.core.v1", "contracts.telemetry.otel.v1"] as const;
export const F25_FLAG_STATUSES = ["active", "paused", "killed"] as const;

export const CreateFeatureFlagSchema = z.object({
  schemaVersion: z.enum(F25_SCHEMA_VERSIONS).default(F25_CONTRACT),
  idempotencyKey: z.string().min(4).max(128),
  flagKey: z.string().regex(/^[a-z][a-z0-9._-]{1,63}$/),
  rolloutPct: z.number().int().min(0).max(100),
  salt: z.string().min(4).max(64).default("r16_default_salt"),
  variants: z.array(z.string().min(1).max(64)).min(2).max(10).default(["control", "treatment"]),
  allowlistSubjects: z.array(z.string().min(1)).max(100).default([]),
  simulateFlagStoreDegraded: z.boolean().optional(),
});

export const EvaluateFlagSchema = z.object({
  flagKey: z.string().min(2).max(64),
  subjectKey: z.string().min(1).max(128),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});

export const UpdateFeatureFlagSchema = z.object({
  expectedVersion: z.number().int().positive(),
  rolloutPct: z.number().int().min(0).max(100).optional(),
  status: z.enum(F25_FLAG_STATUSES).optional(),
});

export type CreateFeatureFlagInput = z.infer<typeof CreateFeatureFlagSchema>;
export type EvaluateFlagInput = z.infer<typeof EvaluateFlagSchema>;
export type UpdateFeatureFlagInput = z.infer<typeof UpdateFeatureFlagSchema>;
export type FeatureFlagStatus = (typeof F25_FLAG_STATUSES)[number];

export interface FeatureFlagRecord {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  flag_key: string;
  rollout_pct: number;
  salt: string;
  status: FeatureFlagStatus;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface FeatureFlagPayloadStored {
  schemaVersion: string;
  flagKey: string;
  rolloutPct: number;
  salt: string;
  variants: string[];
  allowlistSubjects: string[];
  simulateFlagStoreDegraded?: boolean;
}

export interface FeatureFlagEvaluationResult {
  flagKey: string;
  subjectKey: string;
  enabled: boolean;
  variant: string;
  bucket: number;
  hashValue: number;
  rolloutPct: number;
  reason:
    | "allowlist_override"
    | "kill_switch"
    | "paused"
    | "rollout_included"
    | "rollout_excluded"
    | "flag_not_found_default_off"
    | "murmurhash3_flag_disabled";
  flagStatus: FeatureFlagStatus | "missing";
  cacheHit: boolean;
  evaluationLatencyMs: number;
  degradedFallbackUsed: boolean;
}

export interface AuditVerificationResult {
  ok: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  expectedChecksum: string | null;
  actualChecksum: string | null;
}
