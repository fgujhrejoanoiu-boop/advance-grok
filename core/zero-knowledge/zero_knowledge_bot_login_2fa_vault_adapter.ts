import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch1-runtime.ts";
import type { VaultEntryRecord, VaultEntryStatus } from "./zero_knowledge_bot_login_2fa_vault_schema.ts";

export interface InsertVaultEntryRow {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  lamportClock: number;
  status: VaultEntryStatus;
  version: number;
  payloadJson: string;
  encryptedBlobJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateVaultEntryRow {
  id: string;
  tenantId: string;
  expectedVersion: number;
  payloadHash: string;
  lamportClock: number;
  status: VaultEntryStatus;
  payloadJson: string;
  encryptedBlobJson: string;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

export class ZeroKnowledgeVaultRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): VaultEntryRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, lamport_clock, status, version,
                payload_json, encrypted_blob_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f03_state_f03
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as VaultEntryRecord | undefined;
    return row;
  }

  public findById(tenantId: string, id: string): VaultEntryRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, lamport_clock, status, version,
                payload_json, encrypted_blob_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f03_state_f03
         WHERE id = ? AND tenant_id = ?
         LIMIT 1`,
      )
      .get(id, tenantId) as VaultEntryRecord | undefined;
    return row;
  }

  public listByTenant(tenantId: string, limit = 100): VaultEntryRecord[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, lamport_clock, status, version,
                payload_json, encrypted_blob_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f03_state_f03
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(tenantId, boundedLimit) as unknown as VaultEntryRecord[];
    return rows;
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_core_f03_state_f03
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(row: InsertVaultEntryRow): VaultEntryRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_core_f03_state_f03 (
           id, tenant_id, idempotency_key, payload_hash, lamport_clock, status, version,
           payload_json, encrypted_blob_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        row.lamportClock,
        row.status,
        row.version,
        row.payloadJson,
        row.encryptedBlobJson,
        row.prevChecksum,
        row.auditChecksum,
        row.degradedFallbackUsed,
        row.createdAt,
        row.updatedAt,
      );

    return {
      id: row.id,
      tenant_id: row.tenantId,
      idempotency_key: row.idempotencyKey,
      payload_hash: row.payloadHash,
      lamport_clock: row.lamportClock,
      status: row.status,
      version: row.version,
      payload_json: row.payloadJson,
      encrypted_blob_json: row.encryptedBlobJson,
      prev_checksum: row.prevChecksum,
      audit_checksum: row.auditChecksum,
      degraded_fallback_used: row.degradedFallbackUsed,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }

  public updateWithOptimisticLock(input: UpdateVaultEntryRow): VaultEntryRecord | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_core_f03_state_f03
         SET payload_hash = ?,
             lamport_clock = ?,
             status = ?,
             version = version + 1,
             payload_json = ?,
             encrypted_blob_json = ?,
             prev_checksum = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        input.payloadHash,
        input.lamportClock,
        input.status,
        input.payloadJson,
        input.encryptedBlobJson,
        input.prevChecksum,
        input.auditChecksum,
        input.updatedAt,
        input.id,
        input.tenantId,
        input.expectedVersion,
      );

    if (Number(result.changes) === 0) {
      return null;
    }

    return this.findById(input.tenantId, input.id) ?? null;
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_core_f03_state_f03
         WHERE id = ? AND tenant_id = ?`,
      )
      .run(id, tenantId);
    return Number(result.changes) > 0;
  }
}
