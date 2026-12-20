import type { DatabaseSync } from "node:sqlite";
import type { CostCircuitBreakerRecord } from "./token_proxy_gb_browser_min_circuit_breaker_schema.ts";

interface CostCircuitBreakerRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  session_id: string;
  tokens_used: number;
  proxy_gb_used: number;
  browser_min_used: number;
  cap_tripped: number;
  checkpoint_id: string | null;
  breaker_receipt_hmac: string;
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

function mapRow(row: CostCircuitBreakerRow): CostCircuitBreakerRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    sessionId: row.session_id,
    tokensUsed: Number(row.tokens_used),
    proxyGbUsed: Number(row.proxy_gb_used),
    browserMinUsed: Number(row.browser_min_used),
    capTripped: Boolean(row.cap_tripped),
    checkpointId: row.checkpoint_id ?? null,
    breakerReceiptHmac: row.breaker_receipt_hmac,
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

export class CostCircuitBreakerRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): CostCircuitBreakerRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_cost_circuit_breakers_f61
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as unknown as CostCircuitBreakerRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(tenantId: string, id: string): CostCircuitBreakerRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_cost_circuit_breakers_f61
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as unknown as CostCircuitBreakerRow | undefined;
    return row ? mapRow(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: CostCircuitBreakerRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_cost_circuit_breakers_f61
               WHERE tenant_id = ? AND id < ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_cost_circuit_breakers_f61
               WHERE tenant_id = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as CostCircuitBreakerRow[];

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    return {
      items: slice.map(mapRow),
      nextCursor: hasMore ? (slice[slice.length - 1]?.id ?? null) : null,
    };
  }

  listChronologicalByTenant(tenantId: string): CostCircuitBreakerRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_cost_circuit_breakers_f61
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as CostCircuitBreakerRow[];
    return rows.map(mapRow);
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_cost_circuit_breakers_f61
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? null;
  }

  insert(record: CostCircuitBreakerRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_cost_circuit_breakers_f61 (
           id, tenant_id, idempotency_key, payload_hash, session_id, tokens_used,
           proxy_gb_used, browser_min_used, cap_tripped, checkpoint_id,
           breaker_receipt_hmac, status, version, payload_json, result_json,
           prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.sessionId,
        record.tokensUsed,
        record.proxyGbUsed,
        record.browserMinUsed,
        record.capTripped ? 1 : 0,
        record.checkpointId,
        record.breakerReceiptHmac,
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

  updateStatusWithVersion(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    result: Record<string, unknown>,
    updatedAt: string,
  ): CostCircuitBreakerRecord | null {
    const res = this.db
      .prepare(
        `UPDATE advance_grok_cost_circuit_breakers_f61
         SET status = ?, result_json = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, JSON.stringify(result), updatedAt, tenantId, id, expectedVersion);
    if (res.changes === 0) return null;
    return this.findById(tenantId, id);
  }

  deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_cost_circuit_breakers_f61
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
