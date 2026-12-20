import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch5-runtime.ts";
import {
  mapPdfExportRow,
  type CreatePdfExportJobInput,
  type PdfaProfile,
  type PdfExportJobRecord,
  type PdfExportJobRow,
  type PdfExportJobStatus,
  type PdfExportRenderResult,
  type PdfRenderer,
} from "./r01_deterministic_pdf_branded_report_export_schema.ts";

export interface InsertPdfExportJobInput {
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

export interface ListPdfExportJobsResult {
  items: PdfExportJobRecord[];
  nextCursor: string | null;
}

export class PdfExportJobRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): PdfExportJobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_document_export_jobs_f24
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as PdfExportJobRow | undefined;
    return row ? mapPdfExportRow(row) : null;
  }

  public findById(tenantId: string, id: string): PdfExportJobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_document_export_jobs_f24
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as PdfExportJobRow | undefined;
    return row ? mapPdfExportRow(row) : null;
  }

  public listByTenant(
    tenantId: string,
    options?: { cursor?: string | null; limit?: number },
  ): ListPdfExportJobsResult {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 20)));
    const cursor = options?.cursor?.trim() || null;

    const rows = cursor
      ? (this.db
          .prepare(
            `SELECT * FROM advance_grok_document_export_jobs_f24
             WHERE tenant_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(
            tenantId,
            cursor.split("|")[0] ?? cursor,
            cursor.split("|")[0] ?? cursor,
            cursor.split("|")[1] ?? "",
            safeLimit + 1,
          ) as unknown as PdfExportJobRow[])
      : (this.db
          .prepare(
            `SELECT * FROM advance_grok_document_export_jobs_f24
             WHERE tenant_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(tenantId, safeLimit + 1) as unknown as PdfExportJobRow[]);

    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const items = pageRows.map((row) => mapPdfExportRow(row));
    const last = pageRows.length > 0 ? pageRows[pageRows.length - 1] : undefined;
    const nextCursor = hasMore && last ? `${last.created_at}|${last.id}` : null;

    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): PdfExportJobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_document_export_jobs_f24
         WHERE tenant_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as PdfExportJobRow[];
    return rows.map((row) => mapPdfExportRow(row));
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_document_export_jobs_f24
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  public insert(input: InsertPdfExportJobInput): PdfExportJobRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_document_export_jobs_f24 (
           id, tenant_id, idempotency_key, payload_hash, renderer, pdfa_profile,
           artifact_sha256, status, version, payload_json, result_json,
           prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.idempotencyKey,
        input.payloadHash,
        input.renderer,
        input.pdfaProfile,
        input.artifactSha256,
        input.status,
        input.version,
        JSON.stringify(input.payload),
        JSON.stringify(input.result),
        input.prevChecksum,
        input.auditChecksum,
        input.degradedFallbackUsed ? 1 : 0,
        input.createdAt,
        input.updatedAt,
      );

    const inserted = this.findById(input.tenantId, input.id);
    if (!inserted) {
      throw new Error("Failed to read back inserted PDF export job.");
    }
    return inserted;
  }

  public updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: PdfExportJobStatus,
    updatedAt: string,
  ): { ok: true; record: PdfExportJobRecord } | { ok: false; reason: "not_found" | "version_conflict" } {
    const existing = this.findById(tenantId, id);
    if (!existing) {
      return { ok: false, reason: "not_found" };
    }
    if (existing.version !== expectedVersion) {
      return { ok: false, reason: "version_conflict" };
    }

    const result = this.db
      .prepare(
        `UPDATE advance_grok_document_export_jobs_f24
         SET status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, updatedAt, tenantId, id, expectedVersion);

    if (Number(result.changes) === 0) {
      return { ok: false, reason: "version_conflict" };
    }

    const updated = this.findById(tenantId, id);
    if (!updated) {
      return { ok: false, reason: "not_found" };
    }
    return { ok: true, record: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_document_export_jobs_f24
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
