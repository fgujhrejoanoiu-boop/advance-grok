import { readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch2Route,
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getBatch1MigrationSql,
  getBatch2MigrationSql,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch2Db,
  recordImmutableUsage,
  SCHEMA_VERSION,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
} from "./batch2-runtime.ts";

const BATCH3_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0003_prod_batch3_r15_f11_f15.sql", import.meta.url),
);

let cachedBatch3MigrationSql: string | null = null;
let sharedDefaultBatch3Db: DatabaseSync | null = null;

export function getBatch3MigrationSql(): string {
  if (cachedBatch3MigrationSql === null) {
    cachedBatch3MigrationSql = readFileSync(BATCH3_MIGRATION_PATH, "utf8");
  }
  return cachedBatch3MigrationSql;
}

export function openBatch3Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch2Db(dbPath);
  db.exec(getBatch3MigrationSql());
  return db;
}

export function getDefaultBatch3Db(): DatabaseSync {
  if (sharedDefaultBatch3Db === null) {
    const configured = process.env.ADVANCE_GROK_SQLITE_PATH?.trim();
    const target = configured && configured.length > 0 ? path.resolve(configured) : ":memory:";
    sharedDefaultBatch3Db = openBatch3Db(target);
  }
  return sharedDefaultBatch3Db;
}

export {
  authenticateBatch2Route as authenticateBatch3Route,
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getBatch1MigrationSql,
  getBatch2MigrationSql,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  recordImmutableUsage,
  SCHEMA_VERSION,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
};
