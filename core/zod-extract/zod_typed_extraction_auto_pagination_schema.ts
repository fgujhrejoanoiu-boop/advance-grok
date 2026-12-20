import { z } from "zod";

export const F53_FEATURE_ID = "R15-F53";
export const F53_EVENT_TYPE = "com.advancegrok.r15.f53.zod_typed_extraction";
export const F53_DEFAULT_SCHEMA_VALIDITY_TARGET = 0.98;
export const F53_DEFAULT_MAX_ITEMS = 500;
export const F53_DEFAULT_MAX_PAGES = 50;

export const ExtractionFieldTypeSchema = z.enum([
  "string",
  "number",
  "boolean",
  "object",
  "array",
]);

export type ExtractionFieldType = z.infer<typeof ExtractionFieldTypeSchema>;

export const ExtractionStatusSchema = z.enum([
  "completed",
  "partial",
  "degraded",
  "archived",
]);

export type ExtractionStatus = z.infer<typeof ExtractionStatusSchema>;

export const ExtractionPageSchema = z.object({
  pageNumber: z.number().int().min(1),
  nextCursor: z.string().nullable().optional(),
  items: z.array(z.record(z.string(), z.unknown())),
});

export type ExtractionPage = z.infer<typeof ExtractionPageSchema>;

export const CreateExtractionRequestSchema = z.object({
  extractionKey: z.string().min(1).max(200),
  sourceUrl: z.string().min(1).max(1000).optional(),
  requiredFields: z.array(z.string().min(1)).min(1).max(100),
  fieldTypes: z.record(z.string(), ExtractionFieldTypeSchema).optional(),
  pages: z.array(ExtractionPageSchema).min(1).max(500),
  maxItems: z.number().int().min(1).max(10_000).optional(),
  maxPages: z.number().int().min(1).max(500).optional(),
  redactPii: z.boolean().optional(),
  schemaValidityTarget: z.number().min(0).max(1).optional(),
  simulateUpstreamFailure: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type CreateExtractionRequest = z.infer<typeof CreateExtractionRequestSchema>;

export const UpdateExtractionRequestSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: ExtractionStatusSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type UpdateExtractionRequest = z.infer<typeof UpdateExtractionRequestSchema>;

export const VerifyReceiptRequestSchema = z.object({
  id: z.string().min(1),
  receiptHmac: z.string().min(1),
});

export type VerifyReceiptRequest = z.infer<typeof VerifyReceiptRequestSchema>;

export interface ItemValidationIssue {
  pageNumber: number;
  itemIndex: number;
  reasons: string[];
}

export interface ExtractionExecutionResult {
  pagesFetched: number;
  itemsExtracted: number;
  validItemsCount: number;
  invalidItemsCount: number;
  schemaValidityRatio: number;
  schemaValidityTarget: number;
  meetsValidityTarget: boolean;
  piiRedactionsCount: number;
  maxItemGuardTriggered: boolean;
  maxPageGuardTriggered: boolean;
  degradedFallbackUsed: boolean;
  validationIssues: ItemValidationIssue[];
  extractedItems: Array<Record<string, unknown>>;
}

export interface ZodExtractionRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  extraction_key: string;
  pages_fetched: number;
  items_extracted: number;
  schema_validity_ratio: number;
  pii_redactions_count: number;
  extraction_receipt_hmac: string;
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

export interface ZodExtractionRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  extractionKey: string;
  pagesFetched: number;
  itemsExtracted: number;
  schemaValidityRatio: number;
  piiRedactionsCount: number;
  extractionReceiptHmac: string;
  status: ExtractionStatus;
  version: number;
  payload: Record<string, unknown>;
  result: ExtractionExecutionResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuditChainVerificationResult {
  ok: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  reason: string | null;
}

export interface ReceiptVerificationResult {
  ok: boolean;
  id: string;
  expectedMatches: boolean;
}
