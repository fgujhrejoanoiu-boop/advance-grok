import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch4-runtime.ts";
import type {
  CreateOnboardingSessionInput,
  OnboardingProgressRecord,
  OnboardingProgressResult,
  OnboardingProgressRow,
  OnboardingStage,
  TemplateId,
} from "./zero_friction_importer_interactive_templates_schema.ts";

export interface ListOnboardingOptions {
  cursor?: string;
  limit?: number;
  stage?: OnboardingStage;
}

export interface ListOnboardingPage {
  items: OnboardingProgressRecord[];
  nextCursor: string | null;
}

export interface UpdateOnboardingStageRowInput {
  id: string;
  tenantId: string;
  expectedVersion: number;
  currentStage: OnboardingStage;
  completionPct: number;
  result: OnboardingProgressResult;
  updatedAt: string;
}

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ createdAt, id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "createdAt" in parsed &&
      "id" in parsed &&
      typeof (parsed as { createdAt: unknown }).createdAt === "string" &&
      typeof (parsed as { id: unknown }).id === "string"
    ) {
      return {
        createdAt: (parsed as { createdAt: string }).createdAt,
        id: (parsed as { id: string }).id,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function mapRowToRecord(row: OnboardingProgressRow): OnboardingProgressRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    templateId: row.template_id as TemplateId,
    currentStage: row.current_stage as OnboardingStage,
    completionPct: Number(row.completion_pct),
    status: row.status,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as CreateOnboardingSessionInput,
    result: JSON.parse(row.result_json) as OnboardingProgressResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class OnboardingProgressRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): OnboardingProgressRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, template_id, current_stage,
                completion_pct, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_onboarding_progress_f19
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as OnboardingProgressRow | undefined;

    return row ? mapRowToRecord(row) : null;
  }

  public findById(tenantId: string, id: string): OnboardingProgressRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, template_id, current_stage,
                completion_pct, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_onboarding_progress_f19
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as OnboardingProgressRow | undefined;

    return row ? mapRowToRecord(row) : null;
  }

  public listByTenant(tenantId: string, options?: ListOnboardingOptions): ListOnboardingPage {
    const rawLimit = options?.limit ?? 25;
    const limit = Math.max(1, Math.min(100, Math.trunc(rawLimit)));
    const fetchLimit = limit + 1;
    const decoded = options?.cursor ? decodeCursor(options.cursor) : null;
    const stage = options?.stage;

    const conditions: string[] = ["tenant_id = ?"];
    const params: Array<string | number> = [tenantId];

    if (stage) {
      conditions.push("current_stage = ?");
      params.push(stage);
    }

    if (decoded) {
      conditions.push("(created_at < ? OR (created_at = ? AND id < ?))");
      params.push(decoded.createdAt, decoded.createdAt, decoded.id);
    }

    params.push(fetchLimit);

    const sql = `
      SELECT id, tenant_id, idempotency_key, payload_hash, template_id, current_stage,
             completion_pct, status, version, payload_json, result_json, prev_checksum,
             audit_checksum, degraded_fallback_used, created_at, updated_at
      FROM advance_grok_onboarding_progress_f19
      WHERE ${conditions.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `;

    const rows = this.db.prepare(sql).all(...params) as unknown as OnboardingProgressRow[];
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const items = slice.map((row) => mapRowToRecord(row));
    const lastItem = items[items.length - 1];
    const nextCursor = hasMore && lastItem ? encodeCursor(lastItem.createdAt, lastItem.id) : null;

    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): OnboardingProgressRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, template_id, current_stage,
                completion_pct, status, version, payload_json, result_json, prev_checksum,
                audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_onboarding_progress_f19
         WHERE tenant_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as OnboardingProgressRow[];

    return rows.map((row) => mapRowToRecord(row));
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_onboarding_progress_f19
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;

    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(record: OnboardingProgressRecord): OnboardingProgressRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_onboarding_progress_f19 (
           id, tenant_id, idempotency_key, payload_hash, template_id, current_stage,
           completion_pct, status, version, payload_json, result_json, prev_checksum,
           audit_checksum, degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.templateId,
        record.currentStage,
        record.completionPct,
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

  public updateWithOptimisticLock(
    input: UpdateOnboardingStageRowInput,
  ): OnboardingProgressRecord | null {
    const outcome = this.db
      .prepare(
        `UPDATE advance_grok_onboarding_progress_f19
         SET current_stage = ?,
             completion_pct = ?,
             version = version + 1,
             result_json = ?,
             updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        input.currentStage,
        input.completionPct,
        JSON.stringify(input.result),
        input.updatedAt,
        input.id,
        input.tenantId,
        input.expectedVersion,
      );

    if (Number(outcome.changes) === 0) {
      return null;
    }

    return this.findById(input.tenantId, input.id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const outcome = this.db
      .prepare(
        `DELETE FROM advance_grok_onboarding_progress_f19
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);

    return Number(outcome.changes) > 0;
  }
}
