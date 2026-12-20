import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch9Route,
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  formatSseFrame,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch9Db,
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
} from "./batch9-runtime.ts";

const BATCH10_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0010_prod_batch10_r15_f46_f50.sql", import.meta.url),
);

let cachedBatch10MigrationSql: string | null = null;

export const R16_BATCH10_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f46.webrtc_hitl_takeover": true,
  "r15.f46.sla_timeout_alert": true,
  "r15.f47.signed_action_proof_merkle": true,
  "r15.f48.parallel_multi_tab_swarm": true,
  "r15.f49.autonomous_visual_web_qa": true,
  "r15.f50.ui_to_api_har_promotion": true,
};

export function evaluateBatch10FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH10_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch10MigrationSql(): string {
  if (!cachedBatch10MigrationSql) {
    cachedBatch10MigrationSql = readFileSync(BATCH10_MIGRATION_PATH, "utf8");
  }
  return cachedBatch10MigrationSql;
}

export function openBatch10Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch9Db(dbPath);
  db.exec(getBatch10MigrationSql());
  return db;
}

let sharedBatch10Db: DatabaseSync | null = null;

export function getSharedBatch10Db(
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  if (!sharedBatch10Db) {
    const dbPath =
      env.ADVANCE_GROK_PROD_DB_PATH?.trim() ||
      path.join(process.cwd(), ".advance-grok-prod-batch10.sqlite");
    sharedBatch10Db = openBatch10Db(dbPath);
  }
  return sharedBatch10Db;
}

export {
  authenticateBatch9Route as authenticateBatch10Route,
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
