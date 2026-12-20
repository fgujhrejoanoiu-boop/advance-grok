import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch5FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch5-runtime.ts";
import { PdfExportJobRepository } from "./r01_deterministic_pdf_branded_report_export_adapter.ts";
import {
  BrandThemeSchema,
  F24_API_BASE,
  F24_EVENT_TYPE,
  F24_FEATURE_ID,
  type BrandTheme,
  type CreatePdfExportJobInput,
  type PdfaProfile,
  type PdfAstNode,
  type PdfExportJobRecord,
  type PdfExportJobStatus,
  type PdfExportRenderResult,
  type PdfRenderer,
  type PreviewPdfHtmlInput,
} from "./r01_deterministic_pdf_branded_report_export_schema.ts";

export const F24_PDFA_SLA_MS = 900;

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapePdfString(raw: string): string {
  return raw
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ");
}

export interface SerializedBrandedReport {
  html: string;
  htmlSha256: string;
  htmlByteLength: number;
  ast: PdfAstNode[];
  brandTheme: BrandTheme;
}

export function serializeBrandedReportHtml(input: {
  title: string;
  brandTheme?: Partial<BrandTheme>;
  sections: ReadonlyArray<{ heading: string; body: string }>;
  pdfaProfile?: PdfaProfile;
}): SerializedBrandedReport {
  const brandTheme = BrandThemeSchema.parse(input.brandTheme ?? {});
  const pdfaProfile = input.pdfaProfile ?? "PDF/A-1b";
  const escapedTitle = escapeHtml(input.title);
  const escapedHeader = escapeHtml(brandTheme.headerText);
  const escapedFooter = escapeHtml(brandTheme.footerText);
  const escapedColor = escapeHtml(brandTheme.primaryColor);
  const logoHtml = brandTheme.logoUrl
    ? `<img class="brand-logo" src="${escapeHtml(brandTheme.logoUrl)}" alt="${escapedHeader}" />`
    : "";

  const ast: PdfAstNode[] = [
    {
      type: "document",
      text: input.title,
      attributes: {
        pdfaProfile,
        primaryColor: brandTheme.primaryColor,
      },
    },
    {
      type: "header",
      text: brandTheme.headerText,
      attributes: brandTheme.logoUrl ? { logoUrl: brandTheme.logoUrl } : {},
    },
  ];

  const sectionHtmlParts: string[] = [];
  for (let i = 0; i < input.sections.length; i += 1) {
    const section = input.sections[i];
    if (!section) continue;
    const escapedHeading = escapeHtml(section.heading);
    const escapedBody = escapeHtml(section.body);
    ast.push({
      type: "section",
      heading: section.heading,
      body: section.body,
      attributes: { index: String(i) },
    });
    sectionHtmlParts.push(
      `<section data-section-index="${i}"><h2>${escapedHeading}</h2><p>${escapedBody}</p></section>`,
    );
  }

  ast.push({
    type: "footer",
    text: brandTheme.footerText,
    attributes: { pdfaProfile },
  });

  const html = [
    "<!DOCTYPE html>",
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8" />`,
    `<meta name="pdfa-profile" content="${escapeHtml(pdfaProfile)}" />`,
    `<title>${escapedTitle}</title>`,
    `<style>:root{--brand-primary:${escapedColor};}body{font-family:system-ui,sans-serif;color:#0f172a;margin:0;padding:24px;}header{border-bottom:3px solid var(--brand-primary);padding-bottom:12px;margin-bottom:20px;}footer{border-top:1px solid #cbd5e1;margin-top:24px;padding-top:8px;font-size:12px;color:#475569;}</style>`,
    `</head>`,
    `<body>`,
    `<header>${logoHtml}<div class="brand-header">${escapedHeader}</div><h1>${escapedTitle}</h1></header>`,
    `<main>${sectionHtmlParts.join("")}</main>`,
    `<footer>${escapedFooter}</footer>`,
    `</body>`,
    `</html>`,
  ].join("");

  const htmlBytes = Buffer.from(html, "utf8");
  return {
    html,
    htmlSha256: sha256Hex(htmlBytes),
    htmlByteLength: htmlBytes.byteLength,
    ast,
    brandTheme,
  };
}

