import { z } from "zod";

export const F20_FEATURE_ID = "R15-F20";
export const F20_CONTRACT = "contracts.telemetry.otel.v1";
export const F20_EVENT_TYPE = "com.kestrel.r15.stripe_usage_metering_self_serve_billing.v1";
export const F20_API_BASE = "/api/v2/advance_grok/stripe-usage-metering-self-serve-billing";
export const F20_ALIAS_BASE = "/api/v2/r15-f20";

export const PlanTierSchema = z.enum(["free", "pro", "team", "enterprise"]);
export type PlanTier = z.infer<typeof PlanTierSchema>;

export const BillingEntitlementStatusSchema = z.enum(["active", "past_due", "canceled"]);
export type BillingEntitlementStatus = z.infer<typeof BillingEntitlementStatusSchema>;

export const PLAN_TIER_QUOTAS: Readonly<Record<PlanTier, number>> = {
  free: 1_000,
  pro: 50_000,
  team: 250_000,
  enterprise: 5_000_000,
};

export const CreateBillingEntitlementSchema = z.object({
  schemaVersion: z
    .enum(["internal.core.v1", "contracts.telemetry.otel.v1"])
    .default("contracts.telemetry.otel.v1"),
  idempotencyKey: z.string().min(4).max(128),
  planTier: PlanTierSchema,
  billingWindow: z.string().regex(/^\d{4}-\d{2}$/),
  customQuotaLimit: z.number().int().positive().optional(),
  simulateStripeDegraded: z.boolean().optional(),
});

export type CreateBillingEntitlementInput = z.infer<typeof CreateBillingEntitlementSchema>;

export const RecordWindowUsageSchema = z.object({
  entitlementId: z.string().min(1),
  windowStart: z.string().min(10),
  windowEnd: z.string().min(10),
  metricName: z.string().min(1).max(64),
  units: z.number().int().positive().max(1_000_000),
});

export type RecordWindowUsageInput = z.infer<typeof RecordWindowUsageSchema>;

export const CheckEntitlementSchema = z.object({
  entitlementId: z.string().min(1),
  requestedUnits: z.number().int().min(1).default(1),
});

export type CheckEntitlementInput = z.infer<typeof CheckEntitlementSchema>;

export const StripeWebhookEventTypeSchema = z.enum([
  "invoice.paid",
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);
export type StripeWebhookEventType = z.infer<typeof StripeWebhookEventTypeSchema>;

export const StripeWebhookSchema = z.object({
  eventId: z.string().min(4),
  type: StripeWebhookEventTypeSchema,
  entitlementId: z.string().min(1),
  newPlanTier: PlanTierSchema.optional(),
});

export type StripeWebhookInput = z.infer<typeof StripeWebhookSchema>;

export const UpdateBillingEntitlementSchema = z.object({
  expectedVersion: z.number().int().positive(),
  planTier: PlanTierSchema.optional(),
  status: BillingEntitlementStatusSchema.optional(),
});

export type UpdateBillingEntitlementInput = z.infer<typeof UpdateBillingEntitlementSchema>;

export interface BillingEntitlementRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  planTier: PlanTier;
  billingWindow: string;
  quotaLimit: number;
  usageConsumed: number;
  stripeEventId: string | null;
  status: BillingEntitlementStatus;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UsageWindowRecord {
  id: string;
  tenantId: string;
  entitlementId: string;
  windowStart: string;
  windowEnd: string;
  metricName: string;
  units: number;
  stripeSignatureVerified: boolean;
  createdAt: string;
}

export interface EntitlementCheckResult {
  entitlementId: string;
  allowed: boolean;
  remainingUnits: number;
  planTier: PlanTier;
  quotaLimit: number;
  usageConsumed: number;
  status: BillingEntitlementStatus;
  cacheHit: boolean;
  latencyMs: number;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  latestChecksum: string;
}
