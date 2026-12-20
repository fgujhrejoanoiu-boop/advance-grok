import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch4-runtime.ts";
import type {
  BillingEntitlementRecord,
  BillingEntitlementStatus,
  PlanTier,
  UsageWindowRecord,
} from "./stripe_usage_metering_self_serve_billing_schema.ts";

interface BillingEntitlementRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  plan_tier: string;
  billing_window: string;
  quota_limit: number;
  usage_consumed: number;
  stripe_event_id: string | null;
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

interface UsageWindowRow {
  id: string;
  tenant_id: string;
  entitlement_id: string;
  window_start: string;
  window_end: string;
  metric_name: string;
  units: number;
  stripe_signature_verified: number;
  created_at: string;
}

function mapEntitlementRow(row: BillingEntitlementRow): BillingEntitlementRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    planTier: row.plan_tier as PlanTier,
    billingWindow: row.billing_window,
    quotaLimit: Number(row.quota_limit),
    usageConsumed: Number(row.usage_consumed),
    stripeEventId: row.stripe_event_id ?? null,
    status: row.status as BillingEntitlementStatus,
    version: Number(row.version),
    payloadJson: row.payload_json,
    resultJson: row.result_json,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapUsageWindowRow(row: UsageWindowRow): UsageWindowRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    entitlementId: row.entitlement_id,
    windowStart: row.window_start,
    windowEnd: row.window_end,
    metricName: row.metric_name,
    units: Number(row.units),
    stripeSignatureVerified: Number(row.stripe_signature_verified) !== 0,
    createdAt: row.created_at,
  };
}

export interface UpdateEntitlementOptimisticInput {
  tenantId: string;
  id: string;
  expectedVersion: number;
  planTier?: PlanTier;
  quotaLimit?: number;
  status?: BillingEntitlementStatus;
  stripeEventId?: string | null;
  resultJson?: string;
  updatedAt: string;
}

export interface IncrementUsageInput {
  tenantId: string;
  id: string;
  units: number;
  updatedAt: string;
}

