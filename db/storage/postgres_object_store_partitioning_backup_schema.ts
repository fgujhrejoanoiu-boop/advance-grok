import { z } from "zod";
import type { Ses2ErrorEnvelope } from "../../server/prod/batch4-runtime.ts";

export const F17_FEATURE_ID = "R15-F17" as const;
export const F17_EVENT_TYPE = "com.kestrel.r15.postgres_object_store_partitioning_backup.v1" as const;
export const F17_API_BASE = "/api/v2/advance_grok/postgres-object-store-partitioning-backup" as const;
export const F17_ALIAS_BASE = "/api/v2/r15-f17" as const;
export const F17_DEFAULT_SHARD_COUNT = 64 as const;

export const PartitionLifecycleStatusSchema = z.enum(["active", "archived", "expired"]);
export type PartitionLifecycleStatus = z.infer<typeof PartitionLifecycleStatusSchema>;

export const CreatePartitionSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  tableName: z.string().regex(/^[a-z][a-z0-9_]{1,62}$/),
  timeRangeKey: z.string().regex(/^\d{4}-\d{2}(-\d{2})?$/),
  shardCount: z.number().int().min(4).max(256).default(F17_DEFAULT_SHARD_COUNT),
  retentionDays: z.number().int().min(7).max(3650).default(90),
  objectStoreBucket: z.string().min(3).max(128).default("s3://advance-grok-backups"),
  simulateStorageDegraded: z.boolean().optional(),
});

export type CreatePartitionInput = z.infer<typeof CreatePartitionSchema>;

export const UpdatePartitionLifecycleSchema = z.object({
  expectedVersion: z.number().int().positive(),
  lifecycleStatus: PartitionLifecycleStatusSchema,
  note: z.string().max(300).optional(),
});

export type UpdatePartitionLifecycleInput = z.infer<typeof UpdatePartitionLifecycleSchema>;

export const CreateBackupManifestSchema = z.object({
  partitionId: z.string().min(1),
  walStartLsn: z.string().regex(/^[0-9A-F]+\/[0-9A-F]+$/i),
  walEndLsn: z.string().regex(/^[0-9A-F]+\/[0-9A-F]+$/i),
  rowCount: z.number().int().min(0),
});

export type CreateBackupManifestInput = z.infer<typeof CreateBackupManifestSchema>;

export const VerifyPitrSchema = z.object({
  partitionId: z.string().min(1),
  targetLsn: z.string().regex(/^[0-9A-F]+\/[0-9A-F]+$/i),
});

export type VerifyPitrInput = z.infer<typeof VerifyPitrSchema>;

export interface PartitionResultPayload {
  partitionTableName: string;
  ddl: string;
  shardBucket: number;
  shardCount: number;
  rangeStartIso: string;
  rangeEndIso: string;
  retentionDays: number;
  objectStoreBucket: string;
  backupPrefixUri: string;
  lifecycleNote?: string;
  degradedFallbackUsed: boolean;
  errorEnvelope?: Ses2ErrorEnvelope;
}

export interface StoragePartitionRecord {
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
  payload: CreatePartitionInput;
  result: PartitionResultPayload;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BackupManifestRecord {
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

export interface PitrVerificationResult {
  partitionId: string;
  targetLsn: string;
  recoverable: boolean;
  checksumsValid: boolean;
  matchedManifestId: string | null;
  walReplayRange: {
    startLsn: string;
    endLsn: string;
  } | null;
  evaluatedManifests: number;
  steps: string[];
  verifiedAt: string;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedRecords: number;
  brokenAtId: string | null;
  reason: string | null;
}
