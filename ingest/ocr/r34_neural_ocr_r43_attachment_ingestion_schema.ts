import { z } from "zod";

export const F30_FEATURE_ID = "R15-F30";
export const F30_CONTRACT = "contracts.pdf.ops.http.v1";
export const F30_EVENT_TYPE = "com.kestrel.r15.r34_neural_ocr_r43_attachment_ingestion.v1";
export const F30_API_BASE = "/api/v2/advance_grok/r34-neural-ocr-r43-attachment-ingestion";
export const F30_ALIAS_BASE = "/api/v2/r15-f30";
export const F30_CPU_FAST_PATH_SLA_MS = 180;

export const OcrEngineNameSchema = z.enum(["tesseract", "surya", "paddle", "minicpm_v"]);
export type OcrEngineName = z.infer<typeof OcrEngineNameSchema>;

export const OcrJobStatusSchema = z.enum(["completed", "reviewed", "archived", "failed"]);
export type OcrJobStatus = z.infer<typeof OcrJobStatusSchema>;

export const OcrPageInputSchema = z.object({
  pageNumber: z.number().int().positive(),
  rawText: z.string().min(1).max(20000),
  qualityScore: z.number().min(0).max(1).default(0.92),
  hasTables: z.boolean().default(false),
});

export type OcrPageInput = z.infer<typeof OcrPageInputSchema>;

export const CreateOcrJobSchema = z.object({
  schemaVersion: z
    .enum(["internal.core.v1", "contracts.pdf.ops.http.v1"])
    .default("contracts.pdf.ops.http.v1"),
  idempotencyKey: z.string().min(4).max(128),
  filename: z.string().min(1).max(255),
  mimeType: z
    .enum(["application/pdf", "image/png", "image/jpeg", "image/webp"])
    .default("application/pdf"),
  pages: z.array(OcrPageInputSchema).min(1).max(50),
  minConfidence: z.number().min(0.5).max(0.99).default(0.85),
  simulateOcrDegraded: z.boolean().optional(),
});

export type CreateOcrJobInput = z.infer<typeof CreateOcrJobSchema>;

export const UpdateOcrJobSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: OcrJobStatusSchema,
});

export type UpdateOcrJobInput = z.infer<typeof UpdateOcrJobSchema>;

export type NormalizedBbox = [number, number, number, number];

export interface OcrWordBox {
  text: string;
  bbox: NormalizedBbox;
  confidence: number;
}

export interface OcrPageResult {
  pageNumber: number;
  engine: OcrEngineName;
  confidence: number;
  latencyMs: number;
  markdown: string;
  words: OcrWordBox[];
  tables: string[];
  degradedFallbackUsed: boolean;
}

export interface OcrErrorEnvelope {
  code: string;
  error: string;
  retryable: boolean;
  degraded_fallback_used: boolean;
  correlation_id: string;
}

export interface OcrJobResult {
  engineSelected: OcrEngineName;
  enginesUsed: OcrEngineName[];
  confidence: number;
  latencyPerPageMs: number;
  totalLatencyMs: number;
  fastPathSlaMet: boolean;
  pageCount: number;
  markdown: string;
  tables: string[];
  pages: OcrPageResult[];
  degradedFallbackUsed: boolean;
  cloudEventType: string;
  contract: string;
  errorEnvelope?: OcrErrorEnvelope;
}

export interface OcrJobRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  filename: string;
  mime_type: string;
  engine_selected: string;
  confidence: number;
  latency_per_page_ms: number;
  page_count: number;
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

export interface OcrJobRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  filename: string;
  mimeType: string;
  engineSelected: OcrEngineName;
  confidence: number;
  latencyPerPageMs: number;
  pageCount: number;
  status: OcrJobStatus;
  version: number;
  result: OcrJobResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
