import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch3-runtime.ts";

export interface TelemetryEventRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  event_category: string;
  span_name: string;
  error_code: string;
  usage_units: number;
  latency_ms: number;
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

export interface TelemetrySpanRow {
  span_id: string;
  event_id: string;
  tenant_id: string;
  operation: string;
  duration_ms: number;
  error_fingerprint: string;
  created_at: string;
}

export class TelemetryMeteringRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): TelemetryEventRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_telemetry_events_f11
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as TelemetryEventRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): TelemetryEventRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_telemetry_events_f11
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as TelemetryEventRow | undefined;
    return row ?? null;
  }

  public listByTenant(tenantId: string, limit = 50): TelemetryEventRow[] {
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_telemetry_events_f11
         WHERE tenant_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(tenantId, limit) as unknown as TelemetryEventRow[];
  }

  public listSpansForEvent(tenantId: string, eventId: string): TelemetrySpanRow[] {
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_telemetry_spans_f11
         WHERE tenant_id = ? AND event_id = ?
         ORDER BY created_at ASC`,
      )
      .all(tenantId, eventId) as unknown as TelemetrySpanRow[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_telemetry_events_f11
         WHERE tenant_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insertWithSpans(row: TelemetryEventRow, spans: readonly TelemetrySpanRow[]): void {
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO advance_grok_telemetry_events_f11 (
            id, tenant_id, idempotency_key, payload_hash, event_category, span_name,
            error_code, usage_units, latency_ms, status, version, payload_json,
            result_json, prev_checksum, audit_checksum, degraded_fallback_used,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.id,
          row.tenant_id,
          row.idempotency_key,
          row.payload_hash,
          row.event_category,
          row.span_name,
          row.error_code,
          row.usage_units,
          row.latency_ms,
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

      const spanStmt = this.db.prepare(
        `INSERT INTO advance_grok_telemetry_spans_f11 (
          span_id, event_id, tenant_id, operation, duration_ms, error_fingerprint, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const s of spans) {
        spanStmt.run(
          s.span_id,
          s.event_id,
          s.tenant_id,
          s.operation,
          s.duration_ms,
          s.error_fingerprint,
          s.created_at,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: { status: string; resultJson: string; auditChecksum: string; updatedAt: string },
  ): { outcome: "updated"; row: TelemetryEventRow } | { outcome: "not_found" | "conflict" } {
    const existing = this.findById(tenantId, id);
    if (!existing) return { outcome: "not_found" };
    if (existing.version !== expectedVersion) return { outcome: "conflict" };

    const result = this.db
      .prepare(
        `UPDATE advance_grok_telemetry_events_f11
         SET status = ?, result_json = ?, audit_checksum = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        patch.status,
        patch.resultJson,
        patch.auditChecksum,
        patch.updatedAt,
        tenantId,
        id,
        expectedVersion,
      );

    if (Number(result.changes) === 0) return { outcome: "conflict" };
    const updated = this.findById(tenantId, id);
    if (!updated) return { outcome: "not_found" };
    return { outcome: "updated", row: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_telemetry_events_f11
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