export class BillingEntitlementRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): BillingEntitlementRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, plan_tier, billing_window,
                quota_limit, usage_consumed, stripe_event_id, status, version,
                payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_billing_entitlements_f20
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as unknown as BillingEntitlementRow | undefined;

    return row ? mapEntitlementRow(row) : null;
  }

  public findById(tenantId: string, id: string): BillingEntitlementRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, plan_tier, billing_window,
                quota_limit, usage_consumed, stripe_event_id, status, version,
                payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_billing_entitlements_f20
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as unknown as BillingEntitlementRow | undefined;

    return row ? mapEntitlementRow(row) : null;
  }

  public listByTenant(
    tenantId: string,
    options?: { cursor?: string; limit?: number },
  ): { items: BillingEntitlementRecord[]; nextCursor: string | null } {
    const limit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 20)));
    const fetchLimit = limit + 1;
    let rows: BillingEntitlementRow[];

    if (options?.cursor && options.cursor.trim().length > 0) {
      const cursorRow = this.db
        .prepare(
          `SELECT created_at, id
           FROM advance_grok_billing_entitlements_f20
           WHERE tenant_id = ? AND id = ?
           LIMIT 1`,
        )
        .get(tenantId, options.cursor.trim()) as unknown as
        | { created_at: string; id: string }
        | undefined;

      if (cursorRow) {
        rows = this.db
          .prepare(
            `SELECT id, tenant_id, idempotency_key, payload_hash, plan_tier, billing_window,
                    quota_limit, usage_consumed, stripe_event_id, status, version,
                    payload_json, result_json, prev_checksum, audit_checksum,
                    degraded_fallback_used, created_at, updated_at
             FROM advance_grok_billing_entitlements_f20
             WHERE tenant_id = ?
               AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(
            tenantId,
            cursorRow.created_at,
            cursorRow.created_at,
            cursorRow.id,
            fetchLimit,
          ) as unknown as BillingEntitlementRow[];
      } else {
        rows = [];
      }
    } else {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, plan_tier, billing_window,
                  quota_limit, usage_consumed, stripe_event_id, status, version,
                  payload_json, result_json, prev_checksum, audit_checksum,
                  degraded_fallback_used, created_at, updated_at
           FROM advance_grok_billing_entitlements_f20
           WHERE tenant_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, fetchLimit) as unknown as BillingEntitlementRow[];
    }

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map(mapEntitlementRow);
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;
    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): BillingEntitlementRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, plan_tier, billing_window,
                quota_limit, usage_consumed, stripe_event_id, status, version,
                payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_billing_entitlements_f20
         WHERE tenant_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as BillingEntitlementRow[];

    return rows.map(mapEntitlementRow);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_billing_entitlements_f20
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;

    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(record: BillingEntitlementRecord): BillingEntitlementRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_billing_entitlements_f20 (
           id, tenant_id, idempotency_key, payload_hash, plan_tier, billing_window,
           quota_limit, usage_consumed, stripe_event_id, status, version,
           payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.planTier,
        record.billingWindow,
        record.quotaLimit,
        record.usageConsumed,
        record.stripeEventId,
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
    input: UpdateEntitlementOptimisticInput,
  ): BillingEntitlementRecord | null {
    const existing = this.findById(input.tenantId, input.id);
    if (!existing) {
      return null;
    }

    const nextPlanTier = input.planTier ?? existing.planTier;
    const nextQuotaLimit = input.quotaLimit ?? existing.quotaLimit;
    const nextStatus = input.status ?? existing.status;
    const nextStripeEventId =
      input.stripeEventId !== undefined ? input.stripeEventId : existing.stripeEventId;
    const nextResultJson = input.resultJson ?? existing.resultJson;

    const result = this.db
      .prepare(
        `UPDATE advance_grok_billing_entitlements_f20
         SET plan_tier = ?,
             quota_limit = ?,
             status = ?,
             stripe_event_id = ?,
             result_json = ?,
             version = version + 1,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        nextPlanTier,
        nextQuotaLimit,
        nextStatus,
        nextStripeEventId,
        nextResultJson,
        input.updatedAt,
        input.tenantId,
        input.id,
        input.expectedVersion,
      );

    if (Number(result.changes) === 0) {
      return null;
    }

    return this.findById(input.tenantId, input.id);
  }

  public incrementUsage(input: IncrementUsageInput): BillingEntitlementRecord | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_billing_entitlements_f20
         SET usage_consumed = usage_consumed + ?,
             version = version + 1,
             updated_at = ?
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(Math.max(0, Math.trunc(input.units)), input.updatedAt, input.tenantId, input.id);

    if (Number(result.changes) === 0) {
      return null;
    }

    return this.findById(input.tenantId, input.id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_billing_entitlements_f20
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);

    return Number(result.changes) > 0;
  }

  public insertUsageWindow(record: UsageWindowRecord): UsageWindowRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_f20_usage_windows (
           id, tenant_id, entitlement_id, window_start, window_end,
           metric_name, units, stripe_signature_verified, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.entitlementId,
        record.windowStart,
        record.windowEnd,
        record.metricName,
        Math.max(0, Math.trunc(record.units)),
        record.stripeSignatureVerified ? 1 : 0,
        record.createdAt,
      );

    return record;
  }

  public listUsageWindows(tenantId: string, entitlementId: string): UsageWindowRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, entitlement_id, window_start, window_end,
                metric_name, units, stripe_signature_verified, created_at
         FROM advance_grok_f20_usage_windows
         WHERE tenant_id = ? AND entitlement_id = ?
         ORDER BY window_start ASC, created_at ASC`,
      )
      .all(tenantId, entitlementId) as unknown as UsageWindowRow[];

    return rows.map(mapUsageWindowRow);
  }

  public sumWindowUsage(tenantId: string, entitlementId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(units), 0) AS total
         FROM advance_grok_f20_usage_windows
         WHERE tenant_id = ? AND entitlement_id = ?`,
      )
      .get(tenantId, entitlementId) as unknown as { total: number } | undefined;

    return Number(row?.total ?? 0);
  }
}
