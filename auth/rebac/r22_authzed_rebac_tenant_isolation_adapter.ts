import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch2-runtime.ts";
import type {
  CreateRebacCheckInput,
  RebacCheckRecord,
  RebacCheckResult,
  RebacDecision,
  RebacOutboxEntry,
  RebacStatus,
  RebacTupleRow,
  WriteRebacTupleInput,
} from "./r22_authzed_rebac_tenant_isolation_schema.ts";

interface RebacIncidentRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  tuple_key: string;
  decision: string;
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

interface RawRebacTupleRow {
  tuple_id: string;
  tenant_id: string;
  object_type: string;
  object_id: string;
  relation: string;
  subject_type: string;
  subject_id: string;
  zed_token: number;
  created_at: string;
}

interface RawRebacOutboxRow {
  outbox_id: string;
  incident_id: string;
  tenant_id: string;
  event_type: string;
  payload_json: string;
  status: string;
  attempts: number;
  created_at: string;
  dispatched_at: string | null;
}

export interface UpdateRebacWithOptimisticLockInput {
  tenantId: string;
  id: string;
  expectedVersion: number;
  decision: RebacDecision;
  status: RebacStatus;
  result: RebacCheckResult;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

export interface EnqueueRebacOutboxInput {
  outboxId: string;
  incidentId: string;
  tenantId: string;
  eventType: string;
  payloadJson: string;
  createdAt: string;
}

export interface TupleGraphLookupResult {
  allowed: boolean;
  matchedPath: string[];
  zedToken: number;
}

const RELATION_IMPLICATIONS: Readonly<Record<string, readonly string[]>> = {
  viewer: ["viewer", "editor", "operator", "owner"],
  editor: ["editor", "operator", "owner"],
  operator: ["operator", "owner"],
  owner: ["owner"],
};

function getSatisfyingRelations(requestedRelation: string): readonly string[] {
  return RELATION_IMPLICATIONS[requestedRelation] ?? [requestedRelation];
}

function mapRow(row: RebacIncidentRow): RebacCheckRecord {
  const payload = JSON.parse(row.payload_json) as CreateRebacCheckInput;
  const result = JSON.parse(row.result_json) as RebacCheckResult;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    tupleKey: row.tuple_key,
    decision: row.decision as RebacDecision,
    status: row.status as RebacStatus,
    version: Number(row.version),
    payload,
    result,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTupleRow(row: RawRebacTupleRow): RebacTupleRow {
  return {
    tupleId: row.tuple_id,
    tenantId: row.tenant_id,
    objectType: row.object_type,
    objectId: row.object_id,
    relation: row.relation,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    zedToken: Number(row.zed_token),
    createdAt: row.created_at,
  };
}

function mapOutboxRow(row: RawRebacOutboxRow): RebacOutboxEntry {
  return {
    outboxId: row.outbox_id,
    incidentId: row.incident_id,
    tenantId: row.tenant_id,
    eventType: row.event_type,
    payloadJson: row.payload_json,
    status: row.status,
    attempts: Number(row.attempts),
    createdAt: row.created_at,
    dispatchedAt: row.dispatched_at,
  };
}

export class RebacTenantIsolationRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): RebacCheckRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, tuple_key, decision, status,
                version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_reliability_incidents_f09
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as RebacIncidentRow | undefined;

