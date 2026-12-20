import { z } from "zod";

export const F45_FEATURE_ID = "R15-F45";
export const F45_CONTRACT = "internal.core.v1";
export const F45_EVENT_TYPE = "com.kestrel.r15.zero_exposure_credential_injection_vault.v1";
export const F45_API_BASE = "/api/v2/advance_grok/zero-exposure-credential-injection-vault";
export const F45_ALIAS_BASE = "/api/v2/r15-f45";

export const SECRET_REF_PATTERN = /^<SECRET_REF:[A-Z0-9_:-]{3,64}>$/;

export const EchoedFieldBboxSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number().positive(),
  h: z.number().positive(),
});

export type EchoedFieldBbox = z.infer<typeof EchoedFieldBboxSchema>;

export const BlindFillStatusSchema = z.enum(["injected", "rotated", "revoked", "archived"]);

export type BlindFillStatus = z.infer<typeof BlindFillStatusSchema>;

export const CreateBlindFillSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  secretRef: z.string().regex(SECRET_REF_PATTERN),
  targetOrigin: z.string().url(),
  fieldSelector: z.string().min(1).max(200),
  credentialPlaintext: z.string().min(4).max(1024),
  echoedFieldBbox: EchoedFieldBboxSchema.optional(),
  simulateVaultDegraded: z.boolean().optional(),
});

export type CreateBlindFillInput = z.infer<typeof CreateBlindFillSchema>;

export const UpdateBlindFillSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: BlindFillStatusSchema,
});

export type UpdateBlindFillInput = z.infer<typeof UpdateBlindFillSchema>;

export const VerifyInjectionReceiptSchema = z.object({
  secretRef: z.string().regex(SECRET_REF_PATTERN),
  targetOrigin: z.string().url(),
  injectionReceiptHmac: z.string().regex(/^[0-9a-f]{64}$/i),
});

export type VerifyInjectionReceiptInput = z.infer<typeof VerifyInjectionReceiptSchema>;

export interface BlindFillMaskBox {
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
  reason: "echoed_field_redaction";
}

export interface BlindFillCdpInstruction {
  method: "Input.insertText";
  params: {
    text: string;
  };
  targetOrigin: string;
  fieldSelector: string;
  boundOriginStrict: true;
}

export interface BlindFillVaultRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  secretRef: string;
  targetOrigin: string;
  vaultCiphertextB64: string;
  injectionReceiptHmac: string;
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
