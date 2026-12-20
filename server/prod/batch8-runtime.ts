import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch7Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch7Db,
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
} from "./batch7-runtime.ts";

const BATCH8_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0008_prod_batch8_r15_f36_f40.sql", import.meta.url),
);

let cachedBatch8MigrationSql: string | null = null;

export const R16_BATCH8_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f36.geo_dns_active_active": true,
  "r15.f36.strict_ttfb_sla_guard": true,
  "r15.f37.federation_capability_handshake": true,
  "r15.f38.l1_standalone_web_shell": true,
  "r15.f39.tauri_offline_vault_encryption": true,
  "r15.f40.kestrel_wave2_binding": true,
};

export function evaluateBatch8FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH8_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch8MigrationSql(): string {
  if (!cachedBatch8MigrationSql) {
    cachedBatch8MigrationSql = readFileSync(BATCH8_MIGRATION_PATH, "utf8");
  }
  return cachedBatch8MigrationSql;
}

export function openBatch8Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch7Db(dbPath);
  db.exec(getBatch8MigrationSql());
  return db;
}

let sharedBatch8Db: DatabaseSync | null = null;

export function getSharedBatch8Db(
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  if (!sharedBatch8Db) {
    const dbPath =
      env.ADVANCE_GROK_PROD_DB_PATH?.trim() ||
      path.join(process.cwd(), ".advance-grok-prod-batch8.sqlite");
    sharedBatch8Db = openBatch8Db(dbPath);
  }
  return sharedBatch8Db;
}

export {
  authenticateBatch7Route as authenticateBatch8Route,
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
