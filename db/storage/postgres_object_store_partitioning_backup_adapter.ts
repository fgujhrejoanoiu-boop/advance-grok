import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch4-runtime.ts";
import type {
  BackupManifestRecord,
  CreatePartitionInput,
  PartitionLifecycleStatus,
  PartitionResultPayload,
  StoragePartitionRecord,
} from "./postgres_object_store_partitioning_backup_schema.ts";

interface PartitionCatalogRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  shard_bucket: number;
  time_range_key: string;
  table_name: string;
  lifecycle_status: string;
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

interface BackupManifestRow {
  id: string;
  tenant_id: string;
  partition_id: string;
  wal_start_lsn: string;
  wal_end_lsn: string;
  manifest_sha256: string;
  object_uri: string;
  verified: number;
  created_at: string;
}

export interface InsertPartitionRowInput {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  shardBucket: number;
  timeRangeKey: string;
  tableName: string;
  lifecycleStatus: PartitionLifecycleStatus;
  status: string;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpdatePartitionOptimisticInput {
  tenantId: string;
  id: string;
  expectedVersion: number;
  lifecycleStatus: PartitionLifecycleStatus;
  resultJson: string;
  updatedAt: string;
}

export interface InsertBackupManifestInput {
  id: string;
  tenantId: string;
  partitionId: string;
  walStartLsn: string;
  walEndLsn: string;
  manifestSha256: string;
  objectUri: string;
  verified: boolean;
  createdAt: string;
}

export interface ListPartitionsOptions {
  cursor?: string;
  limit?: number;
}

export interface PaginatedPartitionsResult {
  items: StoragePartitionRecord[];
  nextCursor: string | null;
}

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { createdAt: string; id: string } | null {
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const sepIndex = decoded.indexOf("|");
    if (sepIndex <= 0 || sepIndex >= decoded.length - 1) {
      return null;
    }
    return {
      createdAt: decoded.slice(0, sepIndex),
      id: decoded.slice(sepIndex + 1),
    };
  } catch {
    return null;
  }
}

function parseLifecycleStatus(raw: string): PartitionLifecycleStatus {
  if (raw === "archived" || raw === "expired") {
    return raw;
  }
  return "active";
}

function mapPartitionRow(row: PartitionCatalogRow): StoragePartitionRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    shardBucket: Number(row.shard_bucket),
    timeRangeKey: row.time_range_key,
    tableName: row.table_name,
    lifecycleStatus: parseLifecycleStatus(row.lifecycle_status),
    status: row.status,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as CreatePartitionInput,
    result: JSON.parse(row.result_json) as PartitionResultPayload,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapBackupManifestRow(row: BackupManifestRow): BackupManifestRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    partitionId: row.partition_id,
    walStartLsn: row.wal_start_lsn,
    walEndLsn: row.wal_end_lsn,
    manifestSha256: row.manifest_sha256,
    objectUri: row.object_uri,
    verified: Number(row.verified) === 1,
    createdAt: row.created_at,
  };
}

