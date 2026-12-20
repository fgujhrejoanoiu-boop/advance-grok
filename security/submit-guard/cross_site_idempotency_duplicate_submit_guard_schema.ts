import { z } from "zod";

export const F69_FEATURE_ID = "R15-F69";
export const F69_API_BASE = "/api/v2/cross-site-idempotency-duplicate-submit-guard";
export const F69_ALIAS_BASE = "/api/v2/r15-f69";

export const SubmitGuardActionKindSchema = z.enum([
  "payment",
  "booking",
  "wire_transfer",
  "order_submit",
  "filing",
]);

export const ConfirmationOutcomeSchema = z.enum(["confirmed", "ambiguous", "failed"]);

export const SubmitGuardStatusSchema = z.enum([
  "confirmed",
  "duplicate_blocked",
  "paused_hitl_f46",
  "failed",
  "resolved_approved",
  "resolved_rejected",
]);

export const CreateDuplicateSubmitGuardSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  targetOrigin: z.string().min(1).max(256),
  actionKind: SubmitGuardActionKindSchema,
  actionPayload: z.record(z.string(), z.unknown()),
  confirmationPageText: z.string().max(4000).optional(),
  confirmationOutcome: ConfirmationOutcomeSchema.default("confirmed"),
});

export const UpdateDuplicateSubmitGuardSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: SubmitGuardStatusSchema,
  resolutionNotes: z.string().max(1000).optional(),
});

export const VerifySubmitGuardReceiptSchema = z.object({
  targetOrigin: z.string().min(1).max(256),
  actionHash: z.string().min(16).max(128),
  guardReceiptHmac: z.string().min(32).max(128),
});

export type SubmitGuardActionKind = z.infer<typeof SubmitGuardActionKindSchema>;
export type ConfirmationOutcome = z.infer<typeof ConfirmationOutcomeSchema>;
export type SubmitGuardStatus = z.infer<typeof SubmitGuardStatusSchema>;
export type CreateDuplicateSubmitGuardInput = z.infer<typeof CreateDuplicateSubmitGuardSchema>;
export type UpdateDuplicateSubmitGuardInput = z.infer<typeof UpdateDuplicateSubmitGuardSchema>;
export type VerifySubmitGuardReceiptInput = z.infer<typeof VerifySubmitGuardReceiptSchema>;

export interface CrossSiteIdempotencyRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  targetOrigin: string;
  actionHash: string;
  duplicateBlocked: boolean;
  hitlF46Paused: boolean;
  confirmationVerified: boolean;
  guardReceiptHmac: string;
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
