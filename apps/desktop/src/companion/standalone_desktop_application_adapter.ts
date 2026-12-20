import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../../../server/prod/batch8-runtime.ts";
import type { DesktopProfileRow } from "./standalone_desktop_application_schema.ts";

export interface InsertDesktopProfileRow {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  platformOs: string;
  deviceId: string;
  airGappedMode: boolean;
  vaultCiphertextB64: string;
  updaterSignatureHmac: string;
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

export class DesktopCompanionRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public getLatestAuditChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_desktop_companion_profiles_f39
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): DesktopProfileRow | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_desktop_companion_profiles_f39
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as DesktopProfileRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): DesktopProfileRow | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_desktop_companion_profiles_f39
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as DesktopProfileRow | undefined;
    return row ?? null;
  }

  public listByTenant(tenantId: string, limit = 50): DesktopProfileRow[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_desktop_companion_profiles_f39
         WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as DesktopProfileRow[];
    return rows;
  }

  public listAuditChainRows(tenantId: string): DesktopProfileRow[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_desktop_companion_profiles_f39
         WHERE tenant_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as DesktopProfileRow[];
    return rows;
  }

  public insert(input: InsertDesktopProfileRow): DesktopProfileRow {
    this.db
      .prepare(
        `INSERT INTO advance_grok_desktop_companion_profiles_f39 (
          id,
          tenant_id,
          idempotency_key,
          payload_hash,
          platform_os,
          device_id,
          air_gapped_mode,
          vault_ciphertext_b64,
          updater_signature_hmac,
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
        input.id,
        input.tenantId,
        input.idempotencyKey,
        input.payloadHash,
        input.platformOs,
        input.deviceId,
        input.airGappedMode ? 1 : 0,
        input.vaultCiphertextB64,
        input.updaterSignatureHmac,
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
    const created = this.findById(input.tenantId, input.id);
    if (!created) {
      throw new Error(`Failed to load inserted desktop profile ${input.id}`);
    }
    return created;
  }

  public updateStatusOptimistic(input: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    status: string;
    resultJson: string;
    updatedAt: string;
  }): { kind: "updated"; row: DesktopProfileRow } | { kind: "not_found" } | { kind: "conflict"; currentVersion: number } {
    const existing = this.findById(input.tenantId, input.id);
    if (!existing) {
      return { kind: "not_found" };
    }
    const res = this.db
      .prepare(
        `UPDATE advance_grok_desktop_companion_profiles_f39
         SET status = ?,
             version = version + 1,
             result_json = ?,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        input.status,
        input.resultJson,
        input.updatedAt,
        input.tenantId,
        input.id,
        input.expectedVersion,
      );
    if (Number(res.changes) === 0) {
      const latest = this.findById(input.tenantId, input.id);
      if (!latest) {
        return { kind: "not_found" };
      }
      return { kind: "conflict", currentVersion: latest.version };
    }
    const updated = this.findById(input.tenantId, input.id);
    if (!updated) {
      return { kind: "not_found" };
    }
    return { kind: "updated", row: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_desktop_companion_profiles_f39
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
