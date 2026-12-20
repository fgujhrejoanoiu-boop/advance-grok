import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch3-runtime.ts";
import type {
  CiSuiteEvaluationResult,
  CiSuiteRunRecord,
  CiSuiteRunStatus,
  CreateCiSuiteRunInput,
} from "./automated_contract_load_regression_ci_suite_schema.ts";

interface CiSuiteRunRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  suite_name: string;
  target_ref: string;
  pass_rate: number;
  p95_ms: number;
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

export interface UpdateCiSuiteRunOptimisticInput {
  id: string;
  tenantId: string;
  expectedVersion: number;
  status: CiSuiteRunStatus;
  result: CiSuiteEvaluationResult;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

function mapRowToRecord(row: CiSuiteRunRow): CiSuiteRunRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    suiteName: row.suite_name,
    targetRef: row.target_ref,
    passRate: Number(row.pass_rate),
    p95Ms: Number(row.p95_ms),
    status: row.status as CiSuiteRunStatus,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as CreateCiSuiteRunInput,
    result: JSON.parse(row.result_json) as CiSuiteEvaluationResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class CiRegressionRunRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): CiSuiteRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, suite_name, target_ref,
                pass_rate, p95_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_ci_regression_runs_f15
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as CiSuiteRunRow | undefined;

    return row ? mapRowToRecord(row) : null;
  }

  public findById(tenantId: string, id: string): CiSuiteRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, suite_name, target_ref,
                pass_rate, p95_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_ci_regression_runs_f15
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as CiSuiteRunRow | undefined;

    return row ? mapRowToRecord(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50, suiteName?: string): CiSuiteRunRecord[] {
    const safeLimit = Math.min(200, Math.max(1, Math.trunc(limit)));
    if (suiteName && suiteName.trim().length > 0) {
      const rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, suite_name, target_ref,
                  pass_rate, p95_ms, status, version, payload_json, result_json,
                  prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
           FROM advance_grok_ci_regression_runs_f15
           WHERE tenant_id = ? AND suite_name = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(tenantId, suiteName.trim(), safeLimit) as unknown as CiSuiteRunRow[];
      return rows.map(mapRowToRecord);
    }

    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, suite_name, target_ref,
                pass_rate, p95_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_ci_regression_runs_f15
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as CiSuiteRunRow[];
    return rows.map(mapRowToRecord);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_ci_regression_runs_f15
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;

    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(record: CiSuiteRunRecord): CiSuiteRunRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_ci_regression_runs_f15 (
           id, tenant_id, idempotency_key, payload_hash, suite_name, target_ref,
           pass_rate, p95_ms, status, version, payload_json, result_json,
           prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.suiteName,
        record.targetRef,
        record.passRate,
        record.p95Ms,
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

    return record;
  }

  public updateWithOptimisticLock(input: UpdateCiSuiteRunOptimisticInput): CiSuiteRunRecord | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_ci_regression_runs_f15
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

    if (Number(result.changes) === 0) {
      return null;
    }

    return this.findById(input.tenantId, input.id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_ci_regression_runs_f15
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);

    return Number(result.changes) > 0;
  }
}
