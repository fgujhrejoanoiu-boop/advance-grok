import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch7-runtime.ts";
import type { InstalledExtensionRecord } from "./sandboxed_plugin_marketplace_hook_runtime_schema.ts";

export interface InsertExtensionParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  pluginId: string;
  pluginVersion: string;
  capabilitiesJson: string;
  coldStartMs: number;
  status: string;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface OptimisticUpdateParams {
  id: string;
  tenantId: string;
  expectedVersion: number;
  status: string;
  resultJson: string;
  auditChecksum: string;
  updatedAt: string;
}

export class SandboxedPluginRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): InstalledExtensionRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, plugin_id, plugin_version,
                capabilities_json, cold_start_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_installed_extensions_f32
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as InstalledExtensionRecord | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): InstalledExtensionRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, plugin_id, plugin_version,
                capabilities_json, cold_start_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_installed_extensions_f32
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as InstalledExtensionRecord | undefined;
    return row ?? null;
  }

  public listByTenant(tenantId: string, limit = 50): InstalledExtensionRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    return this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, plugin_id, plugin_version,
                capabilities_json, cold_start_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_installed_extensions_f32
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as InstalledExtensionRecord[];
  }

  public listAllForAudit(tenantId: string): InstalledExtensionRecord[] {
    return this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, plugin_id, plugin_version,
                capabilities_json, cold_start_ms, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_installed_extensions_f32
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as InstalledExtensionRecord[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_installed_extensions_f32
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(params: InsertExtensionParams): InstalledExtensionRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_installed_extensions_f32 (
           id, tenant_id, idempotency_key, payload_hash, plugin_id, plugin_version,
           capabilities_json, cold_start_ms, status, version, payload_json, result_json,
           prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.tenantId,
        params.idempotencyKey,
        params.payloadHash,
        params.pluginId,
        params.pluginVersion,
        params.capabilitiesJson,
        params.coldStartMs,
        params.status,
        params.payloadJson,
        params.resultJson,
        params.prevChecksum,
        params.auditChecksum,
        params.degradedFallbackUsed ? 1 : 0,
        params.createdAt,
        params.updatedAt,
      );

    const inserted = this.findById(params.tenantId, params.id);
    if (!inserted) {
      throw new Error(`Failed to reload inserted extension ${params.id}`);
    }
    return inserted;
  }

  public updateWithOptimisticLock(params: OptimisticUpdateParams): InstalledExtensionRecord | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_installed_extensions_f32
         SET status = ?,
             version = version + 1,
             result_json = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        params.status,
        params.resultJson,
        params.auditChecksum,
        params.updatedAt,
        params.tenantId,
        params.id,
        params.expectedVersion,
      );

    if (Number(result.changes) === 0) {
      return null;
    }
    return this.findById(params.tenantId, params.id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_installed_extensions_f32
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
