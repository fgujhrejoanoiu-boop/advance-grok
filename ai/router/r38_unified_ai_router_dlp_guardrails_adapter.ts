import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch2-runtime.ts";
import type {
  AiRouteStatus,
  AiRoutingTraceRecord,
  ModelTier,
  StoredAiRoutePayload,
  StoredAiRouteResult,
} from "./r38_unified_ai_router_dlp_guardrails_schema.ts";

interface AiRoutingTraceRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  selected_model: string;
  dlp_redactions: number;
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

export interface InsertAiRoutingTraceInput {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  selectedModel: ModelTier;
  dlpRedactions: number;
  status: AiRouteStatus;
  payload: StoredAiRoutePayload;
  result: StoredAiRouteResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateAiRoutingTraceLockInput {
  id: string;
  tenantId: string;
  expectedVersion: number;
  status: AiRouteStatus;
  result: StoredAiRouteResult;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

export type OptimisticLockUpdateResult =
  | { updated: true; record: AiRoutingTraceRecord }
  | { updated: false; reason: "not_found" }
  | { updated: false; reason: "version_conflict"; currentVersion: number };

export class UnifiedAiRouterRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private mapRow(row: AiRoutingTraceRow): AiRoutingTraceRecord {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      payloadHash: row.payload_hash,
      selectedModel: row.selected_model as ModelTier,
      dlpRedactions: Number(row.dlp_redactions),
      status: row.status as AiRouteStatus,
      version: Number(row.version),
      payload: JSON.parse(row.payload_json) as StoredAiRoutePayload,
      result: JSON.parse(row.result_json) as StoredAiRouteResult,
      prevChecksum: row.prev_checksum,
      auditChecksum: row.audit_checksum,
      degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): AiRoutingTraceRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, selected_model, dlp_redactions,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_ai_routing_traces_f10
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as AiRoutingTraceRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  public findById(tenantId: string, id: string): AiRoutingTraceRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, selected_model, dlp_redactions,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_ai_routing_traces_f10
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as AiRoutingTraceRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50): AiRoutingTraceRecord[] {
    const safeLimit = Math.min(200, Math.max(1, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, selected_model, dlp_redactions,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_ai_routing_traces_f10
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as AiRoutingTraceRow[];
    return rows.map((row) => this.mapRow(row));
  }

  public listAllChronological(tenantId: string): AiRoutingTraceRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, selected_model, dlp_redactions,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_ai_routing_traces_f10
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as AiRoutingTraceRow[];
    return rows.map((row) => this.mapRow(row));
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_ai_routing_traces_f10
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  public insert(input: InsertAiRoutingTraceInput): AiRoutingTraceRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_ai_routing_traces_f10 (
           id, tenant_id, idempotency_key, payload_hash, selected_model, dlp_redactions,
           status, version, payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.idempotencyKey,
        input.payloadHash,
        input.selectedModel,
        input.dlpRedactions,
        input.status,
        JSON.stringify(input.payload),
        JSON.stringify(input.result),
        input.prevChecksum,
        input.auditChecksum,
        input.degradedFallbackUsed ? 1 : 0,
        input.createdAt,
        input.updatedAt,
      );

    return {
      id: input.id,
      tenantId: input.tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash: input.payloadHash,
      selectedModel: input.selectedModel,
      dlpRedactions: input.dlpRedactions,
      status: input.status,
      version: 1,
      payload: input.payload,
      result: input.result,
      prevChecksum: input.prevChecksum,
      auditChecksum: input.auditChecksum,
      degradedFallbackUsed: input.degradedFallbackUsed,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt,
    };
  }

  public updateWithOptimisticLock(
    input: UpdateAiRoutingTraceLockInput,
  ): OptimisticLockUpdateResult {
    const res = this.db
      .prepare(
        `UPDATE advance_grok_ai_routing_traces_f10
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
        return { updated: false, reason: "not_found" };
      }
      return { updated: false, reason: "version_conflict", currentVersion: existing.version };
    }

    const updated = this.findById(input.tenantId, input.id);
    if (!updated) {
      return { updated: false, reason: "not_found" };
    }
    return { updated: true, record: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_ai_routing_traces_f10
         WHERE id = ? AND tenant_id = ?`,
      )
      .run(id, tenantId);
    return Number(res.changes) > 0;
  }
}
