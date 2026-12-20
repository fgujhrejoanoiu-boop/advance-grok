import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch6-runtime.ts";
import type {
  RebacTupleRecord,
  ScimProtocol,
  ScimRole,
  ScimSyncRow,
  ScimSyncStatus,
} from "./sso_saml_oidc_scim_immutable_audit_log_schema.ts";

export interface InsertTupleInput {
  subjectId: string;
  relation: ScimRole;
  objectRef: string;
}

export interface InsertScimSyncInput {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  protocol: ScimProtocol;
  idpIssuer: string;
  externalGroupId: string;
  targetResource: string;
  propagationMs: number;
  status: ScimSyncStatus;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  nowIso: string;
  tuples: readonly InsertTupleInput[];
}

export interface UpdateScimSyncParams {
  id: string;
  tenantId: string;
  expectedVersion: number;
  status: ScimSyncStatus;
  payloadJson: string;
  resultJson: string;
  propagationMs: number;
  auditChecksum: string;
  updatedAt: string;
  replaceTuples?: readonly InsertTupleInput[];
}

export class EnterpriseSsoScimRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): ScimSyncRow | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, protocol, idp_issuer,
                external_group_id, target_resource, propagation_ms, status, version,
                payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_enterprise_scim_sync_f27
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as ScimSyncRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): ScimSyncRow | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, protocol, idp_issuer,
                external_group_id, target_resource, propagation_ms, status, version,
                payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_enterprise_scim_sync_f27
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as ScimSyncRow | undefined;
    return row ?? null;
  }

  public listByTenant(
    tenantId: string,
    limit = 20,
    cursor?: string,
  ): { items: ScimSyncRow[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    let rows: ScimSyncRow[];
    if (cursor && cursor.length > 0) {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, protocol, idp_issuer,
                  external_group_id, target_resource, propagation_ms, status, version,
                  payload_json, result_json, prev_checksum, audit_checksum,
                  degraded_fallback_used, created_at, updated_at
           FROM advance_grok_enterprise_scim_sync_f27
           WHERE tenant_id = ? AND created_at < ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, cursor, safeLimit + 1) as unknown as ScimSyncRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, protocol, idp_issuer,
                  external_group_id, target_resource, propagation_ms, status, version,
                  payload_json, result_json, prev_checksum, audit_checksum,
                  degraded_fallback_used, created_at, updated_at
           FROM advance_grok_enterprise_scim_sync_f27
           WHERE tenant_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, safeLimit + 1) as unknown as ScimSyncRow[];
    }
    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const last = items.length > 0 ? items[items.length - 1] : undefined;
    return {
      items,
      nextCursor: hasMore && last ? last.created_at : null,
    };
  }

  public listAllForAudit(tenantId: string): ScimSyncRow[] {
    return this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, protocol, idp_issuer,
                external_group_id, target_resource, propagation_ms, status, version,
                payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_enterprise_scim_sync_f27
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as ScimSyncRow[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_enterprise_scim_sync_f27
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insertWithTuples(input: InsertScimSyncInput): { row: ScimSyncRow; tuples: RebacTupleRecord[] } {
    const insertedTuples: RebacTupleRecord[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO advance_grok_enterprise_scim_sync_f27 (
             id, tenant_id, idempotency_key, payload_hash, protocol, idp_issuer,
             external_group_id, target_resource, propagation_ms, status, version,
             payload_json, result_json, prev_checksum, audit_checksum,
             degraded_fallback_used, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.tenantId,
          input.idempotencyKey,
          input.payloadHash,
          input.protocol,
          input.idpIssuer,
          input.externalGroupId,
          input.targetResource,
          input.propagationMs,
          input.status,
          input.payloadJson,
          input.resultJson,
          input.prevChecksum,
          input.auditChecksum,
          input.degradedFallbackUsed ? 1 : 0,
          input.nowIso,
          input.nowIso,
        );

      const insertTupleStmt = this.db.prepare(
        `INSERT INTO advance_grok_f27_rebac_tuples (
           id, tenant_id, sync_id, subject_id, relation, object_ref, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, subject_id, relation, object_ref) DO UPDATE SET
           sync_id = excluded.sync_id,
           created_at = excluded.created_at`,
      );

      for (const t of input.tuples) {
        const tupleId = `tup_${randomUUID()}`;
        insertTupleStmt.run(
          tupleId,
          input.tenantId,
          input.id,
          t.subjectId,
          t.relation,
          t.objectRef,
          input.nowIso,
        );
        insertedTuples.push({
          id: tupleId,
          tenant_id: input.tenantId,
          sync_id: input.id,
          subject_id: t.subjectId,
          relation: t.relation,
          object_ref: t.objectRef,
          created_at: input.nowIso,
        });
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const row = this.findById(input.tenantId, input.id);
    if (!row) {
      throw new Error(`Failed to read back SCIM sync row ${input.id} after insert.`);
    }
    return { row, tuples: insertedTuples };
  }

  public updateWithOptimisticLock(params: UpdateScimSyncParams): ScimSyncRow | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare(
          `UPDATE advance_grok_enterprise_scim_sync_f27
           SET status = ?,
               payload_json = ?,
               result_json = ?,
               propagation_ms = ?,
               audit_checksum = ?,
               version = version + 1,
               updated_at = ?
           WHERE tenant_id = ? AND id = ? AND version = ?`,
        )
        .run(
          params.status,
          params.payloadJson,
          params.resultJson,
          params.propagationMs,
          params.auditChecksum,
          params.updatedAt,
          params.tenantId,
          params.id,
          params.expectedVersion,
        );

      if (Number(result.changes) === 0) {
        this.db.exec("ROLLBACK");
        return null;
      }

      if (params.replaceTuples !== undefined) {
        this.db
          .prepare(`DELETE FROM advance_grok_f27_rebac_tuples WHERE tenant_id = ? AND sync_id = ?`)
          .run(params.tenantId, params.id);

        if (params.status !== "revoked") {
          const insertTupleStmt = this.db.prepare(
            `INSERT INTO advance_grok_f27_rebac_tuples (
               id, tenant_id, sync_id, subject_id, relation, object_ref, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(tenant_id, subject_id, relation, object_ref) DO UPDATE SET
               sync_id = excluded.sync_id,
               created_at = excluded.created_at`,
          );
          for (const t of params.replaceTuples) {
            insertTupleStmt.run(
              `tup_${randomUUID()}`,
              params.tenantId,
              params.id,
              t.subjectId,
              t.relation,
              t.objectRef,
              params.updatedAt,
            );
          }
        }
      } else if (params.status === "revoked") {
        this.db
          .prepare(`DELETE FROM advance_grok_f27_rebac_tuples WHERE tenant_id = ? AND sync_id = ?`)
          .run(params.tenantId, params.id);
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return this.findById(params.tenantId, params.id);
  }

  public checkTuple(
    tenantId: string,
    subjectId: string,
    relation: ScimRole,
    objectRef: string,
  ): RebacTupleRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, sync_id, subject_id, relation, object_ref, created_at
         FROM advance_grok_f27_rebac_tuples
         WHERE tenant_id = ? AND subject_id = ? AND relation = ? AND object_ref = ?
         LIMIT 1`,
      )
      .get(tenantId, subjectId, relation, objectRef) as RebacTupleRecord | undefined;
    return row ?? null;
  }

  public listTuplesBySyncId(tenantId: string, syncId: string): RebacTupleRecord[] {
    return this.db
      .prepare(
        `SELECT id, tenant_id, sync_id, subject_id, relation, object_ref, created_at
         FROM advance_grok_f27_rebac_tuples
         WHERE tenant_id = ? AND sync_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(tenantId, syncId) as unknown as RebacTupleRecord[];
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM advance_grok_enterprise_scim_sync_f27 WHERE tenant_id = ? AND id = ?`)
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
