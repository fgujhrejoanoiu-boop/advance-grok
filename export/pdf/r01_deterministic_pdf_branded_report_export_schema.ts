import { z } from "zod";

export const F24_FEATURE_ID = "R15-F24" as const;
export const F24_CONTRACT = "contracts.pdf.render.http.v1" as const;
export const F24_EVENT_TYPE = "com.kestrel.r15.r01_deterministic_pdf_branded_report_export.v1" as const;
export const F24_API_BASE = "/api/v2/advance_grok/r01-deterministic-pdf-branded-report-export" as const;
export const F24_ALIAS_BASE = "/api/v2/r15-f24" as const;

export const BrandThemeSchema = z.object({
  primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#0f172a"),
  headerText: z.string().min(1).max(120).default("Advance Grok Executive Report"),
  footerText: z.string().min(1).max(120).default("Confidential — PDF/A-1b"),
  logoUrl: z.string().url().optional(),
});

export const ReportSectionSchema = z.object({
  heading: z.string().min(1).max(160),
  body: z.string().min(1).max(10000),
});

export const CreatePdfExportJobSchema = z.object({
  schemaVersion: z
    .enum(["internal.core.v1", "contracts.pdf.render.http.v1"])
    .default("contracts.pdf.render.http.v1"),
  idempotencyKey: z.string().min(4).max(128),
  title: z.string().min(2).max(160),
  renderer: z.enum(["chromium", "libreoffice"]).default("chromium"),
  pdfaProfile: z.enum(["PDF/A-1b", "PDF/A-2b"]).default("PDF/A-1b"),
  brandTheme: BrandThemeSchema.optional(),
  sections: z.array(ReportSectionSchema).min(1).max(50),
  simulateRendererDegraded: z.boolean().optional(),
});

export const PreviewPdfHtmlSchema = z.object({
  title: z.string().min(2).max(160),
  brandTheme: BrandThemeSchema.optional(),
  sections: z.array(ReportSectionSchema).min(1).max(50),
});

export const UpdatePdfExportJobSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["queued", "rendered", "archived", "failed"]),
});

export type BrandTheme = z.infer<typeof BrandThemeSchema>;
export type ReportSection = z.infer<typeof ReportSectionSchema>;
export type CreatePdfExportJobInput = z.infer<typeof CreatePdfExportJobSchema>;
export type PreviewPdfHtmlInput = z.infer<typeof PreviewPdfHtmlSchema>;
export type UpdatePdfExportJobInput = z.infer<typeof UpdatePdfExportJobSchema>;

export type PdfExportJobStatus = "queued" | "rendered" | "archived" | "failed";
export type PdfRenderer = "chromium" | "libreoffice";
export type PdfaProfile = "PDF/A-1b" | "PDF/A-2b";

export interface PdfAstNode {
  type: "document" | "header" | "section" | "footer";
  text?: string;
  heading?: string;
  body?: string;
  attributes: Record<string, string>;
}

export interface PdfExportRenderResult {
  artifactSha256: string;
  pdfByteLength: number;
  pdfHeader: string;
  pdfaProfile: PdfaProfile;
  rendererUsed: PdfRenderer;
  requestedRenderer: PdfRenderer;
  htmlByteLength: number;
  htmlSha256: string;
  astNodeCount: number;
  renderLatencyMs: number;
  slaTargetMs: number;
  withinSla: boolean;
  degradedFallbackUsed: boolean;
  deterministicFlagEnabled: boolean;
  brandThemeApplied: BrandTheme;
}

export interface PdfExportJobRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  renderer: PdfRenderer;
  pdfaProfile: PdfaProfile;
  artifactSha256: string;
  status: PdfExportJobStatus;
  version: number;
  payload: CreatePdfExportJobInput;
  result: PdfExportRenderResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PdfExportJobRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  renderer: string;
  pdfa_profile: string;
  artifact_sha256: string;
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

export function mapPdfExportRow(row: PdfExportJobRow): PdfExportJobRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    renderer: row.renderer as PdfRenderer,
    pdfaProfile: row.pdfa_profile as PdfaProfile,
    artifactSha256: row.artifact_sha256,
    status: row.status as PdfExportJobStatus,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as CreatePdfExportJobInput,
    result: JSON.parse(row.result_json) as PdfExportRenderResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
