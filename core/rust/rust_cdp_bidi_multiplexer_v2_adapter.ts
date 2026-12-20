import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch1-runtime.ts";

export interface MultiplexerStateRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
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

export interface MultiplexerCheckpointRow {
  checkpoint_id: string;
  state_id: string;
  tenant_id: string;
  step_index: number;
  node_id: string;
  checksum: string;
  created_at: string;
}

export class MultiplexerStateRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): MultiplexerStateRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_core_f01_state_f01
         WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as MultiplexerStateRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): MultiplexerStateRow | null {
    const row = this.db
      .prepare(`SELECT * FROM advance_grok_core_f01_state_f01 WHERE tenant_id = ? AND id = ? LIMIT 1`)
      .get(tenantId, id) as MultiplexerStateRow | undefined;
    return row ?? null;
  }

  public listByTenant(tenantId: string, limit = 50): MultiplexerStateRow[] {
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_core_f01_state_f01
         WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(tenantId, limit) as unknown as MultiplexerStateRow[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_core_f01_state_f01
         WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insertWithCheckpoints(
    row: MultiplexerStateRow,
    checkpoints: readonly MultiplexerCheckpointRow[],
  ): void {
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO advance_grok_core_f01_state_f01 (
            id, tenant_id, idempotency_key, payload_hash, status, version,
            payload_json, result_json, prev_checksum, audit_checksum,
            degraded_fallback_used, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.id,
          row.tenant_id,
          row.idempotency_key,
          row.payload_hash,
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

      const cpStmt = this.db.prepare(
        `INSERT INTO advance_grok_f01_checkpoints (
          checkpoint_id, state_id, tenant_id, step_index, node_id, checksum, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const cp of checkpoints) {
        cpStmt.run(
          cp.checkpoint_id,
          cp.state_id,
          cp.tenant_id,
          cp.step_index,
          cp.node_id,
          cp.checksum,
          cp.created_at,
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public listCheckpoints(tenantId: string, stateId: string): MultiplexerCheckpointRow[] {
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_f01_checkpoints
         WHERE tenant_id = ? AND state_id = ? ORDER BY step_index ASC`,
      )
      .all(tenantId, stateId) as unknown as MultiplexerCheckpointRow[];
  }

  public updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: { status: string; resultJson: string; auditChecksum: string; updatedAt: string },
  ): { outcome: "updated"; row: MultiplexerStateRow } | { outcome: "conflict" | "not_found" } {
    const existing = this.findById(tenantId, id);
    if (!existing) return { outcome: "not_found" };
    if (existing.version !== expectedVersion) return { outcome: "conflict" };

    const res = this.db
      .prepare(
        `UPDATE advance_grok_core_f01_state_f01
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
      .prepare(`DELETE FROM advance_grok_core_f01_state_f01 WHERE tenant_id = ? AND id = ?`)
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
