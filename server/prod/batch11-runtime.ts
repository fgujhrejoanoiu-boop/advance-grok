import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch10Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch10Db,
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
} from "./batch10-runtime.ts";

const BATCH11_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0011_prod_batch11_r15_f51_f55.sql", import.meta.url),
);

let cachedBatch11MigrationSql: string | null = null;

export const R16_BATCH11_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f51.robots_compliance_gate": true,
  "r15.f52.encrypted_profile_cookie_vault": true,
  "r15.f53.zod_typed_extraction_pagination": true,
  "r15.f54.shadow_dom_iframe_canvas_bridge": true,
  "r15.f55.destructive_click_guardrail": true,
};

export function evaluateBatch11FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH11_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch11MigrationSql(): string {
  if (!cachedBatch11MigrationSql) {
    cachedBatch11MigrationSql = readFileSync(BATCH11_MIGRATION_PATH, "utf8");
  }
  return cachedBatch11MigrationSql;
}

export function openBatch11Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch10Db(dbPath);
  db.exec(getBatch11MigrationSql());
  return db;
}

let sharedBatch11Db: DatabaseSync | null = null;

export function getSharedBatch11Db(
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  if (!sharedBatch11Db) {
    const dbPath =
      env.ADVANCE_GROK_PROD_DB_PATH?.trim() ||
      path.join(process.cwd(), ".advance-grok-prod-batch11.sqlite");
    sharedBatch11Db = openBatch11Db(dbPath);
  }
  return sharedBatch11Db;
}

export {
  authenticateBatch10Route as authenticateBatch11Route,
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
