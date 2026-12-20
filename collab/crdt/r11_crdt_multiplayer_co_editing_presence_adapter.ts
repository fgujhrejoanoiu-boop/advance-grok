import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch5-runtime.ts";
import type {
  CrdtSnapshotRecord,
  PresenceSessionRecord,
} from "./r11_crdt_multiplayer_co_editing_presence_schema.ts";

export interface InsertCrdtSnapshotParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  docId: string;
  stateVectorJson: string;
  crdtStateJson: string;
  snapshotDigest: string;
  status: string;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateCrdtSnapshotParams {
  id: string;
  tenantId: string;
  expectedVersion: number;
  stateVectorJson: string;
  crdtStateJson: string;
  snapshotDigest: string;
  status: string;
  resultJson: string;
  degradedFallbackUsed: number;
  updatedAt: string;
}

export interface UpsertPresenceParams {
  id: string;
  tenantId: string;
  snapshotId: string;
  docId: string;
  editorId: string;
  cursorJson: string;
  expiresAt: string;
  updatedAt: string;
}

export class CrdtCollabRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): CrdtSnapshotRecord | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_collab_crdt_snapshots_f22
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as CrdtSnapshotRecord | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): CrdtSnapshotRecord | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_collab_crdt_snapshots_f22
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as CrdtSnapshotRecord | undefined;
    return row ?? null;
  }

  public listByTenant(
    tenantId: string,
    cursor?: string,
    limit = 20,
  ): { items: CrdtSnapshotRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    let rows: CrdtSnapshotRecord[];
    if (cursor && cursor.length > 0) {
      rows = this.db
        .prepare(
          `SELECT *
           FROM advance_grok_collab_crdt_snapshots_f22
           WHERE tenant_id = ? AND created_at < ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, cursor, safeLimit + 1) as unknown as CrdtSnapshotRecord[];
    } else {
      rows = this.db
        .prepare(
          `SELECT *
           FROM advance_grok_collab_crdt_snapshots_f22
           WHERE tenant_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, safeLimit + 1) as unknown as CrdtSnapshotRecord[];
    }

    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const lastItem = items[items.length - 1];
    const nextCursor = hasMore && lastItem ? lastItem.created_at : null;
    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): CrdtSnapshotRecord[] {
    return this.db
      .prepare(
        `SELECT *
         FROM advance_grok_collab_crdt_snapshots_f22
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as CrdtSnapshotRecord[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_collab_crdt_snapshots_f22
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(params: InsertCrdtSnapshotParams): CrdtSnapshotRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_collab_crdt_snapshots_f22 (
           id, tenant_id, idempotency_key, payload_hash, doc_id,
           state_vector_json, crdt_state_json, snapshot_digest,
           status, version, payload_json, result_json,
           prev_checksum, audit_checksum, degraded_fallback_used,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.tenantId,
        params.idempotencyKey,
        params.payloadHash,
        params.docId,
        params.stateVectorJson,
        params.crdtStateJson,
        params.snapshotDigest,
        params.status,
        params.version,
        params.payloadJson,
        params.resultJson,
        params.prevChecksum,
        params.auditChecksum,
        params.degradedFallbackUsed,
        params.createdAt,
        params.updatedAt,
      );
    const inserted = this.findById(params.tenantId, params.id);
    if (!inserted) {
      throw new Error(`Failed to load inserted CRDT snapshot ${params.id}`);
    }
    return inserted;
  }

  public updateWithOptimisticLock(params: UpdateCrdtSnapshotParams): CrdtSnapshotRecord | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_collab_crdt_snapshots_f22
         SET state_vector_json = ?,
             crdt_state_json = ?,
             snapshot_digest = ?,
             status = ?,
             result_json = ?,
             degraded_fallback_used = ?,
             version = version + 1,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        params.stateVectorJson,
        params.crdtStateJson,
        params.snapshotDigest,
        params.status,
        params.resultJson,
        params.degradedFallbackUsed,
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
        `DELETE FROM advance_grok_collab_crdt_snapshots_f22
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }

  public upsertPresence(params: UpsertPresenceParams): PresenceSessionRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_f22_presence_sessions (
           id, tenant_id, snapshot_id, doc_id, editor_id, cursor_json, expires_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, doc_id, editor_id) DO UPDATE SET
           snapshot_id = excluded.snapshot_id,
           cursor_json = excluded.cursor_json,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        params.id,
        params.tenantId,
        params.snapshotId,
        params.docId,
        params.editorId,
        params.cursorJson,
        params.expiresAt,
        params.updatedAt,
      );

    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_f22_presence_sessions
         WHERE tenant_id = ? AND doc_id = ? AND editor_id = ?
         LIMIT 1`,
      )
      .get(params.tenantId, params.docId, params.editorId) as PresenceSessionRecord | undefined;

    if (!row) {
      throw new Error(`Failed to load upserted presence session for editor ${params.editorId}`);
    }
    return row;
  }

  public listActivePresence(
    tenantId: string,
    docId: string,
    nowIso: string,
  ): { sessions: PresenceSessionRecord[]; evictedCount: number } {
    const evictionResult = this.db
      .prepare(
        `DELETE FROM advance_grok_f22_presence_sessions
         WHERE tenant_id = ? AND doc_id = ? AND expires_at <= ?`,
      )
      .run(tenantId, docId, nowIso);

    const sessions = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_f22_presence_sessions
         WHERE tenant_id = ? AND doc_id = ? AND expires_at > ?
         ORDER BY updated_at DESC, editor_id ASC`,
      )
      .all(tenantId, docId, nowIso) as unknown as PresenceSessionRecord[];

    return {
      sessions,
      evictedCount: Number(evictionResult.changes),
    };
  }
}
