import { z } from "zod";

export const F72_FEATURE_ID = "R15-F72";
export const F72_API_BASE = "/api/v2/visual-dom-prompt-injection-sanitizer";
export const F72_ALIAS_BASE = "/api/v2/r15-f72";

export const CreateIpiSanitizeSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  sourceUrl: z.string().url().max(2048),
  domHtml: z.string().min(1).max(200_000),
  hiddenCssTexts: z.array(z.string().max(4096)).max(100).optional(),
  outboundUrls: z.array(z.string().max(2048)).max(100).optional(),
  allowedExfilOrigins: z.array(z.string().max(255)).max(50).optional(),
  strictDataFence: z.boolean().default(true),
});

export const UpdateIpiSanitizeSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["sanitized", "quarantined", "reviewed", "released", "archived"]),
  notes: z.string().max(1000).optional(),
});

export const VerifyIpiReceiptSchema = z.object({
  sourceUrl: z.string().url().max(2048),
  canaryTokenHash: z.string().min(32).max(128),
  sanitizerReceiptHmac: z.string().min(32).max(128),
});

export type CreateIpiSanitizeInput = z.infer<typeof CreateIpiSanitizeSchema>;
export type UpdateIpiSanitizeInput = z.infer<typeof UpdateIpiSanitizeSchema>;
export type VerifyIpiReceiptInput = z.infer<typeof VerifyIpiReceiptSchema>;

export interface IpiSanitizerRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  sourceUrl: string;
  canaryTokenHash: string;
  injectionsBlocked: number;
  exfilUrlsBlocked: number;
  dataFenceApplied: boolean;
  sanitizerReceiptHmac: string;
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
