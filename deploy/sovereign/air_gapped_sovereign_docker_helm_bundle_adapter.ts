import type { DatabaseSync } from "node:sqlite";
import type { SovereignReleaseRecord } from "./air_gapped_sovereign_docker_helm_bundle_schema.ts";

interface RawReleaseRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  release_tag: string;
  cluster_profile: string;
  manifest_sha256: string;
  attestation_hmac: string;
  boot_estimate_sec: number;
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

function mapRow(row: RawReleaseRow): SovereignReleaseRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    releaseTag: row.release_tag,
    clusterProfile: row.cluster_profile,
    manifestSha256: row.manifest_sha256,
    attestationHmac: row.attestation_hmac,
    bootEstimateSec: row.boot_estimate_sec,
    status: row.status,
    version: row.version,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    result: JSON.parse(row.result_json) as Record<string, unknown>,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SovereignDeploymentRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): SovereignReleaseRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_deployment_release_meta_f31
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as RawReleaseRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(tenantId: string, id: string): SovereignReleaseRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_deployment_release_meta_f31
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as RawReleaseRow | undefined;
    return row ? mapRow(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: SovereignReleaseRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = (cursor
      ? this.db
          .prepare(
            `SELECT * FROM advance_grok_deployment_release_meta_f31
             WHERE tenant_id = ? AND created_at < ?
             ORDER BY created_at DESC, id DESC LIMIT ?`,
          )
          .all(tenantId, cursor, safeLimit + 1)
      : this.db
          .prepare(
            `SELECT * FROM advance_grok_deployment_release_meta_f31
             WHERE tenant_id = ?
             ORDER BY created_at DESC, id DESC LIMIT ?`,
          )
          .all(tenantId, safeLimit + 1)) as unknown as RawReleaseRow[];

    const hasMore = rows.length > safeLimit;
    const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
    const items = sliced.map(mapRow);
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].createdAt : null;
    return { items, nextCursor };
  }

  listAllForAudit(tenantId: string): SovereignReleaseRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_deployment_release_meta_f31
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as RawReleaseRow[];
    return rows.map(mapRow);
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_deployment_release_meta_f31
         WHERE tenant_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : null;
  }

  insert(record: SovereignReleaseRecord): SovereignReleaseRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_deployment_release_meta_f31 (
           id, tenant_id, idempotency_key, payload_hash, release_tag, cluster_profile,
           manifest_sha256, attestation_hmac, boot_estimate_sec, status, version,
           payload_json, result_json, prev_checksum, audit_checksum, degraded_fallback_used,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.releaseTag,
        record.clusterProfile,
        record.manifestSha256,
        record.attestationHmac,
        record.bootEstimateSec,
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

  updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    updatedAt: string,
  ): SovereignReleaseRecord | null {
    const res = this.db
      .prepare(
        `UPDATE advance_grok_deployment_release_meta_f31
         SET status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, updatedAt, tenantId, id, expectedVersion);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(tenantId, id);
  }

  deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_deployment_release_meta_f31
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
