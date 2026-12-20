import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch7-runtime.ts";
import type { PwaSyncRecord, PwaSyncStatus } from "./offline_first_responsive_pwa_push_alerts_schema.ts";

interface RawPwaSyncRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  device_id: string;
  sync_cursor: number;
  lighthouse_pwa_score: number;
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

function mapRow(row: RawPwaSyncRow): PwaSyncRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    deviceId: row.device_id,
    syncCursor: Number(row.sync_cursor),
    lighthousePwaScore: Number(row.lighthouse_pwa_score),
    status: row.status as PwaSyncStatus,
    version: Number(row.version),
    payloadJson: row.payload_json,
    resultJson: row.result_json,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface InsertPwaSyncParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  deviceId: string;
  syncCursor: number;
  lighthousePwaScore: number;
  status: PwaSyncStatus;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export class OfflinePwaSyncRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): PwaSyncRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_mobile_sync_cursors_f34
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as RawPwaSyncRow | undefined;
    return row ? mapRow(row) : null;
  }

  public findById(tenantId: string, id: string): PwaSyncRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_mobile_sync_cursors_f34
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as RawPwaSyncRow | undefined;
    return row ? mapRow(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50, deviceId?: string): PwaSyncRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    if (deviceId && deviceId.trim().length > 0) {
      const rows = this.db
        .prepare(
          `SELECT * FROM advance_grok_mobile_sync_cursors_f34
           WHERE tenant_id = ? AND device_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(tenantId, deviceId.trim(), safeLimit) as unknown as RawPwaSyncRow[];
      return rows.map(mapRow);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_mobile_sync_cursors_f34
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as RawPwaSyncRow[];
    return rows.map(mapRow);
  }

  public listAllForAudit(tenantId: string): PwaSyncRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_mobile_sync_cursors_f34
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as RawPwaSyncRow[];
    return rows.map(mapRow);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_mobile_sync_cursors_f34
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(params: InsertPwaSyncParams): PwaSyncRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_mobile_sync_cursors_f34 (
          id, tenant_id, idempotency_key, payload_hash, device_id,
          sync_cursor, lighthouse_pwa_score, status, version,
          payload_json, result_json, prev_checksum, audit_checksum,
          degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.tenantId,
        params.idempotencyKey,
        params.payloadHash,
        params.deviceId,
        params.syncCursor,
        params.lighthousePwaScore,
        params.status,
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
      throw new Error(`Failed to reload inserted F34 sync record ${params.id}.`);
    }
    return created;
  }

  public updateWithOptimisticLock(params: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    status: PwaSyncStatus;
    updatedAt: string;
  }): { kind: "updated"; record: PwaSyncRecord } | { kind: "not_found" } | { kind: "conflict"; currentVersion: number } {
    const existing = this.findById(params.tenantId, params.id);
    if (!existing) {
      return { kind: "not_found" };
    }
    const result = this.db
      .prepare(
        `UPDATE advance_grok_mobile_sync_cursors_f34
         SET status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(params.status, params.updatedAt, params.tenantId, params.id, params.expectedVersion);

    if (Number(result.changes) === 0) {
      const latest = this.findById(params.tenantId, params.id);
      return {
        kind: "conflict",
        currentVersion: latest?.version ?? existing.version,
      };
    }

    const updated = this.findById(params.tenantId, params.id);
    if (!updated) {
      return { kind: "not_found" };
    }
    return { kind: "updated", record: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_mobile_sync_cursors_f34
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
