import type { DatabaseSync } from "node:sqlite";
import type {
  BundleStatus,
  ComplianceRegime,
  I18nBundleRow,
  TextDirection,
} from "./full_i18n_rtl_regional_compliance_pack_schema.ts";

export interface InsertI18nBundleParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  locale: string;
  direction: TextDirection;
  complianceRegime: ComplianceRegime;
  gzipBytes: number;
  status: BundleStatus;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export class I18nComplianceRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): I18nBundleRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_i18n_override_bundles_f33
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as I18nBundleRow | undefined;
    return row;
  }

  public findById(tenantId: string, id: string): I18nBundleRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_i18n_override_bundles_f33
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as I18nBundleRow | undefined;
    return row;
  }

  public listByTenant(tenantId: string, limit = 50, locale?: string): I18nBundleRow[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    if (locale) {
      return this.db
        .prepare(
          `SELECT * FROM advance_grok_i18n_override_bundles_f33
           WHERE tenant_id = ? AND locale = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(tenantId, locale, safeLimit) as unknown as I18nBundleRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_i18n_override_bundles_f33
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as I18nBundleRow[];
  }

  public listAllForAudit(tenantId?: string): I18nBundleRow[] {
    if (tenantId) {
      return this.db
        .prepare(
          `SELECT * FROM advance_grok_i18n_override_bundles_f33
           WHERE tenant_id = ?
           ORDER BY rowid ASC`,
        )
        .all(tenantId) as unknown as I18nBundleRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_i18n_override_bundles_f33
         ORDER BY rowid ASC`,
      )
      .all() as unknown as I18nBundleRow[];
  }

  public getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_i18n_override_bundles_f33
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? null;
  }

  public insert(params: InsertI18nBundleParams): I18nBundleRow {
    this.db
      .prepare(
        `INSERT INTO advance_grok_i18n_override_bundles_f33 (
          id, tenant_id, idempotency_key, payload_hash, locale, direction,
          compliance_regime, gzip_bytes, status, version, payload_json,
          result_json, prev_checksum, audit_checksum, degraded_fallback_used,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.tenantId,
        params.idempotencyKey,
        params.payloadHash,
        params.locale,
        params.direction,
        params.complianceRegime,
        params.gzipBytes,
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
      throw new Error(`Failed to read back inserted i18n bundle ${params.id}`);
    }
    return inserted;
  }

  public updateWithOptimisticLock(params: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    status: BundleStatus;
    updatedAt: string;
  }): { ok: true; row: I18nBundleRow } | { ok: false; reason: "not_found" | "conflict" } {
    const existing = this.findById(params.tenantId, params.id);
    if (!existing) {
      return { ok: false, reason: "not_found" };
    }
    if (existing.version !== params.expectedVersion) {
      return { ok: false, reason: "conflict" };
    }
    const result = this.db
      .prepare(
        `UPDATE advance_grok_i18n_override_bundles_f33
         SET status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(params.status, params.updatedAt, params.tenantId, params.id, params.expectedVersion);

    if (Number(result.changes) === 0) {
      return { ok: false, reason: "conflict" };
    }
    const updated = this.findById(params.tenantId, params.id);
    if (!updated) {
      return { ok: false, reason: "not_found" };
    }
    return { ok: true, row: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_i18n_override_bundles_f33
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
