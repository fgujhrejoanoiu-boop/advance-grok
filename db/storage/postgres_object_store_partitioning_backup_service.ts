import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch4FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SCHEMA_VERSION,
  SES2_TIMEOUTS_MS,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch4-runtime.ts";
import { StoragePartitionRepository } from "./postgres_object_store_partitioning_backup_adapter.ts";
import {
  CreateBackupManifestSchema,
  CreatePartitionSchema,
  F17_API_BASE,
  F17_DEFAULT_SHARD_COUNT,
  F17_EVENT_TYPE,
  F17_FEATURE_ID,
  UpdatePartitionLifecycleSchema,
  VerifyPitrSchema,
  type AuditChainVerificationResult,
  type BackupManifestRecord,
  type PartitionLifecycleStatus,
  type PartitionResultPayload,
  type PitrVerificationResult,
  type StoragePartitionRecord,
} from "./postgres_object_store_partitioning_backup_schema.ts";

const ALLOWED_LIFECYCLE_TRANSITIONS: Readonly<Record<PartitionLifecycleStatus, readonly PartitionLifecycleStatus[]>> = {
  active: ["archived"],
  archived: ["expired"],
  expired: [],
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function computeShardBucket(tenantId: string, shardCount: number = F17_DEFAULT_SHARD_COUNT): number {
  const safeShardCount = Math.max(4, Math.min(256, Math.trunc(shardCount)));
  const digest = sha256Hex(tenantId);
  const hashUint32 = Number.parseInt(digest.slice(0, 8), 16);
  return hashUint32 % safeShardCount;
}

export function resolveTimeRangeBounds(timeRangeKey: string): { rangeStartIso: string; rangeEndIso: string } {
  const parts = timeRangeKey.split("-").map((segment) => Number.parseInt(segment, 10));
  const year = parts[0] ?? 1970;
  const month = parts[1] ?? 1;
  const day = parts[2];

  if (day !== undefined && !Number.isNaN(day)) {
    const startMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    const endMs = Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0);
    return {
      rangeStartIso: new Date(startMs).toISOString(),
      rangeEndIso: new Date(endMs).toISOString(),
    };
  }

  const startMs = Date.UTC(year, month - 1, 1, 0, 0, 0, 0);
  const endMs = Date.UTC(year, month, 1, 0, 0, 0, 0);
  return {
    rangeStartIso: new Date(startMs).toISOString(),
    rangeEndIso: new Date(endMs).toISOString(),
  };
}

export function generatePostgresPartitionDdl(params: {
  tableName: string;
  shardBucket: number;
  timeRangeKey: string;
  rangeStartIso: string;
  rangeEndIso: string;
}): { partitionTableName: string; ddl: string } {
  const shardTag = String(params.shardBucket).padStart(3, "0");
  const rangeTag = params.timeRangeKey.replace(/-/g, "_");
  const partitionTableName = `${params.tableName}_s${shardTag}_${rangeTag}`;
  const ddl = `CREATE TABLE IF NOT EXISTS ${partitionTableName} PARTITION OF ${params.tableName} FOR VALUES FROM ('${params.rangeStartIso}') TO ('${params.rangeEndIso}');`;
  return { partitionTableName, ddl };
}

export function parseWalLsn(lsn: string): bigint {
  const [hiHex, loHex] = lsn.trim().toUpperCase().split("/");
  if (!hiHex || !loHex) {
    throw new Error(`Invalid WAL LSN format: ${lsn}`);
  }
  const hi = BigInt(`0x${hiHex}`);
  const lo = BigInt(`0x${loHex}`);
  return (hi << 32n) | lo;
}

export interface StoragePartitionServiceOptions {
  db: DatabaseSync;
  rateLimiter?: TenantTokenBucketLimiter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  otelBuffer?: OtelSpanRingBuffer;
  featureFlagOverrides?: Record<string, boolean>;
}

