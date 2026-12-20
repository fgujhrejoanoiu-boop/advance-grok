import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch6-runtime.ts";
import type {
  GraphEdgeInput,
  GraphEdgeRecord,
  GraphEntityRecord,
  GraphEntityStatus,
  GraphEntityType,
} from "./r42_lightrag_multi_hop_context_enrichment_schema.ts";

interface EntityRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  namespace: string;
  entity_name: string;
  entity_type: string;
  summary: string;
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

interface EdgeRow {
  id: string;
  tenant_id: string;
  source_entity_id: string;
  target_entity_name: string;
  relation_type: string;
  weight: number;
  created_at: string;
}

function mapEdgeRow(row: EdgeRow): GraphEdgeRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    sourceEntityId: row.source_entity_id,
    targetEntityName: row.target_entity_name,
    relationType: row.relation_type,
    weight: Number(row.weight),
    createdAt: row.created_at,
  };
}

function mapEntityRow(row: EntityRow, edges: GraphEdgeRecord[]): GraphEntityRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    namespace: row.namespace,
    entityName: row.entity_name,
    entityType: row.entity_type as GraphEntityType,
    summary: row.summary,
    status: row.status as GraphEntityStatus,
    version: Number(row.version),
    payloadJson: row.payload_json,
    resultJson: row.result_json,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    edges,
  };
}

export interface InsertGraphEntityParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  namespace: string;
  entityName: string;
  entityType: GraphEntityType;
  summary: string;
  status: GraphEntityStatus;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  edges: readonly GraphEdgeInput[];
  nowIso: string;
}

export interface ListEntitiesResult {
  items: GraphEntityRecord[];
  nextCursor: string | null;
}

export type OptimisticUpdateOutcome =
  | { ok: true; record: GraphEntityRecord }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "conflict"; currentVersion: number };

