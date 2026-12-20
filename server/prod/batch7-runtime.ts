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
  openBatch6Db,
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
} from "./batch6-runtime.ts";

const BATCH7_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0007_prod_batch7_r15_f31_f35.sql", import.meta.url),
);

let cachedBatch7MigrationSql: string | null = null;
let sharedDefaultBatch7Db: DatabaseSync | null = null;

/** [SES-3] R16 static local feature-flag defaults for Batch 7 (R15-F31..R15-F35). */
export const R16_BATCH7_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f31.airgap_gitops_reconcile": true,
  "r15.f31.strict_digest_pinning": true,
  "r15.f32.capability_sandbox": true,
  "r15.f33.icu_rtl_compliance": true,
  "r15.f34.offline_opfs_sync": true,
  "r15.f35.bounded_react_graph": true,
};

export function evaluateBatch7FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH7_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch7MigrationSql(): string {
  if (cachedBatch7MigrationSql === null) {
    cachedBatch7MigrationSql = readFileSync(BATCH7_MIGRATION_PATH, "utf8");
  }
  return cachedBatch7MigrationSql;
}

export function openBatch7Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch6Db(dbPath);
  db.exec(getBatch7MigrationSql());
  return db;
}

export function getSharedBatch7Db(env: Record<string, string | undefined> = process.env): DatabaseSync {
  if (sharedDefaultBatch7Db !== null) {
    return sharedDefaultBatch7Db;
  }
  const dbPath =
    env.ADVANCE_GROK_DB_PATH?.trim() ||
    path.join(process.cwd(), ".advance-grok-prod-batch7.sqlite");
  sharedDefaultBatch7Db = openBatch7Db(dbPath);
  return sharedDefaultBatch7Db;
}

export {
  authenticateBatch1Route,
  authenticateBatch1Route as authenticateBatch7Route,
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
