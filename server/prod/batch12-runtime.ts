import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch11Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch11Db,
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
} from "./batch11-runtime.ts";

const BATCH12_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0012_prod_batch12_r15_f56_f60.sql", import.meta.url),
);

let cachedBatch12MigrationSql: string | null = null;

export const R16_BATCH12_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f56.cross_browser_qa_matrix": true,
  "r15.f57.speculative_prefetch_cdp_loop": true,
  "r15.f58.hardware_delegated_mfa_broker": true,
  "r15.f59.sovereign_local_vlm_appliance": true,
  "r15.f60.stateful_s3_browser_checkpoints": true,
};

export function evaluateBatch12FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH12_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch12MigrationSql(): string {
  if (!cachedBatch12MigrationSql) {
    cachedBatch12MigrationSql = readFileSync(BATCH12_MIGRATION_PATH, "utf8");
  }
  return cachedBatch12MigrationSql;
}

export function openBatch12Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch11Db(dbPath);
  db.exec(getBatch12MigrationSql());
  return db;
}

let sharedBatch12Db: DatabaseSync | null = null;

export function getSharedBatch12Db(
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  if (!sharedBatch12Db) {
    const dbPath =
      env.ADVANCE_GROK_PROD_DB_PATH?.trim() ||
      path.join(process.cwd(), ".advance-grok-prod-batch12.sqlite");
    sharedBatch12Db = openBatch12Db(dbPath);
  }
  return sharedBatch12Db;
}

export {
  authenticateBatch11Route as authenticateBatch12Route,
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