export class LightRagGraphRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private getEdgesForEntity(tenantId: string, sourceEntityId: string): GraphEdgeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, source_entity_id, target_entity_name, relation_type, weight, created_at
         FROM advance_grok_f28_graph_edges
         WHERE tenant_id = ? AND source_entity_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(tenantId, sourceEntityId) as unknown as EdgeRow[];
    return rows.map(mapEdgeRow);
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): GraphEntityRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, namespace, entity_name, entity_type, summary,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_graph_sync_entities_f28
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as unknown as EntityRow | undefined;
    if (!row) return null;
    return mapEntityRow(row, this.getEdgesForEntity(tenantId, row.id));
  }

  public findById(tenantId: string, id: string): GraphEntityRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, namespace, entity_name, entity_type, summary,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_graph_sync_entities_f28
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as unknown as EntityRow | undefined;
    if (!row) return null;
    return mapEntityRow(row, this.getEdgesForEntity(tenantId, row.id));
  }

  public listByTenant(
    tenantId: string,
    options?: { cursor?: string | null; limit?: number; namespace?: string | null },
  ): ListEntitiesResult {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(options?.limit ?? 20)));
    const cursor = options?.cursor?.trim() || null;
    const namespace = options?.namespace?.trim() || null;

    let rows: EntityRow[];
    if (cursor && namespace) {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, namespace, entity_name, entity_type, summary,
                  status, version, payload_json, result_json, prev_checksum, audit_checksum,
                  degraded_fallback_used, created_at, updated_at
           FROM advance_grok_graph_sync_entities_f28
           WHERE tenant_id = ? AND namespace = ? AND id < ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, namespace, cursor, safeLimit + 1) as unknown as EntityRow[];
    } else if (cursor) {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, namespace, entity_name, entity_type, summary,
                  status, version, payload_json, result_json, prev_checksum, audit_checksum,
                  degraded_fallback_used, created_at, updated_at
           FROM advance_grok_graph_sync_entities_f28
           WHERE tenant_id = ? AND id < ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, cursor, safeLimit + 1) as unknown as EntityRow[];
    } else if (namespace) {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, namespace, entity_name, entity_type, summary,
                  status, version, payload_json, result_json, prev_checksum, audit_checksum,
                  degraded_fallback_used, created_at, updated_at
           FROM advance_grok_graph_sync_entities_f28
           WHERE tenant_id = ? AND namespace = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, namespace, safeLimit + 1) as unknown as EntityRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, namespace, entity_name, entity_type, summary,
                  status, version, payload_json, result_json, prev_checksum, audit_checksum,
                  degraded_fallback_used, created_at, updated_at
           FROM advance_grok_graph_sync_entities_f28
           WHERE tenant_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, safeLimit + 1) as unknown as EntityRow[];
    }

    const hasMore = rows.length > safeLimit;
    const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
    const items = sliced.map((row) => mapEntityRow(row, this.getEdgesForEntity(tenantId, row.id)));
    const nextCursor = hasMore && sliced.length > 0 ? (sliced[sliced.length - 1]?.id ?? null) : null;
    return { items, nextCursor };
  }

  public listByNamespace(tenantId: string, namespace: string): GraphEntityRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, namespace, entity_name, entity_type, summary,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_graph_sync_entities_f28
         WHERE tenant_id = ? AND namespace = ? AND status != 'archived'
         ORDER BY created_at ASC, id ASC`,
      )
      .all(tenantId, namespace) as unknown as EntityRow[];
    return rows.map((row) => mapEntityRow(row, this.getEdgesForEntity(tenantId, row.id)));
  }

  public listEdgesByTenant(tenantId: string): GraphEdgeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, source_entity_id, target_entity_name, relation_type, weight, created_at
         FROM advance_grok_f28_graph_edges
         WHERE tenant_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(tenantId) as unknown as EdgeRow[];
    return rows.map(mapEdgeRow);
  }

  public listAllForAudit(tenantId: string): GraphEntityRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, namespace, entity_name, entity_type, summary,
                status, version, payload_json, result_json, prev_checksum, audit_checksum,
                degraded_fallback_used, created_at, updated_at
         FROM advance_grok_graph_sync_entities_f28
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as EntityRow[];
    return rows.map((row) => mapEntityRow(row, []));
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_graph_sync_entities_f28
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insertWithEdges(params: InsertGraphEntityParams): GraphEntityRecord {
    const createdEdges: GraphEdgeRecord[] = [];
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO advance_grok_graph_sync_entities_f28 (
             id, tenant_id, idempotency_key, payload_hash, namespace, entity_name, entity_type,
             summary, status, version, payload_json, result_json, prev_checksum, audit_checksum,
             degraded_fallback_used, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.id,
          params.tenantId,
          params.idempotencyKey,
          params.payloadHash,
          params.namespace,
          params.entityName,
          params.entityType,
          params.summary,
          params.status,
          params.payloadJson,
          params.resultJson,
          params.prevChecksum,
          params.auditChecksum,
          params.degradedFallbackUsed ? 1 : 0,
          params.nowIso,
          params.nowIso,
        );

      const insertEdgeStmt = this.db.prepare(
        `INSERT INTO advance_grok_f28_graph_edges (
           id, tenant_id, source_entity_id, target_entity_name, relation_type, weight, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const edge of params.edges) {
        const edgeId = `edge_${randomUUID()}`;
        insertEdgeStmt.run(
          edgeId,
          params.tenantId,
          params.id,
          edge.targetEntityName,
          edge.relationType,
          edge.weight,
          params.nowIso,
        );
        createdEdges.push({
          id: edgeId,
          tenantId: params.tenantId,
          sourceEntityId: params.id,
          targetEntityName: edge.targetEntityName,
          relationType: edge.relationType,
          weight: edge.weight,
          createdAt: params.nowIso,
        });
      }

      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }

    return {
      id: params.id,
      tenantId: params.tenantId,
      idempotencyKey: params.idempotencyKey,
      payloadHash: params.payloadHash,
      namespace: params.namespace,
      entityName: params.entityName,
      entityType: params.entityType,
      summary: params.summary,
      status: params.status,
      version: 1,
      payloadJson: params.payloadJson,
      resultJson: params.resultJson,
      prevChecksum: params.prevChecksum,
      auditChecksum: params.auditChecksum,
      degradedFallbackUsed: params.degradedFallbackUsed,
      createdAt: params.nowIso,
      updatedAt: params.nowIso,
      edges: createdEdges,
    };
  }

  public updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    patch: { summary?: string; status?: GraphEntityStatus },
    nowIso: string,
  ): OptimisticUpdateOutcome {
    const existing = this.findById(tenantId, id);
    if (!existing) {
      return { ok: false, reason: "not_found" };
    }
    if (existing.version !== expectedVersion) {
      return { ok: false, reason: "conflict", currentVersion: existing.version };
    }

    const nextSummary = patch.summary ?? existing.summary;
    const nextStatus = patch.status ?? existing.status;

    const result = this.db
      .prepare(
        `UPDATE advance_grok_graph_sync_entities_f28
         SET summary = ?, status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(nextSummary, nextStatus, nowIso, tenantId, id, expectedVersion);

    if (Number(result.changes) === 0) {
      const latest = this.findById(tenantId, id);
      if (!latest) return { ok: false, reason: "not_found" };
      return { ok: false, reason: "conflict", currentVersion: latest.version };
    }

    const updated = this.findById(tenantId, id);
    if (!updated) {
      return { ok: false, reason: "not_found" };
    }
    return { ok: true, record: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM advance_grok_graph_sync_entities_f28 WHERE tenant_id = ? AND id = ?`)
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
