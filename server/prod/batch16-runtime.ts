import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch15Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch15Db,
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
} from "./batch15-runtime.ts";

const BATCH16_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0016_prod_batch16_r15_f76_f80.sql", import.meta.url),
);

let cachedBatch16MigrationSql: string | null = null;

export const R16_BATCH16_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f76.soc2_hipaa_session_vault": true,
  "r15.f77.recorded_har_eval_harness": true,
  "r15.f78.browser_farm_snapshot_optimizer": true,
  "r15.f79.open_weight_gui_models": true,
  "r15.f80.autonomous_nl_ai_execution": true,
};

export function evaluateBatch16FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH16_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch16MigrationSql(): string {
  if (!cachedBatch16MigrationSql) {
    cachedBatch16MigrationSql = readFileSync(BATCH16_MIGRATION_PATH, "utf8");
  }
  return cachedBatch16MigrationSql;
}

export function openBatch16Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch15Db(dbPath);
  db.exec(getBatch16MigrationSql());
  return db;
}

let sharedBatch16Db: DatabaseSync | null = null;

export function getSharedBatch16Db(
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  if (!sharedBatch16Db) {
    const dbPath =
      env.ADVANCE_GROK_PROD_DB_PATH?.trim() ||
      path.join(process.cwd(), ".advance-grok-prod-batch16.sqlite");
    sharedBatch16Db = openBatch16Db(dbPath);
  }
  return sharedBatch16Db;
}

export {
  authenticateBatch15Route as authenticateBatch16Route,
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
