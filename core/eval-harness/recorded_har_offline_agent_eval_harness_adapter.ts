import type { DatabaseSync } from "node:sqlite";
import type { HarEvalHarnessRecord } from "./recorded_har_offline_agent_eval_harness_schema.ts";

interface HarEvalRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  suite_name: string;
  task_count: number;
  pass_rate_pct: number;
  duration_seconds: number;
  frozen_clock_iso: string;
  eval_receipt_hmac: string;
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

function rowToRecord(row: HarEvalRow): HarEvalHarnessRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    suiteName: row.suite_name,
    taskCount: row.task_count,
    passRatePct: row.pass_rate_pct,
    durationSeconds: row.duration_seconds,
    frozenClockIso: row.frozen_clock_iso,
    evalReceiptHmac: row.eval_receipt_hmac,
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

export class HarEvalHarnessRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): HarEvalHarnessRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_har_eval_harness_f77
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as HarEvalRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  findById(tenantId: string, id: string): HarEvalHarnessRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_har_eval_harness_f77
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as HarEvalRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit = 20,
    cursor?: string,
  ): { items: HarEvalHarnessRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(100, limit));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_har_eval_harness_f77
               WHERE tenant_id = ? AND id < ?
               ORDER BY rowid DESC
               LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_har_eval_harness_f77
               WHERE tenant_id = ?
               ORDER BY rowid DESC
               LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as HarEvalRow[];

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    return {
      items: slice.map(rowToRecord),
      nextCursor: hasMore && slice.length > 0 ? slice[slice.length - 1].id : null,
    };
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_har_eval_harness_f77
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : null;
  }

  listAllChronological(tenantId: string): HarEvalHarnessRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_har_eval_harness_f77
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as HarEvalRow[];
    return rows.map(rowToRecord);
  }

  insert(record: HarEvalHarnessRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_har_eval_harness_f77 (
          id, tenant_id, idempotency_key, payload_hash, suite_name, task_count,
          pass_rate_pct, duration_seconds, frozen_clock_iso, eval_receipt_hmac,
          status, version, payload_json, result_json, prev_checksum, audit_checksum,
          degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.suiteName,
        record.taskCount,
        record.passRatePct,
        record.durationSeconds,
        record.frozenClockIso,
        record.evalReceiptHmac,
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

  updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    updates: {
      status: string;
      result: Record<string, unknown>;
      updatedAt: string;
    },
  ): HarEvalHarnessRecord | null {
    const info = this.db
      .prepare(
        `UPDATE advance_grok_har_eval_harness_f77
         SET status = ?, result_json = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        updates.status,
        JSON.stringify(updates.result),
        updates.updatedAt,
        tenantId,
        id,
        expectedVersion,
      );
    if (info.changes === 0) return null;
    return this.findById(tenantId, id);
  }

  deleteById(tenantId: string, id: string): boolean {
    const info = this.db
      .prepare(
        `DELETE FROM advance_grok_har_eval_harness_f77
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return info.changes > 0;
  }
}
