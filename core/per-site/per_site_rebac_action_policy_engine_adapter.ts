import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch2-runtime.ts";
import type {
  PerSiteDeliveryRow,
  PerSitePolicyRow,
  PerSiteRuleRow,
} from "./per_site_rebac_action_policy_engine_schema.ts";

export interface UpdatePerSitePolicyRowInput {
  tenantId: string;
  id: string;
  expectedVersion: number;
  policyEffect: string;
  status: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

export class PerSitePolicyRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): PerSitePolicyRow | undefined {
    return this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, site_origin, policy_effect,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f07_state_f07
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as PerSitePolicyRow | undefined;
  }

  public findById(tenantId: string, id: string): PerSitePolicyRow | undefined {
    return this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, site_origin, policy_effect,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f07_state_f07
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as PerSitePolicyRow | undefined;
  }

  public listByTenant(tenantId: string, limit = 50): PerSitePolicyRow[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    return this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, site_origin, policy_effect,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f07_state_f07
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as PerSitePolicyRow[];
  }

  public listAllChronological(tenantId: string): PerSitePolicyRow[] {
    return this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, site_origin, policy_effect,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_core_f07_state_f07
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as PerSitePolicyRow[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_core_f07_state_f07
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insertWithDelivery(row: PerSitePolicyRow, delivery?: PerSiteDeliveryRow): void {
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO advance_grok_core_f07_state_f07 (
             id, tenant_id, idempotency_key, payload_hash, site_origin, policy_effect,
             status, version, payload_json, result_json, prev_checksum, audit_checksum,
             degraded_fallback_used, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.id,
          row.tenant_id,
          row.idempotency_key,
          row.payload_hash,
          row.site_origin,
          row.policy_effect,
          row.status,
          row.version,
          row.payload_json,
          row.result_json,
          row.prev_checksum,
          row.audit_checksum,
          row.degraded_fallback_used,
          row.created_at,
          row.updated_at,
        );

      if (delivery) {
        this.db
          .prepare(
            `INSERT INTO advance_grok_f07_deliveries (
               delivery_id, policy_id, tenant_id, attempt_number,
               target_url, signature_hex, delivery_status, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            delivery.delivery_id,
            delivery.policy_id,
            delivery.tenant_id,
            delivery.attempt_number,
            delivery.target_url,
            delivery.signature_hex,
            delivery.delivery_status,
            delivery.created_at,
          );
      }

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  public findDeliveryByAttempt(
    policyId: string,
    attemptNumber: number,
  ): PerSiteDeliveryRow | undefined {
    return this.db
      .prepare(
        `SELECT delivery_id, policy_id, tenant_id, attempt_number,
                target_url, signature_hex, delivery_status, created_at
         FROM advance_grok_f07_deliveries
         WHERE policy_id = ? AND attempt_number = ?
         LIMIT 1`,
      )
      .get(policyId, attemptNumber) as PerSiteDeliveryRow | undefined;
  }

  public insertDeliveryIdempotent(
    delivery: PerSiteDeliveryRow,
  ): { row: PerSiteDeliveryRow; inserted: boolean } {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO advance_grok_f07_deliveries (
           delivery_id, policy_id, tenant_id, attempt_number,
           target_url, signature_hex, delivery_status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        delivery.delivery_id,
        delivery.policy_id,
        delivery.tenant_id,
        delivery.attempt_number,
        delivery.target_url,
        delivery.signature_hex,
        delivery.delivery_status,
        delivery.created_at,
      );

    if (Number(result.changes) > 0) {
      return { row: delivery, inserted: true };
    }

    const existing = this.findDeliveryByAttempt(delivery.policy_id, delivery.attempt_number);
    return { row: existing ?? delivery, inserted: false };
  }

  public listDeliveries(tenantId: string, policyId: string): PerSiteDeliveryRow[] {
    return this.db
      .prepare(
        `SELECT delivery_id, policy_id, tenant_id, attempt_number,
                target_url, signature_hex, delivery_status, created_at
         FROM advance_grok_f07_deliveries
         WHERE tenant_id = ? AND policy_id = ?
         ORDER BY attempt_number ASC, rowid ASC`,
      )
      .all(tenantId, policyId) as unknown as PerSiteDeliveryRow[];
  }

  public upsertSiteRule(row: PerSiteRuleRow): PerSiteRuleRow {
    this.db
      .prepare(
        `INSERT INTO advance_grok_f07_site_rules (
           rule_id, tenant_id, site_pattern, principal_role, action,
           effect, priority, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, site_pattern, principal_role, action)
         DO UPDATE SET
           effect = excluded.effect,
           priority = excluded.priority,
           version = advance_grok_f07_site_rules.version + 1,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.rule_id,
        row.tenant_id,
        row.site_pattern,
        row.principal_role,
        row.action,
        row.effect,
        row.priority,
        row.version,
        row.created_at,
        row.updated_at,
      );

    const persisted = this.db
      .prepare(
        `SELECT rule_id, tenant_id, site_pattern, principal_role, action,
                effect, priority, version, created_at, updated_at
         FROM advance_grok_f07_site_rules
         WHERE tenant_id = ? AND site_pattern = ? AND principal_role = ? AND action = ?
         LIMIT 1`,
      )
      .get(row.tenant_id, row.site_pattern, row.principal_role, row.action) as
      | PerSiteRuleRow
      | undefined;

    return persisted ?? row;
  }

  public listSiteRules(tenantId: string): PerSiteRuleRow[] {
    return this.db
      .prepare(
        `SELECT rule_id, tenant_id, site_pattern, principal_role, action,
                effect, priority, version, created_at, updated_at
         FROM advance_grok_f07_site_rules
         WHERE tenant_id = ?
         ORDER BY priority DESC, updated_at DESC, rowid DESC`,
      )
      .all(tenantId) as unknown as PerSiteRuleRow[];
  }

  public deleteSiteRule(tenantId: string, ruleId: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_f07_site_rules
         WHERE tenant_id = ? AND rule_id = ?`,
      )
      .run(tenantId, ruleId);
    return Number(result.changes) > 0;
  }

  public updateWithOptimisticLock(input: UpdatePerSitePolicyRowInput): boolean {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_core_f07_state_f07
         SET policy_effect = ?,
             status = ?,
             version = version + 1,
             result_json = ?,
             prev_checksum = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        input.policyEffect,
        input.status,
        input.resultJson,
        input.prevChecksum,
        input.auditChecksum,
        input.updatedAt,
        input.tenantId,
        input.id,
        input.expectedVersion,
      );
    return Number(result.changes) > 0;
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_core_f07_state_f07
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
