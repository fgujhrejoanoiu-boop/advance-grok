import type { DatabaseSync } from "node:sqlite";
import type { BlindFillVaultRecord } from "./zero_exposure_credential_injection_vault_schema.ts";

interface BlindFillInjectionRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  secret_ref: string;
  target_origin: string;
  vault_ciphertext_b64: string;
  injection_receipt_hmac: string;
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

function mapRow(row: BlindFillInjectionRow): BlindFillVaultRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    secretRef: row.secret_ref,
    targetOrigin: row.target_origin,
    vaultCiphertextB64: row.vault_ciphertext_b64,
    injectionReceiptHmac: row.injection_receipt_hmac,
    status: row.status,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    result: JSON.parse(row.result_json) as Record<string, unknown>,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Boolean(row.degraded_fallback_used),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class BlindFillVaultRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): BlindFillVaultRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_blind_fill_injections_f45
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as BlindFillInjectionRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(tenantId: string, id: string): BlindFillVaultRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_blind_fill_injections_f45
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as BlindFillInjectionRow | undefined;
    return row ? mapRow(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: BlindFillVaultRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_blind_fill_injections_f45
               WHERE tenant_id = ? AND id < ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_blind_fill_injections_f45
               WHERE tenant_id = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as BlindFillInjectionRow[];

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    return {
      items: slice.map(mapRow),
      nextCursor: hasMore ? (slice[slice.length - 1]?.id ?? null) : null,
    };
  }

  listChronologicalByTenant(tenantId: string): BlindFillVaultRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_blind_fill_injections_f45
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as BlindFillInjectionRow[];
    return rows.map(mapRow);
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_blind_fill_injections_f45
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum?: string } | undefined;
    return row?.audit_checksum ?? null;
  }

  insert(record: BlindFillVaultRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_blind_fill_injections_f45 (
           id, tenant_id, idempotency_key, payload_hash, secret_ref, target_origin,
           vault_ciphertext_b64, injection_receipt_hmac, status, version,
           payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.secretRef,
        record.targetOrigin,
        record.vaultCiphertextB64,
        record.injectionReceiptHmac,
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
    status: string,
    updatedAt: string,
  ): BlindFillVaultRecord | null {
    const info = this.db
      .prepare(
        `UPDATE advance_grok_blind_fill_injections_f45
         SET status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, updatedAt, tenantId, id, expectedVersion);
    if (Number(info.changes) === 0) {
      return null;
    }
    return this.findById(tenantId, id);
  }

  deleteById(tenantId: string, id: string): boolean {
    const info = this.db
      .prepare(
        `DELETE FROM advance_grok_blind_fill_injections_f45
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(info.changes) > 0;
  }
}
