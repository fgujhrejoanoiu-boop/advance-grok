import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch3-runtime.ts";
import type {
  WorkflowBridgeRecord,
  WorkflowBridgeStatus,
  WorkflowStepRecord,
  WorkflowStepStatus,
} from "./r03_cloudevents_durable_workflow_bridge_schema.ts";

interface WorkflowBridgeRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  workflow_id: string;
  event_type: string;
  step_state: string;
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

interface WorkflowStepRow {
  step_id: string;
  bridge_id: string;
  tenant_id: string;
  step_name: string;
  step_status: string;
  created_at: string;
}

export interface OptimisticUpdateBridgeInput {
  tenantId: string;
  id: string;
  expectedVersion: number;
  status: WorkflowBridgeStatus;
  stepState: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

function mapBridgeRow(row: WorkflowBridgeRow): WorkflowBridgeRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    workflowId: row.workflow_id,
    eventType: row.event_type,
    stepState: row.step_state,
    status: row.status as WorkflowBridgeStatus,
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

function mapStepRow(row: WorkflowStepRow): WorkflowStepRecord {
  return {
    stepId: row.step_id,
    bridgeId: row.bridge_id,
    tenantId: row.tenant_id,
    stepName: row.step_name,
    stepStatus: row.step_status as WorkflowStepStatus,
    createdAt: row.created_at,
  };
}

function mapBridgeStatusToStepStatus(status: WorkflowBridgeStatus): WorkflowStepStatus {
  if (status === "completed") return "completed";
  if (status === "compensated") return "compensated";
  if (status === "failed") return "failed";
  if (status === "running") return "running";
  if (status === "degraded_fallback") return "degraded_fallback";
  return "pending";
}

export class WorkflowBridgeRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec("PRAGMA foreign_keys = ON;");
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): WorkflowBridgeRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, workflow_id, event_type,
                step_state, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_workflow_bridge_f13
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as WorkflowBridgeRow | undefined;
    return row ? mapBridgeRow(row) : null;
  }

  public findById(tenantId: string, id: string): WorkflowBridgeRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, workflow_id, event_type,
                step_state, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_workflow_bridge_f13
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as WorkflowBridgeRow | undefined;
    return row ? mapBridgeRow(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50): WorkflowBridgeRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, workflow_id, event_type,
                step_state, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_workflow_bridge_f13
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as WorkflowBridgeRow[];
    return rows.map(mapBridgeRow);
  }

  public listSteps(tenantId: string, bridgeId: string): WorkflowStepRecord[] {
    const rows = this.db
      .prepare(
        `SELECT step_id, bridge_id, tenant_id, step_name, step_status, created_at
         FROM advance_grok_workflow_steps_f13
         WHERE tenant_id = ? AND bridge_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId, bridgeId) as unknown as WorkflowStepRow[];
    return rows.map(mapStepRow);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_workflow_bridge_f13
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insertWithSteps(record: WorkflowBridgeRecord, steps: readonly WorkflowStepRecord[]): void {
    const insertBridge = this.db.prepare(
      `INSERT INTO advance_grok_workflow_bridge_f13 (
         id, tenant_id, idempotency_key, payload_hash, workflow_id, event_type,
         step_state, status, version, payload_json, result_json, prev_checksum,
         audit_checksum, degraded_fallback_used, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertStep = this.db.prepare(
      `INSERT INTO advance_grok_workflow_steps_f13 (
         step_id, bridge_id, tenant_id, step_name, step_status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    );

    this.db.exec("BEGIN");
    try {
      insertBridge.run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.workflowId,
        record.eventType,
        record.stepState,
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

      for (const step of steps) {
        insertStep.run(
          step.stepId,
          step.bridgeId,
          step.tenantId,
          step.stepName,
          step.stepStatus,
          step.createdAt,
        );
      }

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  public updateWithOptimisticLock(input: OptimisticUpdateBridgeInput): WorkflowBridgeRecord | null {
    this.db.exec("BEGIN");
    try {
      const outcome = this.db
        .prepare(
          `UPDATE advance_grok_workflow_bridge_f13
           SET status = ?,
               step_state = ?,
               version = version + 1,
               result_json = ?,
               prev_checksum = ?,
               audit_checksum = ?,
               updated_at = ?
           WHERE id = ? AND tenant_id = ? AND version = ?`,
        )
        .run(
          input.status,
          input.stepState,
          input.resultJson,
          input.prevChecksum,
          input.auditChecksum,
          input.updatedAt,
          input.id,
          input.tenantId,
          input.expectedVersion,
        );

      if (Number(outcome.changes) === 0) {
        this.db.exec("ROLLBACK");
        return null;
      }

      const nextStepStatus = mapBridgeStatusToStepStatus(input.status);
      this.db
        .prepare(
          `UPDATE advance_grok_workflow_steps_f13
           SET step_status = ?
           WHERE bridge_id = ? AND tenant_id = ?`,
        )
        .run(nextStepStatus, input.id, input.tenantId);

      this.db.exec("COMMIT");
      return this.findById(input.tenantId, input.id);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  public deleteById(tenantId: string, id: string): boolean {
    const outcome = this.db
      .prepare(
        `DELETE FROM advance_grok_workflow_bridge_f13
         WHERE id = ? AND tenant_id = ?`,
      )
      .run(id, tenantId);
    return Number(outcome.changes) > 0;
  }
}
