import type { DatabaseSync } from "node:sqlite";
import { computeAuditChecksum, GENESIS_CHECKSUM } from "../../server/prod/batch1-runtime.ts";

export interface SelfHealingSelectorRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  selector_signature: string;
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

export interface InsertSelectorRowInput {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  selectorSignature: string;
  status: string;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateSelectorRowInput {
  id: string;
  tenantId: string;
  expectedVersion: number;
  payloadHash: string;
  selectorSignature: string;
  status: string;
  payloadJson: string;
  resultJson: string;
  auditChecksum: string;
  updatedAt: string;
}

export type OptimisticUpdateResult =
  | { updated: true; row: SelfHealingSelectorRow }
  | { updated: false; reason: "not_found" | "version_conflict" };

interface OrderedChecksumRow {
  rowid: number;
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  status: string;
  prev_checksum: string;
  audit_checksum: string;
}

const SELECT_COLUMNS = `
  id,
  tenant_id,
  idempotency_key,
  payload_hash,
  selector_signature,
  status,
  version,
  payload_json,
  result_json,
  prev_checksum,
  audit_checksum,
  degraded_fallback_used,
  created_at,
  updated_at
`;

export class SelfHealingSelectorRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): SelfHealingSelectorRow | null {
    const row = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM advance_grok_core_f05_state_f05
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as SelfHealingSelectorRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): SelfHealingSelectorRow | null {
    const row = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM advance_grok_core_f05_state_f05
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as SelfHealingSelectorRow | undefined;
    return row ?? null;
  }

  public listByTenant(tenantId: string, limit = 100): SelfHealingSelectorRow[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM advance_grok_core_f05_state_f05
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as SelfHealingSelectorRow[];
  }

  public listChronologicalByTenant(tenantId: string, limit?: number): SelfHealingSelectorRow[] {
    if (limit !== undefined) {
      const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit)));
      return this.db
        .prepare(
          `SELECT ${SELECT_COLUMNS}
           FROM advance_grok_core_f05_state_f05
           WHERE tenant_id = ?
           ORDER BY rowid ASC
           LIMIT ?`,
        )
        .all(tenantId, safeLimit) as unknown as SelfHealingSelectorRow[];
    }
    return this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM advance_grok_core_f05_state_f05
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as SelfHealingSelectorRow[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_core_f05_state_f05
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(input: InsertSelectorRowInput): SelfHealingSelectorRow {
    this.db
      .prepare(
        `INSERT INTO advance_grok_core_f05_state_f05 (
           id,
           tenant_id,
           idempotency_key,
           payload_hash,
           selector_signature,
           status,
           version,
           payload_json,
           result_json,
           prev_checksum,
           audit_checksum,
           degraded_fallback_used,
           created_at,
           updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.idempotencyKey,
        input.payloadHash,
        input.selectorSignature,
        input.status,
        input.version,
        input.payloadJson,
        input.resultJson,
        input.prevChecksum,
        input.auditChecksum,
        input.degradedFallbackUsed ? 1 : 0,
        input.createdAt,
        input.updatedAt,
      );

    const inserted = this.findById(input.tenantId, input.id);
    if (!inserted) {
      throw new Error(`Failed to reload inserted selector policy ${input.id}.`);
    }
    return inserted;
  }

  public updateWithOptimisticLock(input: UpdateSelectorRowInput): OptimisticUpdateResult {
    const existing = this.findById(input.tenantId, input.id);
    if (!existing) {
      return { updated: false, reason: "not_found" };
    }

    const result = this.db
      .prepare(
        `UPDATE advance_grok_core_f05_state_f05
         SET payload_hash = ?,
             selector_signature = ?,
             status = ?,
             version = version + 1,
             payload_json = ?,
             result_json = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        input.payloadHash,
        input.selectorSignature,
        input.status,
        input.payloadJson,
        input.resultJson,
        input.auditChecksum,
        input.updatedAt,
        input.id,
        input.tenantId,
        input.expectedVersion,
      );

    if (Number(result.changes) === 0) {
      return { updated: false, reason: "version_conflict" };
    }

    this.relinkSubsequentChecksums(input.tenantId, input.id);

    const reloaded = this.findById(input.tenantId, input.id);
    if (!reloaded) {
      return { updated: false, reason: "not_found" };
    }
    return { updated: true, row: reloaded };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_core_f05_state_f05
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }

  private relinkSubsequentChecksums(tenantId: string, updatedId: string): void {
    const rows = this.db
      .prepare(
        `SELECT rowid, id, tenant_id, idempotency_key, payload_hash, status, prev_checksum, audit_checksum
         FROM advance_grok_core_f05_state_f05
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as OrderedChecksumRow[];

    const updatedIndex = rows.findIndex((row) => row.id === updatedId);
    if (updatedIndex < 0 || updatedIndex >= rows.length - 1) {
      return;
    }

    let prevChecksum = rows[updatedIndex].audit_checksum;
    const updateStmt = this.db.prepare(
      `UPDATE advance_grok_core_f05_state_f05
       SET prev_checksum = ?, audit_checksum = ?
       WHERE id = ? AND tenant_id = ?`,
    );

    for (let i = updatedIndex + 1; i < rows.length; i += 1) {
      const current = rows[i];
      const nextChecksum = computeAuditChecksum(
        prevChecksum,
        current.tenant_id,
        current.idempotency_key,
        current.payload_hash,
        current.status,
      );
      updateStmt.run(prevChecksum, nextChecksum, current.id, tenantId);
      prevChecksum = nextChecksum;
    }
  }
}
