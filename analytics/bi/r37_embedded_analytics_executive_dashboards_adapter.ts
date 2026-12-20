import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch5-runtime.ts";
import type {
  ReportScheduleRecord,
  ReportScheduleResult,
  ReportScheduleRow,
  ScheduleStatus,
} from "./r37_embedded_analytics_executive_dashboards_schema.ts";

export interface InsertReportScheduleParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  dashboardId: string;
  scheduleCron: string;
  keyId: string;
  status: ScheduleStatus;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ListReportSchedulesOptions {
  cursor?: string;
  limit?: number;
}

export interface ListReportSchedulesResult {
  items: ReportScheduleRecord[];
  nextCursor: string | null;
}

function mapRow(row: ReportScheduleRow): ReportScheduleRecord {
  const status: ScheduleStatus =
    row.status === "paused" || row.status === "archived" ? row.status : "active";
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    dashboardId: row.dashboard_id,
    scheduleCron: row.schedule_cron,
    keyId: row.key_id,
    status,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    result: JSON.parse(row.result_json) as ReportScheduleResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class EmbeddedAnalyticsRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): ReportScheduleRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, dashboard_id, schedule_cron,
                key_id, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_report_schedules_f23
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as ReportScheduleRow | undefined;
    return row ? mapRow(row) : null;
  }

  public findById(tenantId: string, id: string): ReportScheduleRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, dashboard_id, schedule_cron,
                key_id, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_report_schedules_f23
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as ReportScheduleRow | undefined;
    return row ? mapRow(row) : null;
  }

  public listByTenant(
    tenantId: string,
    options?: ListReportSchedulesOptions,
  ): ListReportSchedulesResult {
    const rawLimit = options?.limit ?? 20;
    const limit = Math.max(1, Math.min(100, Math.trunc(rawLimit)));
    const fetchCount = limit + 1;
    const cursor = options?.cursor?.trim();

    let rows: ReportScheduleRow[];
    if (cursor && cursor.length > 0) {
      const separatorIdx = cursor.indexOf("|");
      if (separatorIdx > 0) {
        const cursorCreatedAt = cursor.slice(0, separatorIdx);
        const cursorId = cursor.slice(separatorIdx + 1);
        rows = this.db
          .prepare(
            `SELECT id, tenant_id, idempotency_key, payload_hash, dashboard_id, schedule_cron,
                    key_id, status, version, payload_json, result_json, prev_checksum,
                    audit_checksum, degraded_fallback_used, created_at, updated_at
             FROM advance_grok_report_schedules_f23
             WHERE tenant_id = ?
               AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(tenantId, cursorCreatedAt, cursorCreatedAt, cursorId, fetchCount) as unknown as ReportScheduleRow[];
      } else {
        rows = this.db
          .prepare(
            `SELECT id, tenant_id, idempotency_key, payload_hash, dashboard_id, schedule_cron,
                    key_id, status, version, payload_json, result_json, prev_checksum,
                    audit_checksum, degraded_fallback_used, created_at, updated_at
             FROM advance_grok_report_schedules_f23
             WHERE tenant_id = ? AND id < ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(tenantId, cursor, fetchCount) as unknown as ReportScheduleRow[];
      }
    } else {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, dashboard_id, schedule_cron,
                  key_id, status, version, payload_json, result_json, prev_checksum,
                  audit_checksum, degraded_fallback_used, created_at, updated_at
           FROM advance_grok_report_schedules_f23
           WHERE tenant_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, fetchCount) as unknown as ReportScheduleRow[];
    }

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map(mapRow);
    const last = sliced.at(-1);
    const nextCursor = hasMore && last ? `${last.created_at}|${last.id}` : null;

    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): ReportScheduleRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, dashboard_id, schedule_cron,
                key_id, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_report_schedules_f23
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as ReportScheduleRow[];
    return rows.map(mapRow);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_report_schedules_f23
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  public insert(params: InsertReportScheduleParams): ReportScheduleRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_report_schedules_f23 (
           id, tenant_id, idempotency_key, payload_hash, dashboard_id, schedule_cron,
           key_id, status, version, payload_json, result_json, prev_checksum,
           audit_checksum, degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.tenantId,
        params.idempotencyKey,
        params.payloadHash,
        params.dashboardId,
        params.scheduleCron,
        params.keyId,
        params.status,
        params.version,
        params.payloadJson,
        params.resultJson,
        params.prevChecksum,
        params.auditChecksum,
        params.degradedFallbackUsed ? 1 : 0,
        params.createdAt,
        params.updatedAt,
      );

    const created = this.findById(params.tenantId, params.id);
    if (!created) {
      throw new Error(`Failed to read back inserted schedule ${params.id}`);
    }
    return created;
  }

  public updateWithOptimisticLock(params: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    status: ScheduleStatus;
    scheduleCron?: string;
    updatedAt: string;
  }): ReportScheduleRecord | null {
    const existing = this.findById(params.tenantId, params.id);
    if (!existing) {
      return null;
    }
    const nextCron = params.scheduleCron ?? existing.scheduleCron;
    const outcome = this.db
      .prepare(
        `UPDATE advance_grok_report_schedules_f23
         SET status = ?, schedule_cron = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        params.status,
        nextCron,
        params.updatedAt,
        params.tenantId,
        params.id,
        params.expectedVersion,
      );

    if (Number(outcome.changes) === 0) {
      return null;
    }
    return this.findById(params.tenantId, params.id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const outcome = this.db
      .prepare(
        `DELETE FROM advance_grok_report_schedules_f23
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(outcome.changes) > 0;
  }
}
