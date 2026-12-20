import { z } from "zod";
import type { CloudEventEnvelope } from "../../server/prod/batch2-runtime.ts";

export const F07_FEATURE_ID = "R15-F07" as const;
export const F07_EVENT_TYPE = "com.kestrel.r15.per_site_rebac_action_policy_engine.v1" as const;
export const F07_API_BASE = "/api/v2/advance_grok/per-site-rebac-action-policy-engine" as const;
export const F07_ALIAS_BASE = "/api/v2/r15-f07" as const;

export const PerSiteActionSchema = z.enum([
  "read",
  "click",
  "submit",
  "submit_form",
  "download",
  "delete",
  "payment",
]);

export const SiteRuleActionSchema = z.enum([
  "read",
  "click",
  "submit",
  "submit_form",
  "download",
  "payment",
  "delete",
]);

export const PrincipalRoleSchema = z.enum(["viewer", "operator", "admin"]);

export const PolicyEffectSchema = z.enum(["allow", "deny", "require_hitl"]);

export const PolicyStatusSchema = z.enum(["active", "suspended", "degraded_fallback"]);

export const CreatePerSitePolicySchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  siteOrigin: z.string().url(),
  action: PerSiteActionSchema,
  principalRole: PrincipalRoleSchema,
  webhookTargetUrl: z.string().url().optional(),
  maxRetries: z.number().int().min(1).max(5).default(3),
  simulatePoolDegraded: z.boolean().optional(),
});

export const UpdatePerSitePolicySchema = z.object({
  expectedVersion: z.number().int().positive(),
  policyEffect: PolicyEffectSchema.optional(),
  status: PolicyStatusSchema.optional(),
});

export const CreateSiteRuleSchema = z.object({
  sitePattern: z.string().min(1).max(255),
  principalRole: PrincipalRoleSchema,
  action: SiteRuleActionSchema,
  effect: PolicyEffectSchema,
  priority: z.number().int().min(1).max(1000).default(100),
});

export const DispatchPolicyWebhookSchema = z.object({
  attemptNumber: z.number().int().min(1).max(10).default(1),
  simulateTargetFailure: z.boolean().optional(),
});

export type PerSiteAction = z.infer<typeof PerSiteActionSchema>;
export type SiteRuleAction = z.infer<typeof SiteRuleActionSchema>;
export type PrincipalRole = z.infer<typeof PrincipalRoleSchema>;
export type PolicyEffect = z.infer<typeof PolicyEffectSchema>;
export type PolicyStatus = z.infer<typeof PolicyStatusSchema>;
export type CreatePerSitePolicyInput = z.infer<typeof CreatePerSitePolicySchema>;
export type UpdatePerSitePolicyInput = z.infer<typeof UpdatePerSitePolicySchema>;
export type CreateSiteRuleInput = z.infer<typeof CreateSiteRuleSchema>;
export type DispatchPolicyWebhookInput = z.infer<typeof DispatchPolicyWebhookSchema>;

export interface PerSitePolicyRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  site_origin: string;
  policy_effect: string;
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

export interface PerSiteRuleRow {
  rule_id: string;
  tenant_id: string;
  site_pattern: string;
  principal_role: string;
  action: string;
  effect: string;
  priority: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface PerSiteRuleRecord {
  ruleId: string;
  tenantId: string;
  sitePattern: string;
  principalRole: PrincipalRole;
  action: SiteRuleAction;
  effect: PolicyEffect;
  priority: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface PerSiteDeliveryRow {
  delivery_id: string;
  policy_id: string;
  tenant_id: string;
  attempt_number: number;
  target_url: string;
  signature_hex: string;
  delivery_status: string;
  created_at: string;
}

export interface PerSiteDeliveryRecord {
  deliveryId: string;
  policyId: string;
  tenantId: string;
  attemptNumber: number;
  targetUrl: string;
  signatureHex: string;
  deliveryStatus: string;
  createdAt: string;
}

export interface PerSitePolicyEventData {
  policyId: string;
  siteOrigin: string;
  action: PerSiteAction;
  principalRole: PrincipalRole;
  policyEffect: PolicyEffect;
  status: PolicyStatus;
  version: number;
  degradedFallbackUsed: boolean;
  auditChecksum: string;
}

export interface PerSitePolicyResultPayload {
  evaluatedEffect: PolicyEffect;
  effectiveDecision: PolicyEffect;
  decisionReason: string;
  matchedRuleId?: string;
  matchedSitePattern?: string;
  backoffScheduleMs: number[];
  signingPayload?: string;
  cloudEvent: CloudEventEnvelope<PerSitePolicyEventData>;
}

export interface PerSitePolicyRecord {
  id: string;
  featureId: typeof F07_FEATURE_ID;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  siteOrigin: string;
  action: PerSiteAction;
  principalRole: PrincipalRole;
  policyEffect: PolicyEffect;
  status: PolicyStatus;
  version: number;
  degradedFallbackUsed: boolean;
  prevChecksum: string;
  auditChecksum: string;
  backoffScheduleMs: number[];
  decisionReason: string;
  matchedRuleId?: string;
  matchedSitePattern?: string;
  signingPayload?: string;
  deliveries: PerSiteDeliveryRecord[];
  cloudEvent: CloudEventEnvelope<PerSitePolicyEventData>;
  idempotentReplay: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenRecordId: string | null;
}

export interface DispatchDeliveryResult {
  delivery: PerSiteDeliveryRecord;
  idempotentReplay: boolean;
  targetOrigin: string;
  circuitState: "closed" | "open" | "half-open";
  cloudEvent: CloudEventEnvelope<PerSitePolicyEventData>;
  signingPayload: string;
}
