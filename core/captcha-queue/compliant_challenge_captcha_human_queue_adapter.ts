import type { DatabaseSync } from "node:sqlite";
import type { CaptchaHumanQueueRecord } from "./compliant_challenge_captcha_human_queue_schema.ts";

interface CaptchaHumanQueueRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  session_id: string;
  challenge_type: string;
  webrtc_room_id: string;
  handback_seconds: number;
  sla_alert_triggered: number;
  queue_receipt_hmac: string;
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

function mapRow(row: CaptchaHumanQueueRow): CaptchaHumanQueueRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    sessionId: row.session_id,
    challengeType: row.challenge_type,
    webrtcRoomId: row.webrtc_room_id,
    handbackSeconds: Number(row.handback_seconds),
    slaAlertTriggered: Boolean(row.sla_alert_triggered),
    queueReceiptHmac: row.queue_receipt_hmac,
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

export class CaptchaHumanQueueRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): CaptchaHumanQueueRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_captcha_human_queue_f74
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as unknown as CaptchaHumanQueueRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(tenantId: string, id: string): CaptchaHumanQueueRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_captcha_human_queue_f74
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as unknown as CaptchaHumanQueueRow | undefined;
    return row ? mapRow(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: CaptchaHumanQueueRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_captcha_human_queue_f74
               WHERE tenant_id = ? AND id < ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_captcha_human_queue_f74
               WHERE tenant_id = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as CaptchaHumanQueueRow[];

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    return {
      items: slice.map(mapRow),
      nextCursor: hasMore ? (slice[slice.length - 1]?.id ?? null) : null,
    };
  }

  listChronologicalByTenant(tenantId: string): CaptchaHumanQueueRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_captcha_human_queue_f74
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as CaptchaHumanQueueRow[];
    return rows.map(mapRow);
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_captcha_human_queue_f74
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? null;
  }

  insert(record: CaptchaHumanQueueRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_captcha_human_queue_f74 (
           id, tenant_id, idempotency_key, payload_hash, session_id, challenge_type,
           webrtc_room_id, handback_seconds, sla_alert_triggered, queue_receipt_hmac,
           status, version, payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.sessionId,
        record.challengeType,
        record.webrtcRoomId,
        record.handbackSeconds,
        record.slaAlertTriggered ? 1 : 0,
        record.queueReceiptHmac,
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
  ): CaptchaHumanQueueRecord | null {
    const res = this.db
      .prepare(
        `UPDATE advance_grok_captcha_human_queue_f74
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
        `DELETE FROM advance_grok_captcha_human_queue_f74
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
