import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch5-runtime.ts";
import type { FeatureFlagRecord, FeatureFlagStatus } from "./r16_feature_flags_controlled_rollout_sdk_schema.ts";

export interface InsertFeatureFlagParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  flagKey: string;
  rolloutPct: number;
  salt: string;
  status: FeatureFlagStatus;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateFeatureFlagLockParams {
  id: string;
  tenantId: string;
  expectedVersion: number;
  rolloutPct: number;
  status: FeatureFlagStatus;
  resultJson: string;
  updatedAt: string;
}

export interface CursorListParams {
  tenantId: string;
  limit: number;
  cursor?: string | null;
}

export interface CursorListResult {
  items: FeatureFlagRecord[];
  nextCursor: string | null;
}

function asFeatureFlagRecord(row: unknown): FeatureFlagRecord | null {
  if (!row || typeof row !== "object") {
    return null;
  }
  const r = row as Record<string, unknown>;
  const statusRaw = String(r.status ?? "active");
  const status: FeatureFlagStatus =
    statusRaw === "paused" || statusRaw === "killed" ? statusRaw : "active";
  return {
    id: String(r.id),
    tenant_id: String(r.tenant_id),
    idempotency_key: String(r.idempotency_key),
    payload_hash: String(r.payload_hash),
    flag_key: String(r.flag_key),
    rollout_pct: Number(r.rollout_pct),
    salt: String(r.salt),
    status,
    version: Number(r.version),
    payload_json: String(r.payload_json),
    result_json: String(r.result_json),
    prev_checksum: String(r.prev_checksum),
    audit_checksum: String(r.audit_checksum),
    degraded_fallback_used: Number(r.degraded_fallback_used),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

export class FeatureFlagRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): FeatureFlagRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_experiment_assignments_f25
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey);
    return asFeatureFlagRecord(row);
  }

  public findById(tenantId: string, id: string): FeatureFlagRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_experiment_assignments_f25
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id);
    return asFeatureFlagRecord(row);
  }

  public findByFlagKey(tenantId: string, flagKey: string): FeatureFlagRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_experiment_assignments_f25
         WHERE tenant_id = ? AND flag_key = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId, flagKey);
    return asFeatureFlagRecord(row);
  }

  public listByTenant(params: CursorListParams): CursorListResult {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(params.limit)));
    const fetchLimit = safeLimit + 1;

    let rows: unknown[];
    if (params.cursor && params.cursor.length > 0) {
      const separatorIdx = params.cursor.indexOf("|");
      if (separatorIdx > 0) {
        const cursorCreatedAt = params.cursor.slice(0, separatorIdx);
        const cursorId = params.cursor.slice(separatorIdx + 1);
        rows = this.db
          .prepare(
            `SELECT * FROM advance_grok_experiment_assignments_f25
             WHERE tenant_id = ?
               AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(params.tenantId, cursorCreatedAt, cursorCreatedAt, cursorId, fetchLimit);
      } else {
        rows = this.db
          .prepare(
            `SELECT * FROM advance_grok_experiment_assignments_f25
             WHERE tenant_id = ? AND id < ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(params.tenantId, params.cursor, fetchLimit);
      }
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM advance_grok_experiment_assignments_f25
           WHERE tenant_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(params.tenantId, fetchLimit);
    }

    const mapped: FeatureFlagRecord[] = [];
    for (const row of rows) {
      const rec = asFeatureFlagRecord(row);
      if (rec !== null) {
        mapped.push(rec);
      }
    }

    const hasMore = mapped.length > safeLimit;
    const items = hasMore ? mapped.slice(0, safeLimit) : mapped;
    const lastItem = items.length > 0 ? items[items.length - 1] : undefined;
    const nextCursor = hasMore && lastItem ? `${lastItem.created_at}|${lastItem.id}` : null;
    return { items, nextCursor };
  }

  public listAllForAudit(tenantId?: string): FeatureFlagRecord[] {
    const rows =
      tenantId && tenantId.length > 0
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_experiment_assignments_f25
               WHERE tenant_id = ?
               ORDER BY rowid ASC`,
            )
            .all(tenantId)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_experiment_assignments_f25
               ORDER BY rowid ASC`,
            )
            .all();

    const mapped: FeatureFlagRecord[] = [];
    for (const row of rows) {
      const rec = asFeatureFlagRecord(row);
      if (rec !== null) {
        mapped.push(rec);
      }
    }
    return mapped;
  }

  public getLatestChecksum(): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_experiment_assignments_f25
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get() as { audit_checksum?: string } | undefined;
    return typeof row?.audit_checksum === "string" && row.audit_checksum.length > 0
      ? row.audit_checksum
      : GENESIS_CHECKSUM;
  }

  public insert(params: InsertFeatureFlagParams): FeatureFlagRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_experiment_assignments_f25 (
          id, tenant_id, idempotency_key, payload_hash, flag_key, rollout_pct, salt, status,
          version, payload_json, result_json, prev_checksum, audit_checksum,
          degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.tenantId,
        params.idempotencyKey,
        params.payloadHash,
        params.flagKey,
        params.rolloutPct,
        params.salt,
        params.status,
        params.payloadJson,
        params.resultJson,
        params.prevChecksum,
        params.auditChecksum,
        params.degradedFallbackUsed ? 1 : 0,
        params.createdAt,
        params.updatedAt,
      );

    const inserted = this.findById(params.tenantId, params.id);
    if (!inserted) {
      throw new Error(`Failed to reload inserted feature flag ${params.id}`);
    }
    return inserted;
  }

  public updateWithOptimisticLock(params: UpdateFeatureFlagLockParams): {
    updated: FeatureFlagRecord | null;
    conflict: boolean;
    notFound: boolean;
  } {
    const existing = this.findById(params.tenantId, params.id);
    if (!existing) {
      return { updated: null, conflict: false, notFound: true };
    }
    if (existing.version !== params.expectedVersion) {
      return { updated: null, conflict: true, notFound: false };
    }

    const result = this.db
      .prepare(
        `UPDATE advance_grok_experiment_assignments_f25
         SET rollout_pct = ?,
             status = ?,
             result_json = ?,
             version = version + 1,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        params.rolloutPct,
        params.status,
        params.resultJson,
        params.updatedAt,
        params.tenantId,
        params.id,
        params.expectedVersion,
      );

    if (Number(result.changes) === 0) {
      return { updated: null, conflict: true, notFound: false };
    }
    const updated = this.findById(params.tenantId, params.id);
    return { updated, conflict: false, notFound: false };
  }

  public deleteById(tenantId: string, id: string): { deleted: boolean; deletedRecord: FeatureFlagRecord | null } {
    const existing = this.findById(tenantId, id);
    if (!existing) {
      return { deleted: false, deletedRecord: null };
    }
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_experiment_assignments_f25
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return { deleted: Number(result.changes) > 0, deletedRecord: existing };
  }
}
