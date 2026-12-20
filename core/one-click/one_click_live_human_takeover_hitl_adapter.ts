import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch1-runtime.ts";
import type {
  CreateHitlSessionInput,
  HitlHandoffStatus,
  HitlSessionRecord,
  HitlSessionResult,
} from "./one_click_live_human_takeover_hitl_schema.ts";

interface HitlStateRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  handoff_status: string;
  confidence_score: number;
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

export interface OptimisticLockUpdateInput {
  id: string;
  tenantId: string;
  expectedVersion: number;
  handoffStatus: HitlHandoffStatus;
  status: string;
  result: HitlSessionResult;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

function mapRowToRecord(row: HitlStateRow): HitlSessionRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    handoffStatus: row.handoff_status as HitlHandoffStatus,
    confidenceScore: Number(row.confidence_score),
    status: row.status,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as CreateHitlSessionInput,
    result: JSON.parse(row.result_json) as HitlSessionResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class HitlTakeoverRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): HitlSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, handoff_status, confidence_score,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f04_state_f04
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as HitlStateRow | undefined;

    return row ? mapRowToRecord(row) : null;
  }

  public findById(tenantId: string, id: string): HitlSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, handoff_status, confidence_score,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f04_state_f04
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as HitlStateRow | undefined;

    return row ? mapRowToRecord(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50): HitlSessionRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, handoff_status, confidence_score,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f04_state_f04
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as HitlStateRow[];

    return rows.map(mapRowToRecord);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_core_f04_state_f04
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;

    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(record: HitlSessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_core_f04_state_f04 (
           id, tenant_id, idempotency_key, payload_hash, handoff_status, confidence_score,
           status, version, payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.handoffStatus,
        record.confidenceScore,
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

  public updateWithOptimisticLock(input: OptimisticLockUpdateInput): HitlSessionRecord | null {
    const outcome = this.db
      .prepare(
        `UPDATE advance_grok_core_f04_state_f04
         SET handoff_status = ?,
             status = ?,
             version = version + 1,
             result_json = ?,
             prev_checksum = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        input.handoffStatus,
        input.status,
        JSON.stringify(input.result),
        input.prevChecksum,
        input.auditChecksum,
        input.updatedAt,
        input.id,
        input.tenantId,
        input.expectedVersion,
      );

    if (Number(outcome.changes) === 0) {
      return null;
    }

    return this.findById(input.tenantId, input.id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const outcome = this.db
      .prepare(
        `DELETE FROM advance_grok_core_f04_state_f04
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);

    return Number(outcome.changes) > 0;
  }
}
