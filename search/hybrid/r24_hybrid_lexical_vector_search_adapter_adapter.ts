import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch3-runtime.ts";
import type {
  CreateHybridSearchInput,
  HybridSearchRecord,
  HybridSearchResult,
  HybridSearchStatus,
} from "./r24_hybrid_lexical_vector_search_adapter_schema.ts";

interface HybridSearchRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  index_name: string;
  query_hash: string;
  top_k: number;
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

export interface HybridSearchInsertInput {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  indexName: string;
  queryHash: string;
  topK: number;
  status: HybridSearchStatus;
  payload: CreateHybridSearchInput;
  result: HybridSearchResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HybridSearchUpdateInput {
  id: string;
  tenantId: string;
  expectedVersion: number;
  status: HybridSearchStatus;
  result: HybridSearchResult;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

export type OptimisticUpdateOutcome =
  | { ok: true; record: HybridSearchRecord }
  | { ok: false; reason: "not_found" | "version_conflict"; currentVersion?: number };

function isHybridSearchStatus(value: string): value is HybridSearchStatus {
  return (
    value === "completed" ||
    value === "archived" ||
    value === "flagged" ||
    value === "degraded_fallback"
  );
}

function mapRowToRecord(row: HybridSearchRow): HybridSearchRecord {
  const payload = JSON.parse(row.payload_json) as CreateHybridSearchInput;
  const result = JSON.parse(row.result_json) as HybridSearchResult;
  const status: HybridSearchStatus = isHybridSearchStatus(row.status)
    ? row.status
    : "completed";

  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    indexName: row.index_name,
    queryHash: row.query_hash,
    topK: Number(row.top_k),
    status,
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

export class HybridSearchRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): HybridSearchRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, index_name, query_hash,
                top_k, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_hybrid_search_f14
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as unknown as HybridSearchRow | undefined;

    return row ? mapRowToRecord(row) : null;
  }

  public findById(tenantId: string, id: string): HybridSearchRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, index_name, query_hash,
                top_k, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_hybrid_search_f14
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as unknown as HybridSearchRow | undefined;

    return row ? mapRowToRecord(row) : null;
  }

  public listByTenant(
    tenantId: string,
    limit = 50,
    indexName?: string,
  ): HybridSearchRecord[] {
    const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    if (indexName && indexName.trim().length > 0) {
      const rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, index_name, query_hash,
                  top_k, status, version, payload_json, result_json, prev_checksum,
                  audit_checksum, degraded_fallback_used, created_at, updated_at
           FROM advance_grok_hybrid_search_f14
           WHERE tenant_id = ? AND index_name = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(tenantId, indexName.trim(), boundedLimit) as unknown as HybridSearchRow[];
      return rows.map(mapRowToRecord);
    }

    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, index_name, query_hash,
                top_k, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_hybrid_search_f14
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, boundedLimit) as unknown as HybridSearchRow[];

    return rows.map(mapRowToRecord);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_hybrid_search_f14
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;

    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(input: HybridSearchInsertInput): HybridSearchRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_hybrid_search_f14 (
           id, tenant_id, idempotency_key, payload_hash, index_name, query_hash,
           top_k, status, version, payload_json, result_json, prev_checksum,
           audit_checksum, degraded_fallback_used, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.idempotencyKey,
        input.payloadHash,
        input.indexName,
        input.queryHash,
        input.topK,
        input.status,
        JSON.stringify(input.payload),
        JSON.stringify(input.result),
        input.prevChecksum,
        input.auditChecksum,
        input.degradedFallbackUsed ? 1 : 0,
        input.createdAt,
        input.updatedAt,
      );

    const created = this.findById(input.tenantId, input.id);
    if (!created) {
      throw new Error(`Failed to read back inserted hybrid search record ${input.id}.`);
    }
    return created;
  }

  public updateWithOptimisticLock(input: HybridSearchUpdateInput): OptimisticUpdateOutcome {
    const res = this.db
      .prepare(
        `UPDATE advance_grok_hybrid_search_f14
         SET status = ?,
             version = version + 1,
             result_json = ?,
             prev_checksum = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        input.status,
        JSON.stringify(input.result),
        input.prevChecksum,
        input.auditChecksum,
        input.updatedAt,
        input.id,
        input.tenantId,
        input.expectedVersion,
      );

    if (Number(res.changes) === 0) {
      const existing = this.findById(input.tenantId, input.id);
      if (!existing) {
        return { ok: false, reason: "not_found" };
      }
      return {
        ok: false,
        reason: "version_conflict",
        currentVersion: existing.version,
      };
    }

    const updated = this.findById(input.tenantId, input.id);
    if (!updated) {
      return { ok: false, reason: "not_found" };
    }
    return { ok: true, record: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_hybrid_search_f14
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);

    return Number(res.changes) > 0;
  }
}
