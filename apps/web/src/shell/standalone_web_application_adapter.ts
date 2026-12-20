import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../../../server/prod/batch8-runtime.ts";
import type {
  BillingTier,
  ShellRoute,
  WebSessionStatus,
  WebWorkspaceSessionRecord,
} from "./standalone_web_application_schema.ts";

interface WebWorkspaceSessionRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  user_id: string;
  billing_tier: string;
  active_route: string;
  lcp_ms: number;
  session_hmac: string;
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

function mapRowToRecord(row: WebWorkspaceSessionRow): WebWorkspaceSessionRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    userId: row.user_id,
    billingTier: row.billing_tier as BillingTier,
    activeRoute: row.active_route as ShellRoute,
    lcpMs: Number(row.lcp_ms),
    sessionHmac: row.session_hmac,
    status: row.status as WebSessionStatus,
    version: Number(row.version),
    payloadJson: row.payload_json,
    resultJson: row.result_json,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Boolean(row.degraded_fallback_used),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class WebWorkspaceSessionRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): WebWorkspaceSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_web_workspace_sessions_f38
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as WebWorkspaceSessionRow | undefined;
    return row ? mapRowToRecord(row) : null;
  }

  public findById(tenantId: string, id: string): WebWorkspaceSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_web_workspace_sessions_f38
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as WebWorkspaceSessionRow | undefined;
    return row ? mapRowToRecord(row) : null;
  }

  public listByTenant(
    tenantId: string,
    limit = 50,
    userId?: string,
  ): WebWorkspaceSessionRecord[] {
    const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    if (userId && userId.trim().length > 0) {
      const rows = this.db
        .prepare(
          `SELECT * FROM advance_grok_web_workspace_sessions_f38
           WHERE tenant_id = ? AND user_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, userId.trim(), boundedLimit) as unknown as WebWorkspaceSessionRow[];
      return rows.map(mapRowToRecord);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_web_workspace_sessions_f38
         WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(tenantId, boundedLimit) as unknown as WebWorkspaceSessionRow[];
    return rows.map(mapRowToRecord);
  }

  public listChronologicalByTenant(tenantId: string): WebWorkspaceSessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_web_workspace_sessions_f38
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as WebWorkspaceSessionRow[];
    return rows.map(mapRowToRecord);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_web_workspace_sessions_f38
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(record: WebWorkspaceSessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_web_workspace_sessions_f38 (
          id,
          tenant_id,
          idempotency_key,
          payload_hash,
          user_id,
          billing_tier,
          active_route,
          lcp_ms,
          session_hmac,
          status,
          version,
          payload_json,
          result_json,
          prev_checksum,
          audit_checksum,
          degraded_fallback_used,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.userId,
        record.billingTier,
        record.activeRoute,
        record.lcpMs,
        record.sessionHmac,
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
  }

  public updateStatusOptimistic(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: WebSessionStatus,
    updatedAt: string,
  ):
    | { kind: "updated"; record: WebWorkspaceSessionRecord }
    | { kind: "not_found" }
    | { kind: "conflict"; currentVersion: number } {
    const existing = this.findById(tenantId, id);
    if (!existing) {
      return { kind: "not_found" };
    }
    if (existing.version !== expectedVersion) {
      return { kind: "conflict", currentVersion: existing.version };
    }
    const nextVersion = existing.version + 1;
    const result = this.db
      .prepare(
        `UPDATE advance_grok_web_workspace_sessions_f38
         SET status = ?, version = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, nextVersion, updatedAt, tenantId, id, expectedVersion);

    if (Number(result.changes ?? 0) === 0) {
      const latest = this.findById(tenantId, id);
      if (!latest) return { kind: "not_found" };
      return { kind: "conflict", currentVersion: latest.version };
    }

    const updated = this.findById(tenantId, id);
    if (!updated) {
      return { kind: "not_found" };
    }
    return { kind: "updated", record: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_web_workspace_sessions_f38
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes ?? 0) > 0;
  }
}
