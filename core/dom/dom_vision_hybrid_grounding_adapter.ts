import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch1-runtime.ts";
import type {
  CreateGroundingRequest,
  GroundingRecord,
  GroundingResult,
  GroundingStatus,
} from "./dom_vision_hybrid_grounding_schema.ts";

interface GroundingStateRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  input_hash: string;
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

export interface InsertGroundingRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  inputHash: string;
  status: GroundingStatus;
  version: number;
  payload: CreateGroundingRequest;
  result: GroundingResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateGroundingPatch {
  status: GroundingStatus;
  result: GroundingResult;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

function toGroundingStatus(value: string): GroundingStatus {
  if (value === "verified" || value === "archived") {
    return value;
  }
  return "grounded";
}

function hydrateRow(row: GroundingStateRow): GroundingRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    inputHash: row.input_hash,
    status: toGroundingStatus(row.status),
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as CreateGroundingRequest,
    result: JSON.parse(row.result_json) as GroundingResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class DomVisionGroundingRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, key: string): GroundingRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, input_hash, status, version,
                payload_json, result_json, prev_checksum, audit_checksum, degraded_fallback_used,
                created_at, updated_at
         FROM advance_grok_core_f02_state_f02
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, key) as GroundingStateRow | undefined;

    return row ? hydrateRow(row) : null;
  }

  public findByInputHash(tenantId: string, inputHash: string): GroundingRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, input_hash, status, version,
                payload_json, result_json, prev_checksum, audit_checksum, degraded_fallback_used,
                created_at, updated_at
         FROM advance_grok_core_f02_state_f02
         WHERE tenant_id = ? AND input_hash = ? AND degraded_fallback_used = 0
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId, inputHash) as GroundingStateRow | undefined;

    return row ? hydrateRow(row) : null;
  }

  public findById(tenantId: string, id: string): GroundingRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, input_hash, status, version,
                payload_json, result_json, prev_checksum, audit_checksum, degraded_fallback_used,
                created_at, updated_at
         FROM advance_grok_core_f02_state_f02
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as GroundingStateRow | undefined;

    return row ? hydrateRow(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50): GroundingRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, input_hash, status, version,
                payload_json, result_json, prev_checksum, audit_checksum, degraded_fallback_used,
                created_at, updated_at
         FROM advance_grok_core_f02_state_f02
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as GroundingStateRow[];

    return rows.map((row) => hydrateRow(row));
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_core_f02_state_f02
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;

    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(record: InsertGroundingRecord): GroundingRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_core_f02_state_f02 (
           id, tenant_id, idempotency_key, payload_hash, input_hash, status, version,
           payload_json, result_json, prev_checksum, audit_checksum, degraded_fallback_used,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.inputHash,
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

    return {
      id: record.id,
      tenantId: record.tenantId,
      idempotencyKey: record.idempotencyKey,
      payloadHash: record.payloadHash,
      inputHash: record.inputHash,
      status: record.status,
      version: record.version,
      payload: record.payload,
      result: record.result,
      prevChecksum: record.prevChecksum,
      auditChecksum: record.auditChecksum,
      degradedFallbackUsed: record.degradedFallbackUsed,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  public updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: UpdateGroundingPatch,
  ): GroundingRecord | "conflict" | "not_found" {
    const outcome = this.db
      .prepare(
        `UPDATE advance_grok_core_f02_state_f02
         SET status = ?,
             version = version + 1,
             result_json = ?,
             prev_checksum = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        patch.status,
        JSON.stringify(patch.result),
        patch.prevChecksum,
        patch.auditChecksum,
        patch.updatedAt,
        tenantId,
        id,
        expectedVersion,
      );

    if (Number(outcome.changes) === 0) {
      const existing = this.findById(tenantId, id);
      return existing ? "conflict" : "not_found";
    }

    const updated = this.findById(tenantId, id);
    return updated ?? "not_found";
  }

  public deleteById(tenantId: string, id: string): boolean {
    const outcome = this.db
      .prepare(
        `DELETE FROM advance_grok_core_f02_state_f02
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);

    return Number(outcome.changes) > 0;
  }
}
