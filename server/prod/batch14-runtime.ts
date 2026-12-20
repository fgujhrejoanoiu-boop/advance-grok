import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch13Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch13Db,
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
} from "./batch13-runtime.ts";

const BATCH14_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0014_prod_batch14_r15_f66_f70.sql", import.meta.url),
);

let cachedBatch14MigrationSql: string | null = null;

export const R16_BATCH14_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f66.sovereign_geo_egress": true,
  "r15.f67.smart_dom_idle_sync": true,
  "r15.f68.legacy_portal_form_rpa": true,
  "r15.f69.cross_site_idempotency_guard": true,
  "r15.f70.mcp_browser_server_v2": true,
};

export function evaluateBatch14FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH14_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch14MigrationSql(): string {
  if (!cachedBatch14MigrationSql) {
    cachedBatch14MigrationSql = readFileSync(BATCH14_MIGRATION_PATH, "utf8");
  }
  return cachedBatch14MigrationSql;
}

export function openBatch14Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch13Db(dbPath);
  db.exec(getBatch14MigrationSql());
  return db;
}

let sharedBatch14Db: DatabaseSync | null = null;

export function getSharedBatch14Db(
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  if (!sharedBatch14Db) {
    const dbPath =
      env.ADVANCE_GROK_PROD_DB_PATH?.trim() ||
      path.join(process.cwd(), ".advance-grok-prod-batch14.sqlite");
    sharedBatch14Db = openBatch14Db(dbPath);
  }
  return sharedBatch14Db;
}

export {
  authenticateBatch13Route as authenticateBatch14Route,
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
