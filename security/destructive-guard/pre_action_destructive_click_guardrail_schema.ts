import { z } from "zod";

export const F55_FEATURE_ID = "R15-F55";
export const F55_EVENT_TYPE = "com.advancegrok.r15.f55.destructive_click_guardrail";
export const F55_API_BASE = "/api/v2/advance_grok/pre-action-destructive-click-guardrail";
export const F55_ALIAS_BASE = "/api/v2/r15-f55";

export const F55_RISK_CATEGORIES = [
  "destructive",
  "payment",
  "ambiguous",
  "safe_read",
] as const;

export type F55RiskCategory = (typeof F55_RISK_CATEGORIES)[number];

export const F55_DECISION_STATUSES = [
  "blocked_hitl_required",
  "paused_ambiguous",
  "allowed",
  "hitl_approved",
  "hitl_rejected",
] as const;

export type F55DecisionStatus = (typeof F55_DECISION_STATUSES)[number];

export const destructiveClickEvaluateRequestSchema = z.object({
  idempotency_key: z.string().min(4).max(160),
  target_url: z.string().url().max(2048),
  cta_label: z.string().min(1).max(200),
  element_selector: z.string().min(1).max(512).optional(),
  surrounding_context: z.string().max(1024).optional(),
  element_role: z.string().max(64).optional(),
  amount_hint: z.number().nonnegative().optional(),
  currency_hint: z.string().min(3).max(8).optional(),
  force_adapter_failure: z.boolean().optional(),
});

export type DestructiveClickEvaluateRequest = z.infer<
  typeof destructiveClickEvaluateRequestSchema
>;

export const destructiveClickPatchRequestSchema = z.object({
  expected_version: z.number().int().positive(),
  status: z.enum(["hitl_approved", "hitl_rejected", "blocked_hitl_required", "paused_ambiguous"]),
  reviewer_id: z.string().min(2).max(128).optional(),
  decision_note: z.string().max(512).optional(),
});

export type DestructiveClickPatchRequest = z.infer<
  typeof destructiveClickPatchRequestSchema
>;

export const destructiveClickReceiptVerifySchema = z.object({
  id: z.string().min(4).max(128),
  guardrail_receipt_hmac: z.string().regex(/^[0-9a-f]{64}$/),
});

export type DestructiveClickReceiptVerifyRequest = z.infer<
  typeof destructiveClickReceiptVerifySchema
>;

export const destructiveClickPolicyResultSchema = z.object({
  target_url: z.string(),
  cta_label: z.string(),
  normalized_cta: z.string(),
  matched_keywords: z.array(z.string()),
  risk_category: z.enum(F55_RISK_CATEGORIES),
  risk_score: z.number().min(0).max(1),
  blocked: z.boolean(),
  hitl_confirm_required: z.boolean(),
  policy_rule: z.string(),
  status: z.enum(F55_DECISION_STATUSES),
  rationale: z.string(),
  degraded_fallback_used: z.boolean(),
});

export type DestructiveClickPolicyResult = z.infer<
  typeof destructiveClickPolicyResultSchema
>;

export interface DestructiveClickGuardrailRecord {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  target_url: string;
  cta_label: string;
  risk_category: F55RiskCategory;
  risk_score: number;
  blocked: boolean;
  hitl_confirm_required: boolean;
  guardrail_receipt_hmac: string;
  status: F55DecisionStatus;
  version: number;
  payload: DestructiveClickEvaluateRequest;
  result: DestructiveClickPolicyResult;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: boolean;
  created_at: string;
  updated_at: string;
}

export interface DestructiveClickAuditVerification {
  tenant_id: string;
  valid: boolean;
  checked_count: number;
  broken_at_id: string | null;
  reason: string | null;
}

export interface GuardrailReceiptPayload {
  feature_id: string;
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  target_url: string;
  cta_label: string;
  risk_category: F55RiskCategory;
  risk_score: number;
  blocked: boolean;
  hitl_confirm_required: boolean;
  status: F55DecisionStatus;
}
