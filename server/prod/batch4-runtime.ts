import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch2Route as authenticateBatch1Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch2Db,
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
} from "./batch2-runtime.ts";

const BATCH4_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0004_prod_batch4_r15_f16_f20.sql", import.meta.url),
);

let cachedBatch4MigrationSql: string | null = null;
let sharedDefaultBatch4Db: DatabaseSync | null = null;

/** [SES-3] R16 static local feature-flag defaults for Batch 4 (R15-F16..R15-F20). */
export const R16_BATCH4_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f16.frozen_v1_openapi_codegen": true,
  "r15.f16.grpc_proto_export": true,
  "r15.f17.consistent_hash_partitioning": true,
  "r15.f17.pitr_manifest_verification": true,
  "r15.f18.aes256_gcm_e2ee_vault": true,
  "r15.f18.zanzibar_zedtoken_cache": true,
  "r15.f19.progressive_onboarding_fsm": true,
  "r15.f19.zero_friction_har_importer": true,
  "r15.f20.stripe_hmac_webhook_verify": true,
  "r15.f20.windowed_entitlement_cache": true,
};

export function evaluateBatch4FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH4_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch4MigrationSql(): string {
  if (cachedBatch4MigrationSql === null) {
    cachedBatch4MigrationSql = readFileSync(BATCH4_MIGRATION_PATH, "utf8");
  }
  return cachedBatch4MigrationSql;
}

export function openBatch4Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch2Db(dbPath);
  db.exec(getBatch4MigrationSql());
  return db;
}

export function getSharedBatch4Db(env: Record<string, string | undefined> = process.env): DatabaseSync {
  if (sharedDefaultBatch4Db !== null) {
    return sharedDefaultBatch4Db;
  }
  const dbPath =
    env.ADVANCE_GROK_DB_PATH?.trim() ||
    path.join(process.cwd(), ".advance-grok-prod-batch4.sqlite");
  sharedDefaultBatch4Db = openBatch4Db(dbPath);
  return sharedDefaultBatch4Db;
}

export {
  authenticateBatch1Route,
  authenticateBatch1Route as authenticateBatch4Route,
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
