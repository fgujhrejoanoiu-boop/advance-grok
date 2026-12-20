import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch12Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch12Db,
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
} from "./batch12-runtime.ts";

const BATCH13_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0013_prod_batch13_r15_f61_f65.sql", import.meta.url),
);

let cachedBatch13MigrationSql: string | null = null;

export const R16_BATCH13_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f61.cost_circuit_breaker": true,
  "r15.f62.cdp_cloud_grid": true,
  "r15.f63.malware_quarantine": true,
  "r15.f64.wcag_keyboard_auditor": true,
  "r15.f65.nl_playwright_ci_gen": true,
};

export function evaluateBatch13FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH13_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch13MigrationSql(): string {
  if (!cachedBatch13MigrationSql) {
    cachedBatch13MigrationSql = readFileSync(BATCH13_MIGRATION_PATH, "utf8");
  }
  return cachedBatch13MigrationSql;
}

export function openBatch13Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch12Db(dbPath);
  db.exec(getBatch13MigrationSql());
  return db;
}

let sharedBatch13Db: DatabaseSync | null = null;

export function getSharedBatch13Db(
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  if (!sharedBatch13Db) {
    const dbPath =
      env.ADVANCE_GROK_PROD_DB_PATH?.trim() ||
      path.join(process.cwd(), ".advance-grok-prod-batch13.sqlite");
    sharedBatch13Db = openBatch13Db(dbPath);
  }
  return sharedBatch13Db;
}

export {
  authenticateBatch12Route as authenticateBatch13Route,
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
