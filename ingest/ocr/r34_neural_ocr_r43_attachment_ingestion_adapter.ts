import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch6-runtime.ts";
import type {
  OcrEngineName,
  OcrJobRecord,
  OcrJobResult,
  OcrJobRow,
  OcrJobStatus,
} from "./r34_neural_ocr_r43_attachment_ingestion_schema.ts";

export interface ListByTenantResult {
  items: OcrJobRow[];
  nextCursor: string | null;
}

export interface OptimisticUpdateInput {
  tenantId: string;
  id: string;
  expectedVersion: number;
  status: OcrJobStatus;
  updatedAt: string;
  auditChecksum: string;
}

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ createdAt, id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      createdAt?: unknown;
      id?: unknown;
    };
    if (typeof parsed.createdAt === "string" && typeof parsed.id === "string") {
      return { createdAt: parsed.createdAt, id: parsed.id };
    }
    return null;
  } catch {
    return null;
  }
}

export function mapRowToRecord(row: OcrJobRow): OcrJobRecord {
  const result = JSON.parse(row.result_json) as OcrJobResult;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    filename: row.filename,
    mimeType: row.mime_type,
    engineSelected: row.engine_selected as OcrEngineName,
    confidence: Number(row.confidence),
    latencyPerPageMs: Number(row.latency_per_page_ms),
    pageCount: Number(row.page_count),
    status: row.status as OcrJobStatus,
    version: Number(row.version),
    result,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Real SQLite repository backed by advance_grok_ocr_extraction_jobs_f30. */
export class NeuralOcrRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): OcrJobRow | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_ocr_extraction_jobs_f30
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as OcrJobRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): OcrJobRow | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_ocr_extraction_jobs_f30
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as OcrJobRow | undefined;
    return row ?? null;
  }

  public listByTenant(tenantId: string, limit = 20, cursor?: string): ListByTenantResult {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const fetchSize = safeLimit + 1;
    const decoded = cursor ? decodeCursor(cursor) : null;

    const rows = decoded
      ? (this.db
          .prepare(
            `SELECT *
             FROM advance_grok_ocr_extraction_jobs_f30
             WHERE tenant_id = ?
               AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(tenantId, decoded.createdAt, decoded.createdAt, decoded.id, fetchSize) as unknown as OcrJobRow[])
      : (this.db
          .prepare(
            `SELECT *
             FROM advance_grok_ocr_extraction_jobs_f30
             WHERE tenant_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(tenantId, fetchSize) as unknown as OcrJobRow[]);

    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const tail = items[items.length - 1];
    const nextCursor = hasMore && tail ? encodeCursor(tail.created_at, tail.id) : null;
    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): OcrJobRow[] {
    return this.db
      .prepare(
        `SELECT *
         FROM advance_grok_ocr_extraction_jobs_f30
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as OcrJobRow[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_ocr_extraction_jobs_f30
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(row: OcrJobRow): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_ocr_extraction_jobs_f30 (
           id,
           tenant_id,
           idempotency_key,
           payload_hash,
           filename,
           mime_type,
           engine_selected,
           confidence,
           latency_per_page_ms,
           page_count,
           status,
           version,
           payload_json,
           result_json,
           prev_checksum,
           audit_checksum,
           degraded_fallback_used,
           created_at,
           updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.filename,
        row.mime_type,
        row.engine_selected,
        row.confidence,
        row.latency_per_page_ms,
        row.page_count,
        row.status,
        row.version,
        row.payload_json,
        row.result_json,
        row.prev_checksum,
        row.audit_checksum,
        row.degraded_fallback_used,
        row.created_at,
        row.updated_at,
      );
  }

  public updateWithOptimisticLock(input: OptimisticUpdateInput): OcrJobRow | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_ocr_extraction_jobs_f30
         SET status = ?,
             version = version + 1,
             audit_checksum = ?,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        input.status,
        input.auditChecksum,
        input.updatedAt,
        input.tenantId,
        input.id,
        input.expectedVersion,
      );
    if (Number(result.changes) === 0) {
      return null;
    }
    return this.findById(input.tenantId, input.id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_ocr_extraction_jobs_f30
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
