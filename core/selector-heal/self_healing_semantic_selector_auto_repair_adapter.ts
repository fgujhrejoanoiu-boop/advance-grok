import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch9-runtime.ts";
import type {
  CreateSelectorRepairInput,
  SelectorRepairRecord,
  SelectorRepairResult,
  SelectorRepairStatus,
} from "./self_healing_semantic_selector_auto_repair_schema.ts";

interface SelectorRepairRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  broken_selector: string;
  repaired_selector: string;
  confidence_score: number;
  pre_click_assert_passed: number;
  repair_receipt_hmac: string;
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

function mapRow(row: SelectorRepairRow): SelectorRepairRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    brokenSelector: row.broken_selector,
    repairedSelector: row.repaired_selector,
    confidenceScore: row.confidence_score,
    preClickAssertPassed: row.pre_click_assert_passed === 1,
    repairReceiptHmac: row.repair_receipt_hmac,
    status: row.status as SelectorRepairStatus,
    version: row.version,
    payload: JSON.parse(row.payload_json) as CreateSelectorRepairInput,
    result: JSON.parse(row.result_json) as SelectorRepairResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SelectorAutoRepairRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public insert(record: SelectorRepairRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO advance_grok_selector_auto_repairs_f43 (
        id,
        tenant_id,
        idempotency_key,
        payload_hash,
        broken_selector,
        repaired_selector,
        confidence_score,
        pre_click_assert_passed,
        repair_receipt_hmac,
        status,
        version,
        payload_json,
        result_json,
        prev_checksum,
        audit_checksum,
        degraded_fallback_used,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      record.id,
      record.tenantId,
      record.idempotencyKey,
      record.payloadHash,
      record.brokenSelector,
      record.repairedSelector,
      record.confidenceScore,
      record.preClickAssertPassed ? 1 : 0,
      record.repairReceiptHmac,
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

  public findById(tenantId: string, id: string): SelectorRepairRecord | null {
    const stmt = this.db.prepare(`
      SELECT *
      FROM advance_grok_selector_auto_repairs_f43
      WHERE tenant_id = ? AND id = ?
      LIMIT 1
    `);
    const row = stmt.get(tenantId, id) as unknown as SelectorRepairRow | undefined;
    return row ? mapRow(row) : null;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): SelectorRepairRecord | null {
    const stmt = this.db.prepare(`
      SELECT *
      FROM advance_grok_selector_auto_repairs_f43
      WHERE tenant_id = ? AND idempotency_key = ?
      LIMIT 1
    `);
    const row = stmt.get(tenantId, idempotencyKey) as unknown as SelectorRepairRow | undefined;
    return row ? mapRow(row) : null;
  }

  public listByTenant(
    tenantId: string,
    limit = 50,
    offset = 0,
  ): SelectorRepairRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));
    const stmt = this.db.prepare(`
      SELECT *
      FROM advance_grok_selector_auto_repairs_f43
      WHERE tenant_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ? OFFSET ?
    `);
    const rows = stmt.all(tenantId, safeLimit, safeOffset) as unknown as SelectorRepairRow[];
    return rows.map(mapRow);
  }

  public listAuditChronological(tenantId: string): SelectorRepairRecord[] {
    const stmt = this.db.prepare(`
      SELECT *
      FROM advance_grok_selector_auto_repairs_f43
      WHERE tenant_id = ?
      ORDER BY rowid ASC
    `);
    const rows = stmt.all(tenantId) as unknown as SelectorRepairRow[];
    return rows.map(mapRow);
  }

  public getLatestChecksum(tenantId: string): string {
    const stmt = this.db.prepare(`
      SELECT audit_checksum
      FROM advance_grok_selector_auto_repairs_f43
      WHERE tenant_id = ?
      ORDER BY rowid DESC
      LIMIT 1
    `);
    const row = stmt.get(tenantId) as unknown as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  public updateStatusWithVersion(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: SelectorRepairStatus,
    updatedAt: string,
  ): SelectorRepairRecord | null {
    const stmt = this.db.prepare(`
      UPDATE advance_grok_selector_auto_repairs_f43
      SET status = ?, version = version + 1, updated_at = ?
      WHERE tenant_id = ? AND id = ? AND version = ?
    `);
    const info = stmt.run(status, updatedAt, tenantId, id, expectedVersion);
    if (Number(info.changes) !== 1) {
      return null;
    }
    return this.findById(tenantId, id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const stmt = this.db.prepare(`
      DELETE FROM advance_grok_selector_auto_repairs_f43
      WHERE tenant_id = ? AND id = ?
    `);
    const info = stmt.run(tenantId, id);
    return Number(info.changes) === 1;
  }
}