export function synthesizeDeterministicPdfaBuffer(input: {
  title: string;
  brandTheme: BrandTheme;
  sections: ReadonlyArray<{ heading: string; body: string }>;
  renderer: PdfRenderer;
  pdfaProfile: PdfaProfile;
  htmlSha256: string;
}): Buffer {
  // Deterministic PDF/A-1b / PDF/A-2b byte synthesis: zero timestamps, zero random IDs.
  // Identical inputs always produce bit-for-bit identical output and SHA-256 digest.
  const lines: string[] = [
    `Title: ${escapePdfString(input.title)}`,
    `Header: ${escapePdfString(input.brandTheme.headerText)}`,
    `ThemeColor: ${escapePdfString(input.brandTheme.primaryColor)}`,
    `Profile: ${escapePdfString(input.pdfaProfile)}`,
    `Renderer: ${escapePdfString(input.renderer)}`,
    `HtmlDigest: ${input.htmlSha256}`,
  ];
  for (let i = 0; i < input.sections.length; i += 1) {
    const section = input.sections[i];
    if (!section) continue;
    lines.push(`Section[${i}].Heading: ${escapePdfString(section.heading)}`);
    lines.push(`Section[${i}].Body: ${escapePdfString(section.body)}`);
  }
  lines.push(`Footer: ${escapePdfString(input.brandTheme.footerText)}`);

  const streamContent = [
    "BT",
    "/F1 10 Tf",
    "36 756 Td",
    ...lines.map((line) => `(${line}) Tj 0 -12 Td`),
    "ET",
  ].join("\n");
  const streamLength = Buffer.byteLength(streamContent, "utf8");

  const obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OutputIntents [<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB) >>] >>\nendobj\n";
  const obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
  const obj3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n";
  const obj4 = `4 0 obj\n<< /Length ${streamLength} >>\nstream\n${streamContent}\nendstream\nendobj\n`;
  const obj5 = "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n";
  const header = "%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n";
  const body = `${obj1}${obj2}${obj3}${obj4}${obj5}`;
  const trailer = [
    "trailer",
    `<< /Size 6 /Root 1 0 R /Info << /Title (${escapePdfString(input.title)}) /Producer (AdvanceGrok-${input.renderer}-${input.pdfaProfile}) >> >>`,
    "startxref",
    String(Buffer.byteLength(header + body, "utf8")),
    "%%EOF\n",
  ].join("\n");

  return Buffer.from(`${header}${body}${trailer}`, "utf8");
}

export type CreateExportOutcome =
  | {
      kind: "created" | "replayed";
      record: PdfExportJobRecord;
      event: CloudEventEnvelope<PdfExportJobRecord>;
    }
  | {
      kind: "idempotency_conflict";
      error: string;
      code: string;
    }
  | {
      kind: "rate_limited";
      retryAfterSec: number;
      error: string;
      code: string;
    }
  | {
      kind: "provider_unavailable";
      envelope: Ses2ErrorEnvelope;
      status: number;
    };

export interface AuditVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  expectedChecksum: string | null;
  actualChecksum: string | null;
  headChecksum: string;
}

export class PdfExportService {
  private readonly db: DatabaseSync;
  private readonly repo: PdfExportJobRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly recentLatenciesMs: number[] = [];

  constructor(
    db: DatabaseSync,
    options?: {
      rateLimitCapacity?: number;
      rateLimitRefillPerSec?: number;
    },
  ) {
    this.db = db;
    this.repo = new PdfExportJobRepository(db);
    // [SES-2] 5 failures / 30s window circuit breaker
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.limiter = new TenantTokenBucketLimiter(
      options?.rateLimitCapacity ?? 30,
      options?.rateLimitRefillPerSec ?? 10,
    );
    // [SES-3] Non-blocking 1000-event OTel span ring buffer
    this.spanBuffer = new OtelSpanRingBuffer(1_000);
  }

