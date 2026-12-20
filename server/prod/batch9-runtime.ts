import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch8Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch8Db,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SCHEMA_VERSION,
  SES2_TIMEOUTS_MS,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  writeSseStream,
  type CloudEventEnvelope,
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
} from "./batch8-runtime.ts";

const BATCH9_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0009_prod_batch9_r15_f41_f45.sql", import.meta.url),
);

let cachedBatch9MigrationSql: string | null = null;

export const R16_BATCH9_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f41.axtree_first_vlm_fallback": true,
  "r15.f41.strict_pii_strip_pre_vlm": true,
  "r15.f42.deterministic_dag_replay": true,
  "r15.f43.semantic_selector_auto_heal": true,
  "r15.f44.firecracker_cow_snapshot_pool": true,
  "r15.f45.zero_exposure_blind_fill": true,
};

export function evaluateBatch9FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH9_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch9MigrationSql(): string {
  if (!cachedBatch9MigrationSql) {
    cachedBatch9MigrationSql = readFileSync(BATCH9_MIGRATION_PATH, "utf8");
  }
  return cachedBatch9MigrationSql;
}

export function openBatch9Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch8Db(dbPath);
  db.exec(getBatch9MigrationSql());
  return db;
}

let sharedBatch9Db: DatabaseSync | null = null;

export function getSharedBatch9Db(
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  if (!sharedBatch9Db) {
    const dbPath =
      env.ADVANCE_GROK_PROD_DB_PATH?.trim() ||
      path.join(process.cwd(), ".advance-grok-prod-batch9.sqlite");
    sharedBatch9Db = openBatch9Db(dbPath);
  }
  return sharedBatch9Db;
}

export {
  authenticateBatch8Route as authenticateBatch9Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SCHEMA_VERSION,
  SES2_TIMEOUTS_MS,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  writeSseStream,
  type CloudEventEnvelope,
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
};
