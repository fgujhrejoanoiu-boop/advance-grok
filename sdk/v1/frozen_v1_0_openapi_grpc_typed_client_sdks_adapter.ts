import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch4-runtime.ts";

export interface ApiKeyGrantRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  key_prefix: string;
  key_hash: string;
  scopes_json: string;
  contract_version: string;
  status: string;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface InsertApiKeyGrantParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  keyPrefix: string;
  keyHash: string;
  scopesJson: string;
  contractVersion: string;
  status: string;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export class ApiKeyGrantRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): ApiKeyGrantRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_api_key_grants_f16
         WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as ApiKeyGrantRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): ApiKeyGrantRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_api_key_grants_f16
         WHERE tenant_id = ? AND id = ? LIMIT 1`,
      )
      .get(tenantId, id) as ApiKeyGrantRow | undefined;
    return row ?? null;
  }

  public findByKeyHash(tenantId: string, keyHash: string): ApiKeyGrantRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_api_key_grants_f16
         WHERE tenant_id = ? AND key_hash = ? LIMIT 1`,
      )
      .get(tenantId, keyHash) as ApiKeyGrantRow | undefined;
    return row ?? null;
  }

  public listByTenant(
    tenantId: string,
    limit = 20,
    cursor?: string,
  ): { items: ApiKeyGrantRow[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_api_key_grants_f16
               WHERE tenant_id = ? AND id < ?
               ORDER BY id DESC LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_api_key_grants_f16
               WHERE tenant_id = ?
               ORDER BY id DESC LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as ApiKeyGrantRow[];

    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;
    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): ApiKeyGrantRow[] {
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_api_key_grants_f16
         WHERE tenant_id = ? ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as ApiKeyGrantRow[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_api_key_grants_f16
         WHERE tenant_id = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(params: InsertApiKeyGrantParams): ApiKeyGrantRow {
    this.db
      .prepare(
        `INSERT INTO advance_grok_api_key_grants_f16 (
          id, tenant_id, idempotency_key, payload_hash, key_prefix, key_hash,
          scopes_json, contract_version, status, version, payload_json, result_json,
          prev_checksum, audit_checksum, degraded_fallback_used, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.tenantId,
        params.idempotencyKey,
        params.payloadHash,
        params.keyPrefix,
        params.keyHash,
        params.scopesJson,
        params.contractVersion,
        params.status,
        params.payloadJson,
        params.resultJson,
        params.prevChecksum,
        params.auditChecksum,
        params.degradedFallbackUsed ? 1 : 0,
        params.expiresAt,
        params.createdAt,
        params.updatedAt,
      );
    return this.findById(params.tenantId, params.id)!;
  }

  public updateWithOptimisticLock(params: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    status: string;
    scopesJson: string;
    resultJson: string;
    auditChecksum: string;
    updatedAt: string;
  }): { outcome: "updated"; row: ApiKeyGrantRow } | { outcome: "not_found" | "conflict" } {
    const existing = this.findById(params.tenantId, params.id);
    if (!existing) {
      return { outcome: "not_found" };
    }
    const res = this.db
      .prepare(
        `UPDATE advance_grok_api_key_grants_f16
         SET status = ?, scopes_json = ?, result_json = ?, audit_checksum = ?,
             version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        params.status,
        params.scopesJson,
        params.resultJson,
        params.auditChecksum,
        params.updatedAt,
        params.tenantId,
        params.id,
        params.expectedVersion,
      );
    if (Number(res.changes) === 0) {
      return { outcome: "conflict" };
    }
    return { outcome: "updated", row: this.findById(params.tenantId, params.id)! };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_api_key_grants_f16
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