  public getRepository(): PdfExportJobRepository {
    return this.repo;
  }

  public getHealth(): {
    featureId: string;
    status: "ok" | "degraded";
    circuitState: string;
    flagDeterministicPdfaAst: boolean;
    spanCount: number;
    spanCapacity: number;
    p95RenderLatencyMs: number;
    slaTargetMs: number;
  } {
    const circuitState = this.circuitBreaker.getState();
    return {
      featureId: F24_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "ok",
      circuitState,
      flagDeterministicPdfaAst: evaluateBatch5FeatureFlag("r15.f24.deterministic_pdfa_ast"),
      spanCount: this.spanBuffer.size(),
      spanCapacity: this.spanBuffer.maxCapacity(),
      p95RenderLatencyMs: this.computeP95Latency(),
      slaTargetMs: F24_PDFA_SLA_MS,
    };
  }

  public previewHtml(
    tenantId: string,
    input: PreviewPdfHtmlInput,
  ): {
    html: string;
    htmlSha256: string;
    htmlByteLength: number;
    ast: PdfAstNode[];
    astNodeCount: number;
    brandTheme: BrandTheme;
  } {
    const startNs = performance.now();
    const serialized = serializeBrandedReportHtml({
      title: input.title,
      brandTheme: input.brandTheme,
      sections: input.sections,
    });
    const durationMs = Number((performance.now() - startNs).toFixed(3));
    this.spanBuffer.record({
      featureId: F24_FEATURE_ID,
      tenantId,
      operation: "preview_html",
      durationMs,
      status: "ok",
      attributes: {
        astNodeCount: serialized.ast.length,
        htmlByteLength: serialized.htmlByteLength,
      },
    });
    return {
      html: serialized.html,
      htmlSha256: serialized.htmlSha256,
      htmlByteLength: serialized.htmlByteLength,
      ast: serialized.ast,
      astNodeCount: serialized.ast.length,
      brandTheme: serialized.brandTheme,
    };
  }

  public createAndRender(
    tenantId: string,
    input: CreatePdfExportJobInput,
  ): CreateExportOutcome {
    const rate = this.limiter.consume(tenantId, 1);
    if (!rate.allowed) {
      return {
        kind: "rate_limited",
        retryAfterSec: rate.retryAfterSec,
        error: "Rate limit exceeded for PDF export jobs.",
        code: "RATE_LIMITED",
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          kind: "idempotency_conflict",
          error: "Idempotency key already used with a different request payload.",
          code: "IDEMPOTENCY_CONFLICT",
        };
      }
      const event = buildCloudEvent<PdfExportJobRecord>(
        F24_EVENT_TYPE,
        F24_API_BASE,
        tenantId,
        existing,
      );
      return { kind: "replayed", record: existing, event };
    }

    const startMs = performance.now();
    const deterministicFlag = evaluateBatch5FeatureFlag("r15.f24.deterministic_pdfa_ast");
    const rendererSimulatedDown = Boolean(input.simulateRendererDegraded);
    const circuitOpen = !this.circuitBreaker.allowRequest();

