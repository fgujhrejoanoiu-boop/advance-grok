import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch2-runtime.ts";
import type {
  ActuationExecutionResult,
  ActuationRecord,
  ActuationStatus,
  CapabilityTier,
  CreateActuationInput,
} from "./headless_v1_actuate_rest_mcp_api_schema.ts";

interface ActuationDbRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  isolate_id: string;
  capability_tier: string;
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

export interface InsertActuationRow {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  isolateId: string;
  capabilityTier: CapabilityTier;
  status: ActuationStatus;
  version: number;
  payload: CreateActuationInput;
  result: ActuationExecutionResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateActuationLockParams {
  tenantId: string;
  id: string;
  expectedVersion: number;
  status: ActuationStatus;
  result: ActuationExecutionResult;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

export type OptimisticLockUpdateResult =
  | { ok: true; record: ActuationRecord }
  | { ok: false; reason: "not_found" | "version_conflict" };

function toActuationRecord(row: ActuationDbRow): ActuationRecord {
  const payload = JSON.parse(row.payload_json) as CreateActuationInput;
  const result = JSON.parse(row.result_json) as ActuationExecutionResult;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    isolateId: row.isolate_id,
    capabilityTier: row.capability_tier as CapabilityTier,
    status: row.status as ActuationStatus,
    version: Number(row.version),
    payload,
    result,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class HeadlessActuateRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): ActuationRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, isolate_id, capability_tier,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f08_state_f08
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as ActuationDbRow | undefined;

    return row ? toActuationRecord(row) : null;
  }

  public findById(tenantId: string, id: string): ActuationRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, isolate_id, capability_tier,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f08_state_f08
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as ActuationDbRow | undefined;

    return row ? toActuationRecord(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50): ActuationRecord[] {
    const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, isolate_id, capability_tier,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f08_state_f08
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(tenantId, boundedLimit) as unknown as ActuationDbRow[];

    return rows.map((row) => toActuationRecord(row));
  }

  public listAllChronological(tenantId: string): ActuationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, isolate_id, capability_tier,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f08_state_f08
         WHERE tenant_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as ActuationDbRow[];

    return rows.map((row) => toActuationRecord(row));
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_core_f08_state_f08
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;

    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  public insert(input: InsertActuationRow): ActuationRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_core_f08_state_f08 (
           id, tenant_id, idempotency_key, payload_hash, isolate_id, capability_tier,
           status, version, payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.idempotencyKey,
        input.payloadHash,
        input.isolateId,
        input.capabilityTier,
        input.status,
        input.version,
        JSON.stringify(input.payload),
        JSON.stringify(input.result),
        input.prevChecksum,
        input.auditChecksum,
        input.degradedFallbackUsed ? 1 : 0,
        input.createdAt,
        input.updatedAt,
      );

    return {
      id: input.id,
      tenantId: input.tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash: input.payloadHash,
      isolateId: input.isolateId,
      capabilityTier: input.capabilityTier,
      status: input.status,
      version: input.version,
      payload: input.payload,
      result: input.result,
      prevChecksum: input.prevChecksum,
      auditChecksum: input.auditChecksum,
      degradedFallbackUsed: input.degradedFallbackUsed,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    };
  }

  public updateWithOptimisticLock(params: UpdateActuationLockParams): OptimisticLockUpdateResult {
    const existing = this.findById(params.tenantId, params.id);
    if (!existing) {
      return { ok: false, reason: "not_found" };
    }

    const nextVersion = params.expectedVersion + 1;
    const outcome = this.db
      .prepare(
        `UPDATE advance_grok_core_f08_state_f08
         SET status = ?,
             version = ?,
             result_json = ?,
             prev_checksum = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        params.status,
        nextVersion,
        JSON.stringify(params.result),
        params.prevChecksum,
        params.auditChecksum,
        params.updatedAt,
        params.tenantId,
        params.id,
        params.expectedVersion,
      );

    if (Number(outcome.changes) === 0) {
      return { ok: false, reason: "version_conflict" };
    }

    const updated = this.findById(params.tenantId, params.id);
    if (!updated) {
      return { ok: false, reason: "not_found" };
    }

    return { ok: true, record: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const outcome = this.db
      .prepare(
        `DELETE FROM advance_grok_core_f08_state_f08
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);

    return Number(outcome.changes) > 0;
  }
}
