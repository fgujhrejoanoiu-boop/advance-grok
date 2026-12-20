import type { DatabaseSync } from "node:sqlite";
import type { BrandedEmailDeliveryRecord } from "./r25_branded_email_edge_inbound_reply_pipe_schema.ts";

interface RawDeliveryRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  direction: string;
  from_address: string;
  to_address: string;
  subject: string;
  dkim_selector: string;
  dkim_signature: string;
  mta_sts_mode: string;
  reply_token_hash: string;
  enqueue_ms: number;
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

function mapRow(row: RawDeliveryRow): BrandedEmailDeliveryRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    direction: row.direction === "inbound" ? "inbound" : "outbound",
    fromAddress: row.from_address,
    toAddress: row.to_address,
    subject: row.subject,
    dkimSelector: row.dkim_selector,
    dkimSignature: row.dkim_signature,
    mtaStsMode: row.mta_sts_mode,
    replyTokenHash: row.reply_token_hash,
    enqueueMs: row.enqueue_ms,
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

export class BrandedEmailEdgeRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): BrandedEmailDeliveryRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_comms_delivery_log_f26
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as RawDeliveryRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(tenantId: string, id: string): BrandedEmailDeliveryRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_comms_delivery_log_f26
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as RawDeliveryRow | undefined;
    return row ? mapRow(row) : null;
  }

  findByReplyTokenHash(tenantId: string, replyTokenHash: string): BrandedEmailDeliveryRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_comms_delivery_log_f26
         WHERE tenant_id = ? AND reply_token_hash = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(tenantId, replyTokenHash) as RawDeliveryRow | undefined;
    return row ? mapRow(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: BrandedEmailDeliveryRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = (cursor
      ? this.db
          .prepare(
            `SELECT * FROM advance_grok_comms_delivery_log_f26
             WHERE tenant_id = ? AND created_at < ?
             ORDER BY created_at DESC, id DESC LIMIT ?`,
          )
          .all(tenantId, cursor, safeLimit + 1)
      : this.db
          .prepare(
            `SELECT * FROM advance_grok_comms_delivery_log_f26
             WHERE tenant_id = ?
             ORDER BY created_at DESC, id DESC LIMIT ?`,
          )
          .all(tenantId, safeLimit + 1)) as unknown as RawDeliveryRow[];

    const hasMore = rows.length > safeLimit;
    const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
    const items = sliced.map(mapRow);
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].createdAt : null;
    return { items, nextCursor };
  }

  listAllForAudit(tenantId: string): BrandedEmailDeliveryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_comms_delivery_log_f26
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as RawDeliveryRow[];
    return rows.map(mapRow);
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_comms_delivery_log_f26
         WHERE tenant_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : null;
  }

  insert(record: BrandedEmailDeliveryRecord): BrandedEmailDeliveryRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_comms_delivery_log_f26 (
           id, tenant_id, idempotency_key, payload_hash, direction, from_address, to_address,
           subject, dkim_selector, dkim_signature, mta_sts_mode, reply_token_hash, enqueue_ms,
           status, version, payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.direction,
        record.fromAddress,
        record.toAddress,
        record.subject,
        record.dkimSelector,
        record.dkimSignature,
        record.mtaStsMode,
        record.replyTokenHash,
        record.enqueueMs,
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
    return record;
  }

  updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    updatedAt: string,
  ): BrandedEmailDeliveryRecord | null {
    const res = this.db
      .prepare(
        `UPDATE advance_grok_comms_delivery_log_f26
         SET status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, updatedAt, tenantId, id, expectedVersion);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(tenantId, id);
  }

  deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_comms_delivery_log_f26
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
