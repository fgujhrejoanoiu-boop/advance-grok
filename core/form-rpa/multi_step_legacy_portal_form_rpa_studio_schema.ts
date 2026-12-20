import { z } from "zod";

export const F68_FEATURE_ID = "R15-F68";
export const F68_API_BASE = "/api/v2/multi-step-legacy-portal-form-rpa-studio";
export const F68_ALIAS_BASE = "/api/v2/r15-f68";

export const FormFieldSchema = z.object({
  selector: z.string().min(1).max(300),
  label: z.string().min(1).max(200),
  semanticKey: z.string().min(1).max(160),
  value: z.string().max(4000),
  isPii: z.boolean().optional(),
});

export const FormStepSchema = z.object({
  stepIndex: z.number().int().min(0).max(500),
  pageTitle: z.string().min(1).max(240),
  fields: z.array(FormFieldSchema).min(1).max(200),
  inlineValidationErrors: z.array(z.string().min(1).max(500)).max(50).optional(),
});

export const CreateLegacyFormRpaSchema = z.object({
  idempotencyKey: z.string().min(1).max(160),
  portalName: z.string().min(1).max(200),
  portalUrl: z.string().url().max(2048),
  steps: z.array(FormStepSchema).min(1).max(100),
  r03TriggerTopic: z.string().min(1).max(200).optional(),
});

export const UpdateLegacyFormRpaSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum([
    "compiled",
    "ready",
    "paused_validation",
    "submitted",
    "failed",
    "archived",
  ]),
  notes: z.string().max(1000).optional(),
});

export const VerifyFormRpaReceiptSchema = z.object({
  portalName: z.string().min(1).max(200),
  dagSha256: z.string().regex(/^[a-f0-9]{64}$/),
  rpaReceiptHmac: z.string().regex(/^[a-f0-9]{64}$/),
});

export type FormFieldInput = z.infer<typeof FormFieldSchema>;
export type FormStepInput = z.infer<typeof FormStepSchema>;
export type CreateLegacyFormRpaInput = z.infer<typeof CreateLegacyFormRpaSchema>;
export type UpdateLegacyFormRpaInput = z.infer<typeof UpdateLegacyFormRpaSchema>;
export type VerifyFormRpaReceiptInput = z.infer<typeof VerifyFormRpaReceiptSchema>;

export interface LegacyFormRpaRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  portalName: string;
  stepCount: number;
  piiCiphertextB64: string;
  inlineErrorsParsed: number;
  dagSha256: string;
  rpaReceiptHmac: string;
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
