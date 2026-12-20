import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch4-runtime.ts";
import type {
  E2eeVaultEntryRow,
  VaultRelation,
  VaultStatus,
  VaultTupleRow,
} from "./r08_zero_knowledge_e2ee_sensitive_vault_mode_schema.ts";

export interface UpdateVaultEntryLockInput {
  tenantId: string;
  id: string;
  expectedVersion: number;
  vaultKeyId: string;
  ciphertextB64: string;
  ivB64: string;
  authTagB64: string;
  aadHash: string;
  status: VaultStatus;
  payloadJson: string;
  resultJson: string;
  updatedAt: string;
}

export interface UpsertVaultTupleRecordInput {
  id: string;
  tenantId: string;
  objectType: string;
  objectId: string;
  relation: VaultRelation;
  subjectType: string;
  subjectId: string;
  createdAt: string;
}

export class E2eeVaultRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): E2eeVaultEntryRow | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, vault_key_id,
                ciphertext_b64, iv_b64, auth_tag_b64, aad_hash, rebac_zed_token,
                status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_security_audit_ledger_f18
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as E2eeVaultEntryRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): E2eeVaultEntryRow | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, vault_key_id,
                ciphertext_b64, iv_b64, auth_tag_b64, aad_hash, rebac_zed_token,
                status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_security_audit_ledger_f18
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as E2eeVaultEntryRow | undefined;
    return row ?? null;
  }

  public listByTenant(
    tenantId: string,
    options?: { cursor?: string; limit?: number },
  ): { items: E2eeVaultEntryRow[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 25)));
    const fetchLimit = safeLimit + 1;
    const cursor = options?.cursor?.trim();

    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT id, tenant_id, idempotency_key, payload_hash, vault_key_id,
                      ciphertext_b64, iv_b64, auth_tag_b64, aad_hash, rebac_zed_token,
                      status, version, payload_json, result_json, prev_checksum,
                      audit_checksum, degraded_fallback_used, created_at, updated_at
               FROM advance_grok_security_audit_ledger_f18
               WHERE tenant_id = ? AND created_at < ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, cursor, fetchLimit)
        : this.db
            .prepare(
              `SELECT id, tenant_id, idempotency_key, payload_hash, vault_key_id,
                      ciphertext_b64, iv_b64, auth_tag_b64, aad_hash, rebac_zed_token,
                      status, version, payload_json, result_json, prev_checksum,
                      audit_checksum, degraded_fallback_used, created_at, updated_at
               FROM advance_grok_security_audit_ledger_f18
               WHERE tenant_id = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, fetchLimit)
    ) as unknown as E2eeVaultEntryRow[];

    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const lastItem = items[items.length - 1];
    const nextCursor = hasMore && lastItem ? lastItem.created_at : null;
    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): E2eeVaultEntryRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, vault_key_id,
                ciphertext_b64, iv_b64, auth_tag_b64, aad_hash, rebac_zed_token,
                status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_security_audit_ledger_f18
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as E2eeVaultEntryRow[];
    return rows;
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_security_audit_ledger_f18
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(record: E2eeVaultEntryRow): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_security_audit_ledger_f18 (
           id, tenant_id, idempotency_key, payload_hash, vault_key_id,
           ciphertext_b64, iv_b64, auth_tag_b64, aad_hash, rebac_zed_token,
           status, version, payload_json, result_json, prev_checksum,
           audit_checksum, degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenant_id,
        record.idempotency_key,
        record.payload_hash,
        record.vault_key_id,
        record.ciphertext_b64,
        record.iv_b64,
        record.auth_tag_b64,
        record.aad_hash,
        record.rebac_zed_token,
        record.status,
        record.version,
        record.payload_json,
        record.result_json,
        record.prev_checksum,
        record.audit_checksum,
        record.degraded_fallback_used,
        record.created_at,
        record.updated_at,
      );
  }

  public updateWithOptimisticLock(input: UpdateVaultEntryLockInput): E2eeVaultEntryRow | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_security_audit_ledger_f18
         SET vault_key_id = ?,
             ciphertext_b64 = ?,
             iv_b64 = ?,
             auth_tag_b64 = ?,
             aad_hash = ?,
             status = ?,
             version = version + 1,
             payload_json = ?,
             result_json = ?,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        input.vaultKeyId,
        input.ciphertextB64,
        input.ivB64,
        input.authTagB64,
        input.aadHash,
        input.status,
        input.payloadJson,
        input.resultJson,
        input.updatedAt,
        input.tenantId,
        input.id,
        input.expectedVersion,
      );

    if (Number(result.changes) === 0) {
      return null;
    }
    return this.findById(input.tenantId, input.id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_security_audit_ledger_f18
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }

  public getMaxZedToken(tenantId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(zed_token), 0) AS max_token
         FROM advance_grok_f18_vault_tuples
         WHERE tenant_id = ?`,
      )
      .get(tenantId) as { max_token: number } | undefined;
    return Number(row?.max_token ?? 0);
  }

  public upsertTuple(input: UpsertVaultTupleRecordInput): VaultTupleRow {
    const nextZedToken = this.getMaxZedToken(input.tenantId) + 1;
    this.db
      .prepare(
        `INSERT INTO advance_grok_f18_vault_tuples (
           id, tenant_id, object_type, object_id, relation,
           subject_type, subject_id, zed_token, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, object_type, object_id, relation, subject_type, subject_id)
         DO UPDATE SET zed_token = excluded.zed_token, created_at = excluded.created_at`,
      )
      .run(
        input.id,
        input.tenantId,
        input.objectType,
        input.objectId,
        input.relation,
        input.subjectType,
        input.subjectId,
        nextZedToken,
        input.createdAt,
      );

    const row = this.db
      .prepare(
        `SELECT id, tenant_id, object_type, object_id, relation,
                subject_type, subject_id, zed_token, created_at
         FROM advance_grok_f18_vault_tuples
         WHERE tenant_id = ?
           AND object_type = ?
           AND object_id = ?
           AND relation = ?
           AND subject_type = ?
           AND subject_id = ?
         LIMIT 1`,
      )
      .get(
        input.tenantId,
        input.objectType,
        input.objectId,
        input.relation,
        input.subjectType,
        input.subjectId,
      ) as VaultTupleRow | undefined;

    if (!row) {
      throw new Error("Failed to read back persisted ReBAC vault tuple.");
    }
    return row;
  }

  public listTuples(tenantId: string, objectId?: string): VaultTupleRow[] {
    if (objectId && objectId.trim().length > 0) {
      return this.db
        .prepare(
          `SELECT id, tenant_id, object_type, object_id, relation,
                  subject_type, subject_id, zed_token, created_at
           FROM advance_grok_f18_vault_tuples
           WHERE tenant_id = ? AND object_id = ?
           ORDER BY zed_token DESC`,
        )
        .all(tenantId, objectId.trim()) as unknown as VaultTupleRow[];
    }
    return this.db
      .prepare(
        `SELECT id, tenant_id, object_type, object_id, relation,
                subject_type, subject_id, zed_token, created_at
         FROM advance_grok_f18_vault_tuples
         WHERE tenant_id = ?
         ORDER BY zed_token DESC`,
      )
      .all(tenantId) as unknown as VaultTupleRow[];
  }
}