export type ServiceErrorResult = {
  ok: false;
  status: number;
  code: string;
  error: string;
  retryAfterSec?: number;
  errorEnvelope?: Ses2ErrorEnvelope;
  details?: unknown;
};

export type CreatePartitionResult =
  | {
      ok: true;
      status: 200 | 201;
      replayed: boolean;
      partition: StoragePartitionRecord;
      degraded_fallback_used: boolean;
      errorEnvelope?: Ses2ErrorEnvelope;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | ServiceErrorResult;

export type UpdatePartitionResult =
  | {
      ok: true;
      status: 200;
      partition: StoragePartitionRecord;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | ServiceErrorResult;

export type CreateBackupManifestResult =
  | {
      ok: true;
      status: 201;
      manifest: BackupManifestRecord;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | ServiceErrorResult;

export type VerifyPitrServiceResult =
  | {
      ok: true;
      status: 200;
      pitr: PitrVerificationResult;
    }
  | ServiceErrorResult;

export interface HealthStatusPayload {
  status: "ok" | "degraded";
  featureId: typeof F17_FEATURE_ID;
  schemaVersion: string;
  circuitState: "closed" | "open" | "half-open";
  timeoutsMs: typeof SES2_TIMEOUTS_MS;
  featureFlags: {
    consistentHashPartitioning: boolean;
    pitrManifestVerification: boolean;
  };
  otel: {
    spansRecorded: number;
    capacity: number;
    recentSpans: OtelSpanRecord[];
  };
}

export class StoragePartitionService {
  private readonly db: DatabaseSync;
  private readonly repo: StoragePartitionRepository;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly otelBuffer: OtelSpanRingBuffer;
  private readonly featureFlagOverrides: Record<string, boolean> | undefined;

  constructor(options: StoragePartitionServiceOptions) {
    this.db = options.db;
    this.repo = new StoragePartitionRepository(options.db);
    this.rateLimiter = options.rateLimiter ?? new TenantTokenBucketLimiter(60, 20);
    this.circuitBreaker = options.circuitBreaker ?? new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.otelBuffer = options.otelBuffer ?? new OtelSpanRingBuffer(1_000);
    this.featureFlagOverrides = options.featureFlagOverrides;
  }

  public getHealth(): HealthStatusPayload {
    const circuitState = this.circuitBreaker.getState();
    return {
      status: circuitState === "open" ? "degraded" : "ok",
      featureId: F17_FEATURE_ID,
      schemaVersion: SCHEMA_VERSION,
      circuitState,
      timeoutsMs: SES2_TIMEOUTS_MS,
      featureFlags: {
        consistentHashPartitioning: evaluateBatch4FeatureFlag(
          "r15.f17.consistent_hash_partitioning",
          this.featureFlagOverrides,
        ),
        pitrManifestVerification: evaluateBatch4FeatureFlag(
          "r15.f17.pitr_manifest_verification",
          this.featureFlagOverrides,
        ),
      },
      otel: {
        spansRecorded: this.otelBuffer.size(),
        capacity: this.otelBuffer.maxCapacity(),
        recentSpans: this.otelBuffer.snapshot(10),
      },
    };
  }

  public createPartition(tenantId: string, rawInput: unknown): CreatePartitionResult {
    const started = performance.now();
    const quota = this.rateLimiter.consume(tenantId, 1);
    if (!quota.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Per-tenant rate limit exceeded for storage partition provisioning.",
        retryAfterSec: quota.retryAfterSec,
      };
    }

    const parsed = CreatePartitionSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid storage partition payload.",
        details: parsed.error.flatten(),
      };
    }

    const input = parsed.data;
    const payloadJson = canonicalJson(input);
    const payloadHash = sha256Hex(payloadJson);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash === payloadHash) {
        const latencyMs = performance.now() - started;
        this.otelBuffer.record({
          featureId: F17_FEATURE_ID,
          tenantId,
          operation: "create_partition_replay",
          durationMs: latencyMs,
          status: existing.degradedFallbackUsed ? "degraded" : "ok",
          attributes: {
            partitionId: existing.id,
            replayed: true,
          },
        });
        return {
          ok: true,
          status: 200,
          replayed: true,
          partition: existing,
          degraded_fallback_used: existing.degradedFallbackUsed,
          errorEnvelope: existing.result.errorEnvelope,
          event: buildCloudEvent(F17_EVENT_TYPE, F17_API_BASE, tenantId, {
            action: "partition.replayed",
            partitionId: existing.id,
            shardBucket: existing.shardBucket,
          }),
        };
      }
      return {
        ok: false,
        status: 409,
        code: "IDEMPOTENCY_CONFLICT",
        error: "Idempotency key has already been used with a different payload.",
      };
    }

    const useConsistentHash = evaluateBatch4FeatureFlag(
      "r15.f17.consistent_hash_partitioning",
      this.featureFlagOverrides,
    );
    const shardBucket = useConsistentHash ? computeShardBucket(tenantId, input.shardCount) : 0;
    const { rangeStartIso, rangeEndIso } = resolveTimeRangeBounds(input.timeRangeKey);
    const { partitionTableName, ddl } = generatePostgresPartitionDdl({
      tableName: input.tableName,
      shardBucket,
      timeRangeKey: input.timeRangeKey,
      rangeStartIso,
      rangeEndIso,
    });

    let degradedFallbackUsed = false;
    let errorEnvelope: Ses2ErrorEnvelope | undefined;

    if (!this.circuitBreaker.allowRequest()) {
      degradedFallbackUsed = true;
      errorEnvelope = buildSes2ErrorEnvelope(
        "OWN17",
        "Object-store backup control plane circuit breaker is open; serving degraded local catalog fallback.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else if (input.simulateStorageDegraded) {
      const nextState = this.circuitBreaker.recordFailure();
      degradedFallbackUsed = true;
      errorEnvelope = buildSes2ErrorEnvelope(
        "OWN17",
        nextState === "open"
          ? "Object-store backup backend failed threshold (5/30s); circuit opened with degraded fallback."
          : "Object-store backup backend transiently degraded; recorded fallback catalog entry.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const now = new Date().toISOString();
    const id = `part_${randomUUID()}`;
    const status = degradedFallbackUsed ? "degraded_fallback" : "provisioned";
    const normalizedBucket = input.objectStoreBucket.replace(/\/+$/, "");
    const backupPrefixUri = `${normalizedBucket}/${tenantId}/${input.tableName}/shard_${String(shardBucket).padStart(3, "0")}/${input.timeRangeKey}`;

    const resultPayload: PartitionResultPayload = {
      partitionTableName,
      ddl,
      shardBucket,
      shardCount: input.shardCount,
      rangeStartIso,
      rangeEndIso,
      retentionDays: input.retentionDays,
      objectStoreBucket: input.objectStoreBucket,
      backupPrefixUri,
      degradedFallbackUsed,
      ...(errorEnvelope ? { errorEnvelope } : {}),
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const created = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      shardBucket,
      timeRangeKey: input.timeRangeKey,
      tableName: input.tableName,
      lifecycleStatus: "active",
      status,
      version: 1,
      payloadJson,
      resultJson: JSON.stringify(resultPayload),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    });

    const latencyMs = performance.now() - started;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F17_FEATURE_ID,
      operation: "create_partition",
      units: 1,
      latencyMs,
    });
    this.otelBuffer.record({
      featureId: F17_FEATURE_ID,
      tenantId,
      operation: "create_partition",
      durationMs: latencyMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        partitionId: created.id,
        shardBucket,
        degradedFallbackUsed,
      },
    });

    return {
      ok: true,
      status: 201,
      replayed: false,
      partition: created,
      degraded_fallback_used: degradedFallbackUsed,
      ...(errorEnvelope ? { errorEnvelope } : {}),
      event: buildCloudEvent(F17_EVENT_TYPE, F17_API_BASE, tenantId, {
        action: "partition.created",
        partitionId: created.id,
        shardBucket,
        tableName: created.tableName,
        degradedFallbackUsed,
      }),
    };
  }

  public getPartition(tenantId: string, id: string): StoragePartitionRecord | null {
    const started = performance.now();
    const record = this.repo.findById(tenantId, id);
    const latencyMs = performance.now() - started;
    this.otelBuffer.record({
      featureId: F17_FEATURE_ID,
      tenantId,
      operation: "get_partition",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        found: record !== null,
      },
    });
    return record;
  }

  public listPartitions(
    tenantId: string,
    options?: { cursor?: string; limit?: number },
  ): { items: StoragePartitionRecord[]; nextCursor: string | null } {
    const started = performance.now();
    const result = this.repo.listByTenant(tenantId, options);
    const latencyMs = performance.now() - started;
    this.otelBuffer.record({
      featureId: F17_FEATURE_ID,
      tenantId,
      operation: "list_partitions",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        count: result.items.length,
      },
    });
    return result;
  }

  public updatePartitionLifecycle(
    tenantId: string,
    id: string,
    rawInput: unknown,
  ): UpdatePartitionResult {
    const started = performance.now();
    const parsed = UpdatePartitionLifecycleSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid partition lifecycle update payload.",
        details: parsed.error.flatten(),
      };
    }

    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Storage partition not found.",
      };
    }

    const input = parsed.data;
    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Version conflict: expected ${input.expectedVersion}, current is ${existing.version}.`,
      };
    }

    const allowedNext = ALLOWED_LIFECYCLE_TRANSITIONS[existing.lifecycleStatus];
    if (!allowedNext.includes(input.lifecycleStatus)) {
      return {
        ok: false,
        status: 409,
        code: "INVALID_LIFECYCLE_TRANSITION",
        error: `Cannot transition partition lifecycle from '${existing.lifecycleStatus}' to '${input.lifecycleStatus}'.`,
      };
    }

    const updatedResult: PartitionResultPayload = {
      ...existing.result,
      ...(input.note !== undefined ? { lifecycleNote: input.note } : {}),
    };
    const now = new Date().toISOString();
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      lifecycleStatus: input.lifecycleStatus,
      resultJson: JSON.stringify(updatedResult),
      updatedAt: now,
    });

    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: "Concurrent modification detected while updating partition lifecycle.",
      };
    }

    const latencyMs = performance.now() - started;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F17_FEATURE_ID,
      operation: "update_partition_lifecycle",
      units: 1,
      latencyMs,
    });
    this.otelBuffer.record({
      featureId: F17_FEATURE_ID,
      tenantId,
      operation: "update_partition_lifecycle",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        partitionId: id,
        from: existing.lifecycleStatus,
        to: updated.lifecycleStatus,
        version: updated.version,
      },
    });

    return {
      ok: true,
      status: 200,
      partition: updated,
      event: buildCloudEvent(F17_EVENT_TYPE, F17_API_BASE, tenantId, {
        action: "partition.lifecycle_updated",
        partitionId: updated.id,
        lifecycleStatus: updated.lifecycleStatus,
        version: updated.version,
      }),
    };
  }

  public deletePartition(tenantId: string, id: string): boolean {
    const started = performance.now();
    const deleted = this.repo.deleteById(tenantId, id);
    const latencyMs = performance.now() - started;
    if (deleted) {
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F17_FEATURE_ID,
        operation: "delete_partition",
        units: 1,
        latencyMs,
      });
    }
    this.otelBuffer.record({
      featureId: F17_FEATURE_ID,
      tenantId,
      operation: "delete_partition",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        partitionId: id,
        deleted,
      },
    });
    return deleted;
  }

  public createBackupManifest(tenantId: string, rawInput: unknown): CreateBackupManifestResult {
    const started = performance.now();
    const quota = this.rateLimiter.consume(tenantId, 1);
    if (!quota.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Per-tenant rate limit exceeded for backup manifest creation.",
        retryAfterSec: quota.retryAfterSec,
      };
    }

    const parsed = CreateBackupManifestSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid backup manifest payload.",
        details: parsed.error.flatten(),
      };
    }

    const input = parsed.data;
    const startLsnVal = parseWalLsn(input.walStartLsn);
    const endLsnVal = parseWalLsn(input.walEndLsn);
    if (endLsnVal < startLsnVal) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_WAL_LSN_RANGE",
        error: "walEndLsn must be greater than or equal to walStartLsn.",
      };
    }

    const partition = this.repo.findById(tenantId, input.partitionId);
    if (!partition) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Target storage partition not found for tenant.",
      };
    }

    const manifestId = `bkp_${randomUUID()}`;
    const normalizedStart = input.walStartLsn.toUpperCase();
    const normalizedEnd = input.walEndLsn.toUpperCase();
    const manifestSha256 = sha256Hex(
      canonicalJson({
        tenantId,
        partitionId: partition.id,
        tableName: partition.tableName,
        shardBucket: partition.shardBucket,
        timeRangeKey: partition.timeRangeKey,
        walStartLsn: normalizedStart,
        walEndLsn: normalizedEnd,
        rowCount: input.rowCount,
      }),
    );

    const safeStart = normalizedStart.replace("/", "_");
    const safeEnd = normalizedEnd.replace("/", "_");
    const objectUri = `${partition.result.backupPrefixUri}/wal_${safeStart}_to_${safeEnd}_${manifestId}.tar.zst`;
    const now = new Date().toISOString();

    const manifest = this.repo.insertBackupManifest({
      id: manifestId,
      tenantId,
      partitionId: partition.id,
      walStartLsn: normalizedStart,
      walEndLsn: normalizedEnd,
      manifestSha256,
      objectUri,
      verified: true,
      createdAt: now,
    });

    const latencyMs = performance.now() - started;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F17_FEATURE_ID,
      operation: "create_backup_manifest",
      units: 1,
      latencyMs,
    });
    this.otelBuffer.record({
      featureId: F17_FEATURE_ID,
      tenantId,
      operation: "create_backup_manifest",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        partitionId: partition.id,
        manifestId: manifest.id,
        rowCount: input.rowCount,
      },
    });

    return {
      ok: true,
      status: 201,
      manifest,
      event: buildCloudEvent(F17_EVENT_TYPE, `${F17_API_BASE}/backups`, tenantId, {
        action: "backup.manifest_created",
        partitionId: partition.id,
        manifestId: manifest.id,
        manifestSha256,
      }),
    };
  }

  public listBackupManifests(tenantId: string, partitionId: string): BackupManifestRecord[] | null {
    const partition = this.repo.findById(tenantId, partitionId);
    if (!partition) {
      return null;
    }
    return this.repo.listBackupManifests(tenantId, partitionId);
  }

  public verifyPitr(tenantId: string, rawInput: unknown): VerifyPitrServiceResult {
    const started = performance.now();
    const parsed = VerifyPitrSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid PITR verification payload.",
        details: parsed.error.flatten(),
      };
    }

    if (!evaluateBatch4FeatureFlag("r15.f17.pitr_manifest_verification", this.featureFlagOverrides)) {
      return {
        ok: false,
        status: 503,
        code: "FEATURE_DISABLED",
        error: "PITR manifest verification feature flag is disabled.",
      };
    }

    const input = parsed.data;
    const partition = this.repo.findById(tenantId, input.partitionId);
    if (!partition) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Target storage partition not found for tenant.",
      };
    }

    const manifests = this.repo.listBackupManifests(tenantId, partition.id);
    const targetVal = parseWalLsn(input.targetLsn);
    const normalizedTarget = input.targetLsn.toUpperCase();

    let matched: BackupManifestRecord | null = null;
    for (const candidate of manifests) {
      const startVal = parseWalLsn(candidate.walStartLsn);
      const endVal = parseWalLsn(candidate.walEndLsn);
      if (targetVal >= startVal && targetVal <= endVal) {
        matched = candidate;
        break;
      }
    }

    const checksumsValid =
      manifests.length > 0 &&
      manifests.every((m) => m.verified && SHA256_HEX_RE.test(m.manifestSha256));
    const recoverable = matched !== null && matched.verified && SHA256_HEX_RE.test(matched.manifestSha256);

    const steps = recoverable && matched
      ? [
          `Fetch base backup archive ${matched.objectUri} and verify SHA-256 ${matched.manifestSha256}.`,
          `Provision target partition ${partition.result.partitionTableName} (shard ${partition.shardBucket}).`,
          `Replay WAL segments from ${matched.walStartLsn} up to recovery_target_lsn = '${normalizedTarget}'.`,
          "Promote recovered partition and validate row-level checksums.",
        ]
      : [
          `No verified backup manifest covers target WAL LSN ${normalizedTarget} for partition ${partition.id}.`,
        ];

    const pitr: PitrVerificationResult = {
      partitionId: partition.id,
      targetLsn: normalizedTarget,
      recoverable,
      checksumsValid,
      matchedManifestId: matched ? matched.id : null,
      walReplayRange: matched
        ? { startLsn: matched.walStartLsn, endLsn: normalizedTarget }
        : null,
      evaluatedManifests: manifests.length,
      steps,
      verifiedAt: new Date().toISOString(),
    };

    const latencyMs = performance.now() - started;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F17_FEATURE_ID,
      operation: "verify_pitr",
      units: 1,
      latencyMs,
    });
    this.otelBuffer.record({
      featureId: F17_FEATURE_ID,
      tenantId,
      operation: "verify_pitr",
      durationMs: latencyMs,
      status: recoverable ? "ok" : "degraded",
      attributes: {
        partitionId: partition.id,
        recoverable,
        evaluatedManifests: manifests.length,
      },
    });

    return {
      ok: true,
      status: 200,
      pitr,
    };
  }

  public verifyAuditChain(tenantId: string): AuditChainVerificationResult {
    const started = performance.now();
    const records = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;

    for (const record of records) {
      if (record.prevChecksum !== expectedPrev) {
        this.otelBuffer.record({
          featureId: F17_FEATURE_ID,
          tenantId,
          operation: "verify_audit_chain",
          durationMs: performance.now() - started,
          status: "error",
          attributes: { valid: false, brokenAtId: record.id },
        });
        return {
          valid: false,
          checkedRecords: records.length,
          brokenAtId: record.id,
          reason: "Previous checksum link mismatch in storage partition audit chain.",
        };
      }

      const recomputed = computeAuditChecksum(
        record.prevChecksum,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.status,
      );
      if (record.auditChecksum !== recomputed) {
        this.otelBuffer.record({
          featureId: F17_FEATURE_ID,
          tenantId,
          operation: "verify_audit_chain",
          durationMs: performance.now() - started,
          status: "error",
          attributes: { valid: false, brokenAtId: record.id },
        });
        return {
          valid: false,
          checkedRecords: records.length,
          brokenAtId: record.id,
          reason: "Audit checksum tampering detected on storage partition record.",
        };
      }

      expectedPrev = record.auditChecksum;
    }

    this.otelBuffer.record({
      featureId: F17_FEATURE_ID,
      tenantId,
      operation: "verify_audit_chain",
      durationMs: performance.now() - started,
      status: "ok",
      attributes: { valid: true, checkedRecords: records.length },
    });

    return {
      valid: true,
      checkedRecords: records.length,
      brokenAtId: null,
      reason: null,
    };
  }
}
