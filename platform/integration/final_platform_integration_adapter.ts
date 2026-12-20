import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch8-runtime.ts";
import type {
  AuditChainEntry,
  CreatePlatformBindingInput,
  PlatformBindingRecord,
  PlatformBindingResult,
  PlatformBindingStatus,
  TargetPlatform,
} from "./final_platform_integration_schema.ts";

interface PlatformBindingRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  target_platform: string;
  wave_id: string;
  standalone_verified: number;
  binding_attestation_hmac: string;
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

function mapRowToRecord(row: PlatformBindingRow): PlatformBindingRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    targetPlatform: row.target_platform as TargetPlatform,
    waveId: row.wave_id,
    standaloneVerified: row.standalone_verified === 1,
    bindingAttestationHmac: row.binding_attestation_hmac,
    status: row.status as PlatformBindingStatus,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as CreatePlatformBindingInput,
    result: JSON.parse(row.result_json) as PlatformBindingResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PlatformIntegrationRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): PlatformBindingRecord | null {
    const row = this.db
      .prepare(
        `SELECT
           id, tenant_id, idempotency_key, payload_hash, target_platform, wave_id,
           standalone_verified, binding_attestation_hmac, status, version,
           payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         FROM advance_grok_platform_integration_bindings_f40
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as PlatformBindingRow | undefined;
    return row ? mapRowToRecord(row) : null;
  }

  public findById(tenantId: string, id: string): PlatformBindingRecord | null {
    const row = this.db
      .prepare(
        `SELECT
           id, tenant_id, idempotency_key, payload_hash, target_platform, wave_id,
           standalone_verified, binding_attestation_hmac, status, version,
           payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         FROM advance_grok_platform_integration_bindings_f40
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as PlatformBindingRow | undefined;
    return row ? mapRowToRecord(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50, offset = 0): PlatformBindingRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const safeOffset = Math.max(0, Math.trunc(offset));
    const rows = this.db
      .prepare(
        `SELECT
           id, tenant_id, idempotency_key, payload_hash, target_platform, wave_id,
           standalone_verified, binding_attestation_hmac, status, version,
           payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         FROM advance_grok_platform_integration_bindings_f40
         WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(tenantId, safeLimit, safeOffset) as unknown as PlatformBindingRow[];
    return rows.map((row) => mapRowToRecord(row));
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_platform_integration_bindings_f40
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public getAuditChain(tenantId: string): AuditChainEntry[] {
    const rows = this.db
      .prepare(
        `SELECT
           id, tenant_id, idempotency_key, payload_hash, status,
           prev_checksum, audit_checksum, created_at
         FROM advance_grok_platform_integration_bindings_f40
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as Array<{
      id: string;
      tenant_id: string;
      idempotency_key: string;
      payload_hash: string;
      status: string;
      prev_checksum: string;
      audit_checksum: string;
      created_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      payloadHash: row.payload_hash,
      status: row.status as PlatformBindingStatus,
      prevChecksum: row.prev_checksum,
      auditChecksum: row.audit_checksum,
      createdAt: row.created_at,
    }));
  }

  public insert(record: PlatformBindingRecord): PlatformBindingRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_platform_integration_bindings_f40 (
           id, tenant_id, idempotency_key, payload_hash, target_platform, wave_id,
           standalone_verified, binding_attestation_hmac, status, version,
           payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.targetPlatform,
        record.waveId,
        record.standaloneVerified ? 1 : 0,
        record.bindingAttestationHmac,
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

  public updateStatusOptimistic(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: PlatformBindingStatus,
    updatedAt: string,
  ): { kind: "updated"; record: PlatformBindingRecord } | { kind: "not_found" } | { kind: "conflict"; currentVersion: number } {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_platform_integration_bindings_f40
         SET status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, updatedAt, tenantId, id, expectedVersion);

    if (Number(result.changes) === 0) {
      const existing = this.findById(tenantId, id);
      if (!existing) {
        return { kind: "not_found" };
      }
      return { kind: "conflict", currentVersion: existing.version };
    }

    const updated = this.findById(tenantId, id);
    if (!updated) {
      return { kind: "not_found" };
    }
    return { kind: "updated", record: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_platform_integration_bindings_f40
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
