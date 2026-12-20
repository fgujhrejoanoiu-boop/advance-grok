import type { DatabaseSync } from "node:sqlite";
import type { SessionVaultRecord } from "./soc2_hipaa_immutable_session_vault_schema.ts";

interface SessionVaultRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  session_id: string;
  compliance_regime: string;
  retention_years: number;
  storage_tier: string;
  encrypted_worm_b64: string;
  siem_dispatched: number;
  worm_proof_hmac: string;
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

function rowToRecord(row: SessionVaultRow): SessionVaultRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    sessionId: row.session_id,
    complianceRegime: row.compliance_regime as SessionVaultRecord["complianceRegime"],
    retentionYears: row.retention_years,
    storageTier: row.storage_tier as SessionVaultRecord["storageTier"],
    encryptedWormB64: row.encrypted_worm_b64,
    siemDispatched: row.siem_dispatched === 1,
    wormProofHmac: row.worm_proof_hmac,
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

export class SessionVaultRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): SessionVaultRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_session_vault_f76
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as SessionVaultRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  findById(tenantId: string, id: string): SessionVaultRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_session_vault_f76
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as SessionVaultRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit = 20,
    cursor?: string,
  ): { items: SessionVaultRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(100, limit));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_session_vault_f76
               WHERE tenant_id = ? AND id < ?
               ORDER BY rowid DESC
               LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_session_vault_f76
               WHERE tenant_id = ?
               ORDER BY rowid DESC
               LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as SessionVaultRow[];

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
        `SELECT audit_checksum FROM advance_grok_session_vault_f76
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : null;
  }

  listAllChronological(tenantId: string): SessionVaultRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_session_vault_f76
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as SessionVaultRow[];
    return rows.map(rowToRecord);
  }

  insert(record: SessionVaultRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_session_vault_f76 (
          id, tenant_id, idempotency_key, payload_hash, session_id, compliance_regime,
          retention_years, storage_tier, encrypted_worm_b64, siem_dispatched, worm_proof_hmac,
          status, version, payload_json, result_json, prev_checksum, audit_checksum,
          degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.sessionId,
        record.complianceRegime,
        record.retentionYears,
        record.storageTier,
        record.encryptedWormB64,
        record.siemDispatched ? 1 : 0,
        record.wormProofHmac,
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
      storageTier: "s3_standard_worm" | "s3_glacier_deep_archive";
      result: Record<string, unknown>;
      updatedAt: string;
    },
  ): SessionVaultRecord | null {
    const info = this.db
      .prepare(
        `UPDATE advance_grok_session_vault_f76
         SET status = ?, storage_tier = ?, result_json = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        updates.status,
        updates.storageTier,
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
        `DELETE FROM advance_grok_session_vault_f76
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return info.changes > 0;
  }
}
