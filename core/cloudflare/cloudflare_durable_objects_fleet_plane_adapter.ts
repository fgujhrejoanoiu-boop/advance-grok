import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch2-runtime.ts";

export interface FleetPlaneStateRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  shard_key: string;
  query_plan_hash: string;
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

interface FleetPlaneCursorRow extends FleetPlaneStateRow {
  seq_rowid: number;
}

export class CloudflareFleetPlaneRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): FleetPlaneStateRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_core_f06_state_f06
         WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as FleetPlaneStateRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): FleetPlaneStateRow | null {
    const row = this.db
      .prepare(`SELECT * FROM advance_grok_core_f06_state_f06 WHERE tenant_id = ? AND id = ? LIMIT 1`)
      .get(tenantId, id) as FleetPlaneStateRow | undefined;
    return row ?? null;
  }

  public listByTenant(tenantId: string, limit = 50): FleetPlaneStateRow[] {
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_core_f06_state_f06
         WHERE tenant_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(tenantId, limit) as unknown as FleetPlaneStateRow[];
  }

  public listByTenantWithCursor(
    tenantId: string,
    options?: { cursor?: string; limit?: number },
  ): { rows: FleetPlaneStateRow[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 20)));
    let cursorRowId: number | null = null;
    if (options?.cursor) {
      const decoded = Number.parseInt(
        Buffer.from(options.cursor, "base64url").toString("utf8"),
        10,
      );
      if (Number.isInteger(decoded) && decoded > 0) {
        cursorRowId = decoded;
      }
    }

    const fetched = (
      cursorRowId !== null
        ? this.db
            .prepare(
              `SELECT *, rowid AS seq_rowid FROM advance_grok_core_f06_state_f06
               WHERE tenant_id = ? AND rowid < ?
               ORDER BY rowid DESC LIMIT ?`,
            )
            .all(tenantId, cursorRowId, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT *, rowid AS seq_rowid FROM advance_grok_core_f06_state_f06
               WHERE tenant_id = ?
               ORDER BY rowid DESC LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as FleetPlaneCursorRow[];

    const hasMore = fetched.length > safeLimit;
    const pageRows = hasMore ? fetched.slice(0, safeLimit) : fetched;
    const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : undefined;
    const nextCursor =
      hasMore && lastRow ? Buffer.from(String(lastRow.seq_rowid), "utf8").toString("base64url") : null;

    const rows: FleetPlaneStateRow[] = pageRows.map(({ seq_rowid: _seq, ...rest }) => rest);
    return { rows, nextCursor };
  }

  public listAllChronological(tenantId: string): FleetPlaneStateRow[] {
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_core_f06_state_f06
         WHERE tenant_id = ? ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as FleetPlaneStateRow[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_core_f06_state_f06
         WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(row: FleetPlaneStateRow): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_core_f06_state_f06 (
          id, tenant_id, idempotency_key, payload_hash, shard_key, query_plan_hash,
          status, version, payload_json, result_json, prev_checksum, audit_checksum,
          degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.shard_key,
        row.query_plan_hash,
        row.status,
        row.version,
        row.payload_json,
        row.result_json,
        row.prev_checksum,
        row.audit_checksum,
        row.degraded_fallback_used,
        row.created_at,
        row.updated_at,
      );
  }

  public updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: { status: string; resultJson: string; auditChecksum: string; updatedAt: string },
  ): { outcome: "updated"; row: FleetPlaneStateRow } | { outcome: "conflict" | "not_found" } {
    const existing = this.findById(tenantId, id);
    if (!existing) return { outcome: "not_found" };
    if (existing.version !== expectedVersion) return { outcome: "conflict" };

    const res = this.db
      .prepare(
        `UPDATE advance_grok_core_f06_state_f06
         SET status = ?, version = version + 1, result_json = ?, audit_checksum = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        patch.status,
        patch.resultJson,
        patch.auditChecksum,
        patch.updatedAt,
        tenantId,
        id,
        expectedVersion,
      );

    if (Number(res.changes) === 0) return { outcome: "conflict" };
    const updated = this.findById(tenantId, id);
    if (!updated) return { outcome: "not_found" };
    return { outcome: "updated", row: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM advance_grok_core_f06_state_f06 WHERE tenant_id = ? AND id = ?`)
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
