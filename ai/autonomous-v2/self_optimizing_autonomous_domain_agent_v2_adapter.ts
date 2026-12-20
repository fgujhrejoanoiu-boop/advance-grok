import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch7-runtime.ts";
import type {
  AutonomousAgentRunRecord,
  AutonomousDomain,
  AutonomousRunStatus,
} from "./self_optimizing_autonomous_domain_agent_v2_schema.ts";

interface RawAutonomousRunRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  domain: string;
  step_count: number;
  reward_score: number;
  spinup_ms: number;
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

function mapRow(row: RawAutonomousRunRow): AutonomousAgentRunRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    domain: row.domain as AutonomousDomain,
    stepCount: Number(row.step_count),
    rewardScore: Number(row.reward_score),
    spinupMs: Number(row.spinup_ms),
    status: row.status as AutonomousRunStatus,
    version: Number(row.version),
    payloadJson: row.payload_json,
    resultJson: row.result_json,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AutonomousAgentV2Repository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): AutonomousAgentRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, domain, step_count,
                reward_score, spinup_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_autonomous_agent_runs_f35
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as RawAutonomousRunRow | undefined;
    return row ? mapRow(row) : null;
  }

  public findById(tenantId: string, id: string): AutonomousAgentRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, domain, step_count,
                reward_score, spinup_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_autonomous_agent_runs_f35
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as RawAutonomousRunRow | undefined;
    return row ? mapRow(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50): AutonomousAgentRunRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, domain, step_count,
                reward_score, spinup_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_autonomous_agent_runs_f35
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as RawAutonomousRunRow[];
    return rows.map(mapRow);
  }

  public listAllForAudit(tenantId?: string): AutonomousAgentRunRecord[] {
    if (tenantId) {
      const rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, domain, step_count,
                  reward_score, spinup_ms, status, version, payload_json, result_json,
                  prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
           FROM advance_grok_autonomous_agent_runs_f35
           WHERE tenant_id = ?
           ORDER BY rowid ASC`,
        )
        .all(tenantId) as unknown as RawAutonomousRunRow[];
      return rows.map(mapRow);
    }
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, domain, step_count,
                reward_score, spinup_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_autonomous_agent_runs_f35
         ORDER BY rowid ASC`,
      )
      .all() as unknown as RawAutonomousRunRow[];
    return rows.map(mapRow);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_autonomous_agent_runs_f35
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  public insert(record: AutonomousAgentRunRecord): AutonomousAgentRunRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_autonomous_agent_runs_f35 (
           id, tenant_id, idempotency_key, payload_hash, domain, step_count,
           reward_score, spinup_ms, status, version, payload_json, result_json,
           prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.domain,
        record.stepCount,
        record.rewardScore,
        record.spinupMs,
        record.status,
        record.version,
        record.payloadJson,
        record.resultJson,
        record.prevChecksum,
        record.auditChecksum,
        record.degradedFallbackUsed ? 1 : 0,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  public updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    nextStatus: AutonomousRunStatus,
    nextAuditChecksum: string,
    updatedAt: string,
  ): AutonomousAgentRunRecord | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_autonomous_agent_runs_f35
         SET status = ?, version = version + 1, audit_checksum = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(nextStatus, nextAuditChecksum, updatedAt, tenantId, id, expectedVersion);
    if (Number(result.changes) === 0) {
      return null;
    }
    return this.findById(tenantId, id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_autonomous_agent_runs_f35
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
