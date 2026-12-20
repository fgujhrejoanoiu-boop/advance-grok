import type { DatabaseSync } from "node:sqlite";
import type { SignedActionProofRecord } from "./signed_action_proof_replay_verifier_schema.ts";

interface SignedActionProofRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  run_id: string;
  merkle_root_sha256: string;
  ed25519_signature_b64: string;
  public_key_spki_b64: string;
  keyframe_count: number;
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

function mapRow(row: SignedActionProofRow): SignedActionProofRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    runId: row.run_id,
    merkleRootSha256: row.merkle_root_sha256,
    ed25519SignatureB64: row.ed25519_signature_b64,
    publicKeySpkiB64: row.public_key_spki_b64,
    keyframeCount: Number(row.keyframe_count),
    status: row.status,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    result: JSON.parse(row.result_json) as Record<string, unknown>,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Boolean(row.degraded_fallback_used),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SignedActionProofRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  findByIdempotencyKey(tenantId: string, idempotencyKey: string): SignedActionProofRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_signed_action_proofs_f47
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as SignedActionProofRow | undefined;
    return row ? mapRow(row) : null;
  }

  findById(tenantId: string, id: string): SignedActionProofRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_signed_action_proofs_f47
         WHERE tenant_id = ? AND id = ?`,
      )
      .get(tenantId, id) as SignedActionProofRow | undefined;
    return row ? mapRow(row) : null;
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: SignedActionProofRecord[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_signed_action_proofs_f47
               WHERE tenant_id = ? AND id < ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_signed_action_proofs_f47
               WHERE tenant_id = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as SignedActionProofRow[];

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    return {
      items: slice.map(mapRow),
      nextCursor: hasMore ? (slice[slice.length - 1]?.id ?? null) : null,
    };
  }

  listChronologicalByTenant(tenantId: string): SignedActionProofRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_signed_action_proofs_f47
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as SignedActionProofRow[];
    return rows.map(mapRow);
  }

  getLatestChecksum(tenantId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_signed_action_proofs_f47
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? null;
  }

  insert(record: SignedActionProofRecord): void {
    this.db
      .prepare(
        `INSERT INTO advance_grok_signed_action_proofs_f47 (
           id, tenant_id, idempotency_key, payload_hash, run_id, merkle_root_sha256,
           ed25519_signature_b64, public_key_spki_b64, keyframe_count, status, version,
           payload_json, result_json, prev_checksum, audit_checksum,
           degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.runId,
        record.merkleRootSha256,
        record.ed25519SignatureB64,
        record.publicKeySpkiB64,
        record.keyframeCount,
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
  }

  /**
   * WORM-safe status transition: never mutates merkle_root_sha256,
   * ed25519_signature_b64, or public_key_spki_b64.
   */
  updateStatusWithVersion(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    result: Record<string, unknown>,
    updatedAt: string,
  ): SignedActionProofRecord | null {
    const res = this.db
      .prepare(
        `UPDATE advance_grok_signed_action_proofs_f47
         SET status = ?, result_json = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, JSON.stringify(result), updatedAt, tenantId, id, expectedVersion);
    if (res.changes === 0) return null;
    return this.findById(tenantId, id);
  }

  deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_signed_action_proofs_f47
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
