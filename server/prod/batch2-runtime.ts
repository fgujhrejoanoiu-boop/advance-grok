import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  authenticateBatch1Route,
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getBatch1MigrationSql,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  openBatch1Db,
  recordImmutableUsage,
  SCHEMA_VERSION,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
} from "./batch1-runtime.ts";

const BATCH2_MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0002_prod_batch2_r15_f06_f10.sql", import.meta.url),
);

let cachedBatch2MigrationSql: string | null = null;
let sharedDefaultBatch2Db: DatabaseSync | null = null;

/** [SES-2] Canonical timeout policy (ms). */
export const SES2_TIMEOUTS_MS = {
  connectMs: 1_500,
  syncMs: 5_000,
  mediaPdfMs: 30_000,
} as const;

export interface Ses2ErrorEnvelope {
  code: string;
  error: string;
  retryable: boolean;
  degraded_fallback_used: boolean;
  correlation_id: string;
}

/** [SES-2] Standardized provider-unavailable & resilience error envelope. */
export function buildSes2ErrorEnvelope(
  ownerCode: string,
  message: string,
  options?: {
    retryable?: boolean;
    degradedFallbackUsed?: boolean;
    correlationId?: string;
  },
): Ses2ErrorEnvelope {
  return {
    code: ownerCode.endsWith("_PROVIDER_UNAVAILABLE") ? ownerCode : `${ownerCode}_PROVIDER_UNAVAILABLE`,
    error: message,
    retryable: options?.retryable ?? true,
    degraded_fallback_used: options?.degradedFallbackUsed ?? false,
    correlation_id: options?.correlationId ?? `corr_${randomUUID()}`,
  };
}

export interface OtelSpanRecord {
  spanId: string;
  traceId: string;
  featureId: string;
  tenantId: string;
  operation: string;
  durationMs: number;
  status: "ok" | "degraded" | "error";
  attributes: Record<string, string | number | boolean>;
  timestamp: string;
}

/** [SES-3] Non-blocking 1000-event OTel/LLM span ring buffer. */
export class OtelSpanRingBuffer {
  private readonly capacity: number;
  private readonly buffer: OtelSpanRecord[] = [];

  constructor(capacity = 1_000) {
    this.capacity = Math.max(1, Math.trunc(capacity));
  }

  public record(span: Omit<OtelSpanRecord, "spanId" | "traceId" | "timestamp">): OtelSpanRecord {
    const entry: OtelSpanRecord = {
      ...span,
      spanId: randomUUID().slice(0, 16),
      traceId: randomUUID().replace(/-/g, ""),
      timestamp: new Date().toISOString(),
    };
    if (this.buffer.length >= this.capacity) {
      this.buffer.shift();
    }
    this.buffer.push(entry);
    return entry;
  }

  public snapshot(limit = 50): OtelSpanRecord[] {
    const safeLimit = Math.max(1, Math.min(this.capacity, Math.trunc(limit)));
    return this.buffer.slice(-safeLimit);
  }

  public size(): number {
    return this.buffer.length;
  }

  public maxCapacity(): number {
    return this.capacity;
  }
}

/** [SES-3] R16 static local feature-flag defaults. */
export const R16_DEFAULT_FEATURE_FLAGS: Readonly<Record<string, boolean>> = {
  "r15.f06.predicate_pushdown": true,
  "r15.f06.r22_bitmap_prefilter": true,
  "r15.f07.per_site_rules": true,
  "r15.f07.per_target_breakers": true,
  "r15.f08.mcp_jsonrpc": true,
  "r15.f08.abi_v2_lens": true,
  "r15.f09.zed_token_consistency": true,
  "r15.f09.transactional_outbox": true,
  "r15.f10.openai_compat": true,
  "r15.f10.strict_dlp_redaction": true,
};

export function evaluateLocalFeatureFlag(
  flagKey: string,
  overrides?: Readonly<Record<string, boolean>>,
): boolean {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, flagKey)) {
    return Boolean(overrides[flagKey]);
  }
  return R16_DEFAULT_FEATURE_FLAGS[flagKey] ?? false;
}

export interface SseFrame {
  id: string;
  event: string;
  data: unknown;
}

/** [FR02] Formats a single Server-Sent Events (SSE) frame. */
export function formatSseFrame(frame: SseFrame): string {
  return `id: ${frame.id}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`;
}

/** [FR02] Writes a complete SSE progress stream response cleanly. */
export function writeSseStream(res: ServerResponse, frames: readonly SseFrame[]): void {
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Connection", "keep-alive");
  const payload = frames.map((frame) => formatSseFrame(frame)).join("");
  res.end(payload);
}

export function getBatch2MigrationSql(): string {
  if (cachedBatch2MigrationSql === null) {
    cachedBatch2MigrationSql = readFileSync(BATCH2_MIGRATION_PATH, "utf8");
  }
  return cachedBatch2MigrationSql;
}

export function openBatch2Db(dbPath = ":memory:"): DatabaseSync {
  const db = openBatch1Db(dbPath);
  db.exec(getBatch2MigrationSql());
  return db;
}

export function getDefaultBatch2Db(): DatabaseSync {
  if (sharedDefaultBatch2Db === null) {
    const configured = process.env.ADVANCE_GROK_SQLITE_PATH?.trim();
    const target = configured && configured.length > 0 ? path.resolve(configured) : ":memory:";
    sharedDefaultBatch2Db = openBatch2Db(target);
  }
  return sharedDefaultBatch2Db;
}

export {
  authenticateBatch1Route as authenticateBatch2Route,
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getBatch1MigrationSql,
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
