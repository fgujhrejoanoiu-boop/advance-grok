import type { DatabaseSync } from "node:sqlite";
import type { ShadowDomBridgeRecord } from "./shadow_dom_iframe_canvas_pdf_bridge_schema.ts";

interface ShadowDomBridgeRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  erp_origin: string;
  frames_pierced: number;
  canvas_crops_count: number;
  resolve_success_rate: number;
  bridge_receipt_hmac: string;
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

function mapRow(row: ShadowDomBridgeRow): ShadowDomBridgeRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    erpOrigin: row.erp_origin,
    framesPierced: row.frames_pierced,
    canvasCropsCount: row.canvas_crops_count,
    resolveSuccessRate: row.resolve_success_rate,
    bridgeReceiptHmac: row.bridge_receipt_hmac,
    status: row.status,
    version: row.version,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    result: JSON.parse(row.result_json) as Record<string, unknown>,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ShadowDomBridgeRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): ShadowDomBridgeRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_shadow_dom_bridges_f54
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as ShadowDomBridgeRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(tenantId: string, id: string): ShadowDomBridgeRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_shadow_dom_bridges_f54
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as ShadowDomBridgeRow | undefined;
    return row ? mapRow(row) : null;
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_shadow_dom_bridges_f54
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : null;
  }

  insert(record: ShadowDomBridgeRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_shadow_dom_bridges_f54 (
          id, tenant_id, idempotency_key, payload_hash, erp_origin,
          frames_pierced, canvas_crops_count, resolve_success_rate,
          bridge_receipt_hmac, status, version, payload_json, result_json,
          prev_checksum, audit_checksum, degraded_fallback_used,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.erpOrigin,
        record.framesPierced,
        record.canvasCropsCount,
        record.resolveSuccessRate,
        record.bridgeReceiptHmac,
        record.status,
        record.version,
        JSON.stringify(record.payload),
        JSON.stringify(record.result),
        record.prevChecksum,
        record.auditChecksum,
        record.degradedFallbackUsed ? 1 : 0,
        record.createdAt,
        record.updatedAt,
      );
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: ShadowDomBridgeRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = cursor
      ? (this.db
          .prepare(
            `SELECT * FROM advance_grok_shadow_dom_bridges_f54
             WHERE tenant_id = ? AND id < ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(tenantId, cursor, safeLimit + 1) as unknown as ShadowDomBridgeRow[])
      : (this.db
          .prepare(
            `SELECT * FROM advance_grok_shadow_dom_bridges_f54
             WHERE tenant_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(tenantId, safeLimit + 1) as unknown as ShadowDomBridgeRow[]);

    const hasMore = rows.length > safeLimit;
    const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
    const items = sliced.map(mapRow);
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].id : null;
    return { items, nextCursor };
  }

  listChronologicalByTenant(tenantId: string): ShadowDomBridgeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_shadow_dom_bridges_f54
         WHERE tenant_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as ShadowDomBridgeRow[];
    return rows.map(mapRow);
  }

  updateStatusWithVersion(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    result: Record<string, unknown>,
    updatedAt: string,
  ): ShadowDomBridgeRecord | null {
    const res = this.db
      .prepare(
        `UPDATE advance_grok_shadow_dom_bridges_f54
         SET status = ?, version = version + 1, result_json = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, JSON.stringify(result), updatedAt, tenantId, id, expectedVersion);
    if (res.changes === 0) return null;
    return this.findById(tenantId, id);
  }

  deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_shadow_dom_bridges_f54
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return res.changes > 0;
  }
}
