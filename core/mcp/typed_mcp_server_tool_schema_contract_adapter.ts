import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch3-runtime.ts";
import type {
  CreateMcpContractInput,
  McpContractResultPayload,
  McpContractStatus,
  McpToolContractEntity,
} from "./typed_mcp_server_tool_schema_contract_schema.ts";

interface McpToolContractRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  tool_name: string;
  contract_version: string;
  schema_digest: string;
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

export interface InsertMcpToolContractInput {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  toolName: string;
  contractVersion: string;
  schemaDigest: string;
  status: McpContractStatus;
  payload: CreateMcpContractInput;
  result: McpContractResultPayload;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateMcpToolContractLockInput {
  id: string;
  tenantId: string;
  expectedVersion: number;
  status: McpContractStatus;
  result: McpContractResultPayload;
  prevChecksum: string;
  auditChecksum: string;
  updatedAt: string;
}

export type OptimisticLockUpdateResult =
  | { updated: true; entity: McpToolContractEntity }
  | { updated: false; reason: "not_found" }
  | { updated: false; reason: "version_conflict"; currentVersion: number };

const SELECT_COLUMNS = `
  id,
  tenant_id,
  idempotency_key,
  payload_hash,
  tool_name,
  contract_version,
  schema_digest,
  status,
  version,
  payload_json,
  result_json,
  prev_checksum,
  audit_checksum,
  degraded_fallback_used,
  created_at,
  updated_at
`;

function mapRowToEntity(row: McpToolContractRow): McpToolContractEntity {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    toolName: row.tool_name,
    contractVersion: row.contract_version,
    schemaDigest: row.schema_digest,
    status: row.status as McpContractStatus,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as CreateMcpContractInput,
    result: JSON.parse(row.result_json) as McpContractResultPayload,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class McpToolContractRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): McpToolContractEntity | null {
    const row = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM advance_grok_mcp_tool_contracts_f12
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as McpToolContractRow | undefined;
    return row ? mapRowToEntity(row) : null;
  }

  public findById(tenantId: string, id: string): McpToolContractEntity | null {
    const row = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM advance_grok_mcp_tool_contracts_f12
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as McpToolContractRow | undefined;
    return row ? mapRowToEntity(row) : null;
  }

  public listByTenant(tenantId: string, limit = 100): McpToolContractEntity[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM advance_grok_mcp_tool_contracts_f12
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as McpToolContractRow[];
    return rows.map(mapRowToEntity);
  }

  public listByTenantAndTool(tenantId: string, toolName: string): McpToolContractEntity[] {
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM advance_grok_mcp_tool_contracts_f12
         WHERE tenant_id = ? AND tool_name = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(tenantId, toolName) as unknown as McpToolContractRow[];
    return rows.map(mapRowToEntity);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_mcp_tool_contracts_f12
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(input: InsertMcpToolContractInput): McpToolContractEntity {
    this.db
      .prepare(
        `INSERT INTO advance_grok_mcp_tool_contracts_f12 (
          id,
          tenant_id,
          idempotency_key,
          payload_hash,
          tool_name,
          contract_version,
          schema_digest,
          status,
          version,
          payload_json,
          result_json,
          prev_checksum,
          audit_checksum,
          degraded_fallback_used,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.idempotencyKey,
        input.payloadHash,
        input.toolName,
        input.contractVersion,
        input.schemaDigest,
        input.status,
        JSON.stringify(input.payload),
        JSON.stringify(input.result),
        input.prevChecksum,
        input.auditChecksum,
        input.degradedFallbackUsed ? 1 : 0,
        input.createdAt,
        input.updatedAt,
      );

    const inserted = this.findById(input.tenantId, input.id);
    if (!inserted) {
      throw new Error(`Failed to reload inserted MCP tool contract ${input.id}.`);
    }
    return inserted;
  }

  public updateWithOptimisticLock(input: UpdateMcpToolContractLockInput): OptimisticLockUpdateResult {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_mcp_tool_contracts_f12
         SET status = ?,
             version = version + 1,
             result_json = ?,
             prev_checksum = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        input.status,
        JSON.stringify(input.result),
        input.prevChecksum,
        input.auditChecksum,
        input.updatedAt,
        input.id,
        input.tenantId,
        input.expectedVersion,
      );

    if (Number(result.changes) === 1) {
      const updated = this.findById(input.tenantId, input.id);
      if (!updated) {
        return { updated: false, reason: "not_found" };
      }
      return { updated: true, entity: updated };
    }

    const existing = this.findById(input.tenantId, input.id);
    if (!existing) {
      return { updated: false, reason: "not_found" };
    }
    return {
      updated: false,
      reason: "version_conflict",
      currentVersion: existing.version,
    };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_mcp_tool_contracts_f12
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