export class StoragePartitionRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): StoragePartitionRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, shard_bucket, time_range_key,
                table_name, lifecycle_status, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_storage_partition_catalog_f17
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as unknown as PartitionCatalogRow | undefined;
    return row ? mapPartitionRow(row) : null;
  }

  public findById(tenantId: string, id: string): StoragePartitionRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, shard_bucket, time_range_key,
                table_name, lifecycle_status, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_storage_partition_catalog_f17
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as unknown as PartitionCatalogRow | undefined;
    return row ? mapPartitionRow(row) : null;
  }

  public listByTenant(tenantId: string, options?: ListPartitionsOptions): PaginatedPartitionsResult {
    const rawLimit = options?.limit ?? 25;
    const limit = Math.max(1, Math.min(100, Math.trunc(rawLimit)));
    const parsedCursor = options?.cursor ? decodeCursor(options.cursor) : null;

    let rows: PartitionCatalogRow[];
    if (parsedCursor) {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, shard_bucket, time_range_key,
                  table_name, lifecycle_status, status, version, payload_json, result_json,
                  prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
           FROM advance_grok_storage_partition_catalog_f17
           WHERE tenant_id = ?
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(
          tenantId,
          parsedCursor.createdAt,
          parsedCursor.createdAt,
          parsedCursor.id,
          limit + 1,
        ) as unknown as PartitionCatalogRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT id, tenant_id, idempotency_key, payload_hash, shard_bucket, time_range_key,
                  table_name, lifecycle_status, status, version, payload_json, result_json,
                  prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
           FROM advance_grok_storage_partition_catalog_f17
           WHERE tenant_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(tenantId, limit + 1) as unknown as PartitionCatalogRow[];
    }

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = pageRows.map((row) => mapPartitionRow(row));
    const last = items.at(-1);
    const nextCursor = hasMore && last ? encodeCursor(last.createdAt, last.id) : null;

    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): StoragePartitionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, shard_bucket, time_range_key,
                table_name, lifecycle_status, status, version, payload_json, result_json,
                prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         FROM advance_grok_storage_partition_catalog_f17
         WHERE tenant_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as PartitionCatalogRow[];
    return rows.map((row) => mapPartitionRow(row));
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_storage_partition_catalog_f17
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(input: InsertPartitionRowInput): StoragePartitionRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_storage_partition_catalog_f17 (
           id, tenant_id, idempotency_key, payload_hash, shard_bucket, time_range_key,
           table_name, lifecycle_status, status, version, payload_json, result_json,
           prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.idempotencyKey,
        input.payloadHash,
        input.shardBucket,
        input.timeRangeKey,
        input.tableName,
        input.lifecycleStatus,
        input.status,
        input.version,
        input.payloadJson,
        input.resultJson,
        input.prevChecksum,
        input.auditChecksum,
        input.degradedFallbackUsed ? 1 : 0,
        input.createdAt,
        input.updatedAt,
      );

    const created = this.findById(input.tenantId, input.id);
    if (!created) {
      throw new Error(`Failed to reload inserted storage partition ${input.id}.`);
    }
    return created;
  }

  public updateWithOptimisticLock(input: UpdatePartitionOptimisticInput): StoragePartitionRecord | null {
    const result = this.db
      .prepare(
        `UPDATE advance_grok_storage_partition_catalog_f17
         SET lifecycle_status = ?,
             version = version + 1,
             result_json = ?,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        input.lifecycleStatus,
        input.resultJson,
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

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_storage_partition_catalog_f17
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }

  public insertBackupManifest(input: InsertBackupManifestInput): BackupManifestRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_f17_backup_manifests (
           id, tenant_id, partition_id, wal_start_lsn, wal_end_lsn,
           manifest_sha256, object_uri, verified, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.tenantId,
        input.partitionId,
        input.walStartLsn,
        input.walEndLsn,
        input.manifestSha256,
        input.objectUri,
        input.verified ? 1 : 0,
        input.createdAt,
      );

    const created = this.findBackupManifestById(input.tenantId, input.id);
    if (!created) {
      throw new Error(`Failed to reload inserted backup manifest ${input.id}.`);
    }
    return created;
  }

  public listBackupManifests(tenantId: string, partitionId: string): BackupManifestRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, partition_id, wal_start_lsn, wal_end_lsn,
                manifest_sha256, object_uri, verified, created_at
         FROM advance_grok_f17_backup_manifests
         WHERE tenant_id = ? AND partition_id = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(tenantId, partitionId) as unknown as BackupManifestRow[];
    return rows.map((row) => mapBackupManifestRow(row));
  }

  public findBackupManifestById(tenantId: string, id: string): BackupManifestRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, partition_id, wal_start_lsn, wal_end_lsn,
                manifest_sha256, object_uri, verified, created_at
         FROM advance_grok_f17_backup_manifests
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as unknown as BackupManifestRow | undefined;
    return row ? mapBackupManifestRow(row) : null;
  }
}