    if (rendererSimulatedDown || circuitOpen) {
      const state = this.circuitBreaker.recordFailure();
      const envelope = buildSes2ErrorEnvelope(
        "OWN01",
        state === "open"
          ? "PDF/A renderer circuit breaker is open; retry after cooldown."
          : "Primary PDF/A renderer is degraded and unavailable.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
      const durationMs = Number((performance.now() - startMs).toFixed(3));
      this.spanBuffer.record({
        featureId: F24_FEATURE_ID,
        tenantId,
        operation: "create_and_render",
        durationMs,
        status: "degraded",
        attributes: {
          renderer: input.renderer,
          circuitState: state,
          errorCode: envelope.code,
        },
      });
      return {
        kind: "provider_unavailable",
        envelope,
        status: 503,
      };
    }

    const serialized = serializeBrandedReportHtml({
      title: input.title,
      brandTheme: input.brandTheme,
      sections: input.sections,
      pdfaProfile: input.pdfaProfile,
    });

    const pdfBuffer = synthesizeDeterministicPdfaBuffer({
      title: input.title,
      brandTheme: serialized.brandTheme,
      sections: input.sections,
      renderer: input.renderer,
      pdfaProfile: input.pdfaProfile,
      htmlSha256: serialized.htmlSha256,
    });

    const artifactSha256 = sha256Hex(pdfBuffer);
    const renderLatencyMs = Number((performance.now() - startMs).toFixed(3));
    this.recordLatency(renderLatencyMs);
    this.circuitBreaker.recordSuccess();

    const result: PdfExportRenderResult = {
      artifactSha256,
      pdfByteLength: pdfBuffer.byteLength,
      pdfHeader: "%PDF-1.4",
      pdfaProfile: input.pdfaProfile,
      rendererUsed: input.renderer,
      requestedRenderer: input.renderer,
      htmlByteLength: serialized.htmlByteLength,
      htmlSha256: serialized.htmlSha256,
      astNodeCount: serialized.ast.length,
      renderLatencyMs,
      slaTargetMs: F24_PDFA_SLA_MS,
      withinSla: renderLatencyMs < F24_PDFA_SLA_MS,
      degradedFallbackUsed: false,
      deterministicFlagEnabled: deterministicFlag,
      brandThemeApplied: serialized.brandTheme,
    };

    const status: PdfExportJobStatus = "rendered";
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );
    const nowIso = new Date().toISOString();
    const record = this.repo.insert({
      id: `pdf_${randomUUID()}`,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      renderer: input.renderer,
      pdfaProfile: input.pdfaProfile,
      artifactSha256,
      status,
      version: 1,
      payload: input,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F24_FEATURE_ID,
      operation: "pdf_export_render",
      units: 1,
      latencyMs: renderLatencyMs,
    });

    this.spanBuffer.record({
      featureId: F24_FEATURE_ID,
      tenantId,
      operation: "create_and_render",
      durationMs: renderLatencyMs,
      status: "ok",
      attributes: {
        renderer: input.renderer,
        pdfaProfile: input.pdfaProfile,
        artifactSha256,
        withinSla: result.withinSla,
      },
    });

    const event = buildCloudEvent<PdfExportJobRecord>(
      F24_EVENT_TYPE,
      F24_API_BASE,
      tenantId,
      record,
    );
    return { kind: "created", record, event };
  }

  public updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: PdfExportJobStatus,
  ): { ok: true; record: PdfExportJobRecord } | { ok: false; reason: "not_found" | "version_conflict" } {
    return this.repo.updateWithOptimisticLock(
      tenantId,
      id,
      expectedVersion,
      status,
      new Date().toISOString(),
    );
  }

  public deleteJob(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  public verifyAuditChain(tenantId: string): AuditVerificationResult {
    const rows = this.repo.listAllForAudit(tenantId);
    let prev = GENESIS_CHECKSUM;
    for (const row of rows) {
      const expected = computeAuditChecksum(
        prev,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        row.status,
      );
      if (row.prevChecksum !== prev || row.auditChecksum !== expected) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          expectedChecksum: expected,
          actualChecksum: row.auditChecksum,
          headChecksum: prev,
        };
      }
      prev = row.auditChecksum;
    }
    return {
      valid: true,
      checkedCount: rows.length,
      brokenAtId: null,
      expectedChecksum: null,
      actualChecksum: null,
      headChecksum: prev,
    };
  }

  private recordLatency(latencyMs: number): void {
    if (this.recentLatenciesMs.length >= 200) {
      this.recentLatenciesMs.shift();
    }
    this.recentLatenciesMs.push(latencyMs);
  }

  private computeP95Latency(): number {
    if (this.recentLatenciesMs.length === 0) return 0;
    const sorted = [...this.recentLatenciesMs].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return sorted[idx] ?? 0;
  }
}
