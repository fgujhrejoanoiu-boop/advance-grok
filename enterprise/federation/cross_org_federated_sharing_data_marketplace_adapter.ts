import type { DatabaseSync } from "node:sqlite";
import {
  computeAuditChecksum,
  GENESIS_CHECKSUM,
} from "../../server/prod/batch8-runtime.ts";
import {
  F37_TABLE_NAME,
  type CreateFederationLinkInput,
  type FederationLinkAuditVerification,
  type FederationLinkRecord,
  type FederationLinkResult,
  type FederationLinkStatus,
} from "./cross_org_federated_sharing_data_marketplace_schema.ts";

interface FederationLinkRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  partner_org_id: string;
  negotiated_capabilities_json: string;
  negotiation_latency_ms: number;
  handshake_hmac: string;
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

function rowToRecord(row: FederationLinkRow): FederationLinkRecord {
  const negotiatedCapabilities = JSON.parse(
    row.negotiated_capabilities_json,
  ) as string[];
  const payload = JSON.parse(row.payload_json) as CreateFederationLinkInput;
  const result = JSON.parse(row.result_json) as FederationLinkResult;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    partnerOrgId: row.partner_org_id,
    negotiatedCapabilities,
    negotiationLatencyMs: Number(row.negotiation_latency_ms),
    handshakeHmac: row.handshake_hmac,
    status: row.status as FederationLinkStatus,
    version: Number(row.version),
    payload,
    result,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class FederationLinkRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findById(tenantId: string, id: string): FederationLinkRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM ${F37_TABLE_NAME} WHERE tenant_id = ? AND id = ? LIMIT 1`,
      )
      .get(tenantId, id) as FederationLinkRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  public findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): FederationLinkRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM ${F37_TABLE_NAME} WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as FederationLinkRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50): FederationLinkRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM ${F37_TABLE_NAME}
         WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as FederationLinkRow[];
    return rows.map(rowToRecord);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM ${F37_TABLE_NAME}
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(record: FederationLinkRecord): void {
    this.db
      .prepare(
        `INSERT INTO ${F37_TABLE_NAME} (
          id, tenant_id, idempotency_key, payload_hash, partner_org_id,
          negotiated_capabilities_json, negotiation_latency_ms, handshake_hmac,
          status, version, payload_json, result_json, prev_checksum, audit_checksum,
          degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.partnerOrgId,
        JSON.stringify(record.negotiatedCapabilities),
        record.negotiationLatencyMs,
        record.handshakeHmac,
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

  public updateStatusOptimistic(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: FederationLinkStatus,
    updatedAt: string,
  ): "updated" | "not_found" | "conflict" {
    const existing = this.findById(tenantId, id);
    if (!existing) {
      return "not_found";
    }
    const result = this.db
      .prepare(
        `UPDATE ${F37_TABLE_NAME}
         SET status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(status, updatedAt, tenantId, id, expectedVersion);
    return Number(result.changes) > 0 ? "updated" : "conflict";
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM ${F37_TABLE_NAME} WHERE tenant_id = ? AND id = ?`)
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }

  public verifyAuditChain(tenantId: string): FederationLinkAuditVerification {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, status, prev_checksum, audit_checksum
         FROM ${F37_TABLE_NAME}
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as Array<{
      id: string;
      tenant_id: string;
      idempotency_key: string;
      payload_hash: string;
      status: string;
      prev_checksum: string;
      audit_checksum: string;
    }>;

    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          valid: false,
          recordCount: rows.length,
          headChecksum: expectedPrev,
          brokenAtId: row.id,
        };
      }
      const expectedChecksum = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        "negotiated",
      );
      if (row.audit_checksum !== expectedChecksum) {
        return {
          valid: false,
          recordCount: rows.length,
          headChecksum: expectedPrev,
          brokenAtId: row.id,
        };
      }
      expectedPrev = row.audit_checksum;
    }

    return {
      valid: true,
      recordCount: rows.length,
      headChecksum: expectedPrev,
      brokenAtId: null,
    };
  }
}
