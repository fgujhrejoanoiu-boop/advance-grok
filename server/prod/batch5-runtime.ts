import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch1Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch4Db,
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
} from "./batch4-runtime.ts";

const BATCH5_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0005_prod_batch5_r15_f21_f25.sql", import.meta.url),
);

let cachedBatch5MigrationSql: string | null = null;
let sharedDefaultBatch5Db: DatabaseSync | null = null;

/** [SES-3] R16 static local feature-flag defaults for Batch 5 (R15-F21..R15-F25). */
export const R16_BATCH5_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f21.singleflight_coalescing": true,
  "r15.f21.adaptive_lru_cache": true,
  "r15.f22.yjs_delta_sync": true,
  "r15.f22.presence_ttl_eviction": true,
  "r15.f23.rs256_embed_jwt": true,
  "r15.f24.deterministic_pdfa_ast": true,
  "r15.f25.murmurhash3_sticky_bucketing": true,
};

export function evaluateBatch5FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH5_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch5MigrationSql(): string {
  if (cachedBatch5MigrationSql === null) {
    cachedBatch5MigrationSql = readFileSync(BATCH5_MIGRATION_PATH, "utf8");
  }
  return cachedBatch5MigrationSql;
}

export function openBatch5Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch4Db(dbPath);
  db.exec(getBatch5MigrationSql());
  return db;
}

export function getSharedBatch5Db(env: Record<string, string | undefined> = process.env): DatabaseSync {
  if (sharedDefaultBatch5Db !== null) {
    return sharedDefaultBatch5Db;
  }
  const dbPath =
    env.ADVANCE_GROK_DB_PATH?.trim() ||
    path.join(process.cwd(), ".advance-grok-prod-batch5.sqlite");
  sharedDefaultBatch5Db = openBatch5Db(dbPath);
  return sharedDefaultBatch5Db;
}

export {
  authenticateBatch1Route,
  authenticateBatch1Route as authenticateBatch5Route,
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
