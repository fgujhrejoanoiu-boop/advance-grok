import { z } from "zod";

export const F05_FEATURE_ID = "R15-F05" as const;
export const F05_EVENT_TYPE = "com.kestrel.r15.self_healing_selector_recorder.v1" as const;
export const F05_API_BASE = "/api/v2/advance_grok/self-healing-selector-recorder" as const;
export const F05_ALIAS_BASE = "/api/v2/r15-f05" as const;

export const SelectorRuleActionSchema = z.enum(["allow", "heal", "deny"]);
export type SelectorRuleAction = z.infer<typeof SelectorRuleActionSchema>;

export const SelectorPolicyStatusSchema = z.enum(["active", "healed", "quarantined"]);
export type SelectorPolicyStatus = z.infer<typeof SelectorPolicyStatusSchema>;

export const SelectorRuleSchema = z.object({
  id: z.string().min(1),
  action: SelectorRuleActionSchema,
  pattern: z.string().min(1),
});
export type SelectorRule = z.infer<typeof SelectorRuleSchema>;

export const SelectorDagEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
});
export type SelectorDagEdge = z.infer<typeof SelectorDagEdgeSchema>;

export const CreateSelectorPolicySchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  domain: z.string().min(3).max(255),
  primarySelector: z.string().min(1).max(512),
  fallbackSelectors: z.array(z.string().min(1).max(512)).min(1).max(16),
  rules: z.array(SelectorRuleSchema).min(1).max(32),
  edges: z.array(SelectorDagEdgeSchema).max(64).default([]),
  simulatePoolDegraded: z.boolean().optional(),
});
export type CreateSelectorPolicyInput = z.infer<typeof CreateSelectorPolicySchema>;

export const UpdateSelectorPolicySchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    primarySelector: z.string().min(1).max(512).optional(),
    status: SelectorPolicyStatusSchema.optional(),
  })
  .refine((value) => value.primarySelector !== undefined || value.status !== undefined, {
    message: "At least one of primarySelector or status must be provided.",
  });
export type UpdateSelectorPolicyInput = z.infer<typeof UpdateSelectorPolicySchema>;

export const VerifyChainQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(1000).optional(),
});
export type VerifyChainQuery = z.infer<typeof VerifyChainQuerySchema>;