    return row ? mapRow(row) : null;
  }

  public findById(tenantId: string, id: string): RebacCheckRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, tuple_key, decision, status,
                version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_reliability_incidents_f09
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as RebacIncidentRow | undefined;

    return row ? mapRow(row) : null;
  }

  public listByTenant(tenantId: string, limit = 100): RebacCheckRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, tuple_key, decision, status,
                version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_reliability_incidents_f09
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as RebacIncidentRow[];

    return rows.map(mapRow);
  }

  public listAllChronological(tenantId: string): RebacCheckRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, tuple_key, decision, status,
                version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_reliability_incidents_f09
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as RebacIncidentRow[];

    return rows.map(mapRow);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_reliability_incidents_f09
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;

    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  public insert(record: RebacCheckRecord): RebacCheckRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_reliability_incidents_f09 (
           id, tenant_id, idempotency_key, payload_hash, tuple_key, decision, status,
           version, payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.tupleKey,
        record.decision,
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

  public updateWithOptimisticLock(input: UpdateRebacWithOptimisticLockInput): RebacCheckRecord | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_reliability_incidents_f09
         SET decision = ?,
             status = ?,
             result_json = ?,
             prev_checksum = ?,
             audit_checksum = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        input.decision,
        input.status,
        JSON.stringify(input.result),
        input.prevChecksum,
        input.auditChecksum,
        input.updatedAt,
        input.id,
        input.tenantId,
        input.expectedVersion,
      );

    if (Number(result.changes) === 0) {
      return null;
    }

    return this.findById(input.tenantId, input.id);
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_reliability_incidents_f09
         WHERE id = ? AND tenant_id = ?`,
      )
      .run(id, tenantId);

    return Number(result.changes) > 0;
  }

  public getCurrentZedToken(tenantId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(zed_token), 0) AS max_token
         FROM advance_grok_rebac_tuples_f09
         WHERE tenant_id = ?`,
      )
      .get(tenantId) as { max_token: number } | undefined;

    return row ? Number(row.max_token) : 0;
  }

  public writeTuple(
    tenantId: string,
    tuple: WriteRebacTupleInput,
  ): { tupleId: string; zedToken: number } {
    const nextZedToken = this.getCurrentZedToken(tenantId) + 1;
    const nowIso = new Date().toISOString();

    const existing = this.db
      .prepare(
        `SELECT tuple_id
         FROM advance_grok_rebac_tuples_f09
         WHERE tenant_id = ?
           AND object_type = ?
           AND object_id = ?
           AND relation = ?
           AND subject_type = ?
           AND subject_id = ?
         LIMIT 1`,
      )
      .get(
        tenantId,
        tuple.objectType,
        tuple.objectId,
        tuple.relation,
        tuple.subjectType,
        tuple.subjectId,
      ) as { tuple_id: string } | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE advance_grok_rebac_tuples_f09
           SET zed_token = ?, created_at = ?
           WHERE tuple_id = ? AND tenant_id = ?`,
        )
        .run(nextZedToken, nowIso, existing.tuple_id, tenantId);
      return { tupleId: existing.tuple_id, zedToken: nextZedToken };
    }

    const tupleId = `tup_${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO advance_grok_rebac_tuples_f09 (
           tuple_id, tenant_id, object_type, object_id, relation,
           subject_type, subject_id, zed_token, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tupleId,
        tenantId,
        tuple.objectType,
        tuple.objectId,
        tuple.relation,
        tuple.subjectType,
        tuple.subjectId,
        nextZedToken,
        nowIso,
      );

    return { tupleId, zedToken: nextZedToken };
  }

  public deleteTuple(tenantId: string, tuple: WriteRebacTupleInput): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_rebac_tuples_f09
         WHERE tenant_id = ?
           AND object_type = ?
           AND object_id = ?
           AND relation = ?
           AND subject_type = ?
           AND subject_id = ?`,
      )
      .run(
        tenantId,
        tuple.objectType,
        tuple.objectId,
        tuple.relation,
        tuple.subjectType,
        tuple.subjectId,
      );

    return Number(result.changes) > 0;
  }

  public listTuples(tenantId: string, limit = 100): RebacTupleRow[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT tuple_id, tenant_id, object_type, object_id, relation,
                subject_type, subject_id, zed_token, created_at
         FROM advance_grok_rebac_tuples_f09
         WHERE tenant_id = ?
         ORDER BY zed_token DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as RawRebacTupleRow[];

    return rows.map(mapTupleRow);
  }

  public checkDirectOrInheritedTuple(
    tenantId: string,
    objectType: string,
    objectId: string,
    relation: string,
    subjectType: string,
    subjectId: string,
  ): TupleGraphLookupResult {
    const zedToken = this.getCurrentZedToken(tenantId);
    const satisfying = getSatisfyingRelations(relation);

    const objectRows = this.db
      .prepare(
        `SELECT relation, subject_type, subject_id
         FROM advance_grok_rebac_tuples_f09
         WHERE tenant_id = ? AND object_type = ? AND object_id = ?`,
      )
      .all(tenantId, objectType, objectId) as unknown as Array<{
      relation: string;
      subject_type: string;
      subject_id: string;
    }>;

    // 1-hop direct match (including relation hierarchy: owner -> operator -> editor -> viewer)
    for (const row of objectRows) {
      if (
        row.subject_type === subjectType &&
        row.subject_id === subjectId &&
        satisfying.includes(row.relation)
      ) {
        const matchedPath = [`${objectType}:${objectId}#${row.relation}@${subjectType}:${subjectId}`];
        if (row.relation !== relation) {
          matchedPath.push(`implies:${row.relation}->${relation}`);
        }
        return { allowed: true, matchedPath, zedToken };
      }
    }

    // 2-hop transitive inheritance (e.g. group:G#member@user:U + doc:D#viewer@group:G)
    const membershipStmt = this.db.prepare(
      `SELECT relation
       FROM advance_grok_rebac_tuples_f09
       WHERE tenant_id = ?
         AND object_type = ?
         AND object_id = ?
         AND subject_type = ?
         AND subject_id = ?
         AND relation IN ('member', 'owner', 'operator', 'editor')
       LIMIT 1`,
    );

    for (const row of objectRows) {
      if (!satisfying.includes(row.relation)) {
        continue;
      }
      const membership = membershipStmt.get(
        tenantId,
        row.subject_type,
        row.subject_id,
        subjectType,
        subjectId,
      ) as { relation: string } | undefined;

      if (membership) {
        const matchedPath = [
          `${objectType}:${objectId}#${row.relation}@${row.subject_type}:${row.subject_id}`,
          `${row.subject_type}:${row.subject_id}#${membership.relation}@${subjectType}:${subjectId}`,
        ];
        if (row.relation !== relation) {
          matchedPath.push(`implies:${row.relation}->${relation}`);
        }
        return { allowed: true, matchedPath, zedToken };
      }
    }

    return { allowed: false, matchedPath: [], zedToken };
  }

  public enqueueOutbox(entry: EnqueueRebacOutboxInput): RebacOutboxEntry {
    this.db
      .prepare(
        `INSERT INTO advance_grok_rebac_outbox_f09 (
           outbox_id, incident_id, tenant_id, event_type, payload_json,
           status, attempts, created_at, dispatched_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL)`,
      )
      .run(
        entry.outboxId,
        entry.incidentId,
        entry.tenantId,
        entry.eventType,
        entry.payloadJson,
        entry.createdAt,
      );

    return {
      outboxId: entry.outboxId,
      incidentId: entry.incidentId,
      tenantId: entry.tenantId,
      eventType: entry.eventType,
      payloadJson: entry.payloadJson,
      status: "pending",
      attempts: 0,
      createdAt: entry.createdAt,
      dispatchedAt: null,
    };
  }

  public listPendingOutbox(tenantId: string, limit = 100): RebacOutboxEntry[] {
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT outbox_id, incident_id, tenant_id, event_type, payload_json,
                status, attempts, created_at, dispatched_at
         FROM advance_grok_rebac_outbox_f09
         WHERE tenant_id = ? AND status = 'pending'
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as RawRebacOutboxRow[];

    return rows.map(mapOutboxRow);
  }

  public markOutboxDispatched(tenantId: string, outboxId: string): boolean {
    const nowIso = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE advance_grok_rebac_outbox_f09
         SET status = 'dispatched',
             attempts = attempts + 1,
             dispatched_at = ?
         WHERE tenant_id = ? AND outbox_id = ? AND status = 'pending'`,
      )
      .run(nowIso, tenantId, outboxId);

    return Number(result.changes) > 0;
  }
}
