import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch14Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch14Db,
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
} from "./batch14-runtime.ts";

const BATCH15_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0015_prod_batch15_r15_f71_f75.sql", import.meta.url),
);

let cachedBatch15MigrationSql: string | null = null;

export const R16_BATCH15_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f71.desktop_local_companion": true,
  "r15.f72.visual_dom_ipi_sanitizer": true,
  "r15.f73.fair_share_pool_preemption": true,
  "r15.f74.compliant_captcha_human_queue": true,
  "r15.f75.adaptive_viewport_tiler": true,
};

export function evaluateBatch15FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH15_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch15MigrationSql(): string {
  if (!cachedBatch15MigrationSql) {
    cachedBatch15MigrationSql = readFileSync(BATCH15_MIGRATION_PATH, "utf8");
  }
  return cachedBatch15MigrationSql;
}

export function openBatch15Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch14Db(dbPath);
  db.exec(getBatch15MigrationSql());
  return db;
}

let sharedBatch15Db: DatabaseSync | null = null;

export function getSharedBatch15Db(
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  if (!sharedBatch15Db) {
    const dbPath =
      env.ADVANCE_GROK_PROD_DB_PATH?.trim() ||
      path.join(process.cwd(), ".advance-grok-prod-batch15.sqlite");
    sharedBatch15Db = openBatch15Db(dbPath);
  }
  return sharedBatch15Db;
}

export {
  authenticateBatch14Route as authenticateBatch15Route,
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
