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
  openBatch5Db,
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
} from "./batch5-runtime.ts";

const BATCH6_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0006_prod_batch6_r15_f26_f30.sql", import.meta.url),
);

let cachedBatch6MigrationSql: string | null = null;
let sharedDefaultBatch6Db: DatabaseSync | null = null;

/** [SES-3] R16 static local feature-flag defaults for Batch 6 (R15-F26..R15-F30). */
export const R16_BATCH6_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f26.dkim_rsa_signing": true,
  "r15.f26.mta_sts_enforcement": true,
  "r15.f27.scim_atomic_rebac_sync": true,
  "r15.f27.sso_oidc_saml_verify": true,
  "r15.f28.lightrag_two_hop_retrieval": true,
  "r15.f29.silero_vad_endpointing": true,
  "r15.f29.streaming_opus_pcm": true,
  "r15.f30.confidence_routed_ocr": true,
};

export function evaluateBatch6FeatureFlag(
  flagKey: string,
  overrides?: Record<string, boolean>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_BATCH6_FEATURE_FLAGS[flagKey] ?? false;
}

export function getBatch6MigrationSql(): string {
  if (cachedBatch6MigrationSql === null) {
    cachedBatch6MigrationSql = readFileSync(BATCH6_MIGRATION_PATH, "utf8");
  }
  return cachedBatch6MigrationSql;
}

export function openBatch6Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch5Db(dbPath);
  db.exec(getBatch6MigrationSql());
  return db;
}

export function getSharedBatch6Db(env: Record<string, string | undefined> = process.env): DatabaseSync {
  if (sharedDefaultBatch6Db !== null) {
    return sharedDefaultBatch6Db;
  }
  const dbPath =
    env.ADVANCE_GROK_DB_PATH?.trim() ||
    path.join(process.cwd(), ".advance-grok-prod-batch6.sqlite");
  sharedDefaultBatch6Db = openBatch6Db(dbPath);
  return sharedDefaultBatch6Db;
}

export {
  authenticateBatch1Route,
  authenticateBatch1Route as authenticateBatch6Route,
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
