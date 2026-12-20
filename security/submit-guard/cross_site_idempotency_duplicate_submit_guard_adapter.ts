import type { DatabaseSync } from "node:sqlite";
import type { CrossSiteIdempotencyRecord } from "./cross_site_idempotency_duplicate_submit_guard_schema.ts";

interface CrossSiteIdempotencyRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  target_origin: string;
  action_hash: string;
  duplicate_blocked: number;
  hitl_f46_paused: number;
  confirmation_verified: number;
  guard_receipt_hmac: string;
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

function mapRow(row: CrossSiteIdempotencyRow): CrossSiteIdempotencyRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    targetOrigin: row.target_origin,
    actionHash: row.action_hash,
    duplicateBlocked: Boolean(row.duplicate_blocked),
    hitlF46Paused: Boolean(row.hitl_f46_paused),
    confirmationVerified: Boolean(row.confirmation_verified),
    guardReceiptHmac: row.guard_receipt_hmac,
    status: row.status,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    result: JSON.parse(row.result_json) as Record<string, unknown>,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Boolean(row.degraded_fallback_used),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class CrossSiteIdempotencyRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): CrossSiteIdempotencyRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_cross_site_idempotency_f69
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as unknown as CrossSiteIdempotencyRow | undefined;
    return row ? mapRow(row) : null;
  }

  findByActionHash(
    tenantId: string,
    targetOrigin: string,
    actionHash: string,
  ): CrossSiteIdempotencyRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_cross_site_idempotency_f69
         WHERE tenant_id = ? AND target_origin = ? AND action_hash = ?
         ORDER BY rowid ASC
         LIMIT 1`,
      )
      .get(tenantId, targetOrigin, actionHash) as unknown as CrossSiteIdempotencyRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(tenantId: string, id: string): CrossSiteIdempotencyRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_cross_site_idempotency_f69
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as unknown as CrossSiteIdempotencyRow | undefined;
    return row ? mapRow(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: CrossSiteIdempotencyRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_cross_site_idempotency_f69
               WHERE tenant_id = ? AND id < ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_cross_site_idempotency_f69
               WHERE tenant_id = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as CrossSiteIdempotencyRow[];

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    return {
      items: slice.map(mapRow),
      nextCursor: hasMore ? (slice[slice.length - 1]?.id ?? null) : null,
    };
  }

  listChronologicalByTenant(tenantId: string): CrossSiteIdempotencyRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_cross_site_idempotency_f69
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as CrossSiteIdempotencyRow[];
    return rows.map(mapRow);
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_cross_site_idempotency_f69
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? null;
  }

  insert(record: CrossSiteIdempotencyRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_cross_site_idempotency_f69 (
           id, tenant_id, idempotency_key, payload_hash, target_origin, action_hash,
           duplicate_blocked, hitl_f46_paused, confirmation_verified, guard_receipt_hmac,
           status, version, payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.targetOrigin,
        record.actionHash,
        record.duplicateBlocked ? 1 : 0,
        record.hitlF46Paused ? 1 : 0,
        record.confirmationVerified ? 1 : 0,
        record.guardReceiptHmac,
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

  updateStatusWithVersion(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    result: Record<string, unknown>,
    updatedAt: string,
  ): CrossSiteIdempotencyRecord | null {
    const res = this.db
      .prepare(
        `UPDATE advance_grok_cross_site_idempotency_f69
         SET status = ?, result_json = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, JSON.stringify(result), updatedAt, tenantId, id, expectedVersion);
    if (res.changes === 0) return null;
    return this.findById(tenantId, id);
  }

  deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_cross_site_idempotency_f69
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
