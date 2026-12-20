import type { DatabaseSync } from "node:sqlite";
import type { ActionGraphReplayRecord } from "./deterministic_action_graph_cached_replay_schema.ts";

interface ActionGraphReplayRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  portal_key: string;
  dag_sha256: string;
  cache_hit: number;
  zero_llm_replay_ratio: number;
  replay_receipt_hmac: string;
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

function mapRow(row: ActionGraphReplayRow): ActionGraphReplayRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    portalKey: row.portal_key,
    dagSha256: row.dag_sha256,
    cacheHit: Boolean(row.cache_hit),
    zeroLlmReplayRatio: Number(row.zero_llm_replay_ratio),
    replayReceiptHmac: row.replay_receipt_hmac,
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

export class ActionGraphReplayRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): ActionGraphReplayRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_action_graph_replays_f42
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as ActionGraphReplayRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(tenantId: string, id: string): ActionGraphReplayRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_action_graph_replays_f42
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as ActionGraphReplayRow | undefined;
    return row ? mapRow(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: ActionGraphReplayRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_action_graph_replays_f42
               WHERE tenant_id = ? AND id < ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_action_graph_replays_f42
               WHERE tenant_id = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as ActionGraphReplayRow[];

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    return {
      items: slice.map(mapRow),
      nextCursor: hasMore ? (slice[slice.length - 1]?.id ?? null) : null,
    };
  }

  listChronologicalByTenant(tenantId: string): ActionGraphReplayRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_action_graph_replays_f42
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as ActionGraphReplayRow[];
    return rows.map(mapRow);
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_action_graph_replays_f42
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum?: string } | undefined;
    return row?.audit_checksum ?? null;
  }

  insert(record: ActionGraphReplayRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_action_graph_replays_f42 (
           id, tenant_id, idempotency_key, payload_hash, portal_key, dag_sha256,
           cache_hit, zero_llm_replay_ratio, replay_receipt_hmac, status, version,
           payload_json, result_json, prev_checksum, audit_checksum, degraded_fallback_used,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.portalKey,
        record.dagSha256,
        record.cacheHit ? 1 : 0,
        record.zeroLlmReplayRatio,
        record.replayReceiptHmac,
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
  ): ActionGraphReplayRecord | null {
    const info = this.db
      .prepare(
        `UPDATE advance_grok_action_graph_replays_f42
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
        `DELETE FROM advance_grok_action_graph_replays_f42
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(info.changes) > 0;
  }
}
