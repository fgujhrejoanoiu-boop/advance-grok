import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { RouteContext } from "../routes/pass.ts";
import {
  API_KEYS_SCHEMA_SQL,
  requireValidatedEnvSecret,
  verifyTenantAuth,
  type VerifiedPrincipal,
} from "../security/tenant-auth-guard.ts";

export const GENESIS_CHECKSUM = "0".repeat(64);
export const SCHEMA_VERSION = "internal.core.v1";

const MIGRATION_PATH = fileURLToPath(
  new URL("../../db/migrations/0001_prod_batch1_r15_f01_f05.sql", import.meta.url),
);

let cachedMigrationSql: string | null = null;
let sharedDefaultDb: DatabaseSync | null = null;

export function getBatch1MigrationSql(): string {
  if (cachedMigrationSql === null) {
    cachedMigrationSql = readFileSync(MIGRATION_PATH, "utf8");
  }
  return cachedMigrationSql;
}

export function openBatch1Db(dbPath = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
  }
  db.exec(API_KEYS_SCHEMA_SQL);
  db.exec(getBatch1MigrationSql());
  return db;
}

export function getDefaultBatch1Db(): DatabaseSync {
  if (sharedDefaultDb === null) {
    const configured = process.env.ADVANCE_GROK_SQLITE_PATH?.trim();
    const target = configured && configured.length > 0 ? path.resolve(configured) : ":memory:";
    sharedDefaultDb = openBatch1Db(target);
  }
  return sharedDefaultDb;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function hmacSha256Hex(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

export function verifyHmacSha256Hex(secret: string, payload: string, signatureHex: string): boolean {
  const expected = hmacSha256Hex(secret, payload);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signatureHex, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface AesGcmEnvelope {
  alg: "aes-256-gcm";
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
  keyFingerprint: string;
}

function deriveAes256Key(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

export function aes256GcmEncrypt(secret: string, plaintext: string): AesGcmEnvelope {
  const key = deriveAes256Key(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: "aes-256-gcm",
    ivHex: iv.toString("hex"),
    tagHex: tag.toString("hex"),
    ciphertextHex: encrypted.toString("hex"),
    keyFingerprint: sha256Hex(key).slice(0, 16),
  };
}

export function aes256GcmDecrypt(secret: string, envelope: AesGcmEnvelope): string {
  const key = deriveAes256Key(secret);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(envelope.tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertextHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function computeAuditChecksum(
  prevChecksum: string,
  tenantId: string,
  idempotencyKey: string,
  payloadHash: string,
  status: string,
): string {
  return sha256Hex(`${prevChecksum}|${tenantId}|${idempotencyKey}|${payloadHash}|${status}`);
}

export interface CloudEventEnvelope<T> {
  specversion: "1.0";
  id: string;
  type: string;
  source: string;
  subject: string;
  time: string;
  datacontenttype: "application/json";
  data: T;
}

export function buildCloudEvent<T>(
  type: string,
  source: string,
  tenantId: string,
  data: T,
): CloudEventEnvelope<T> {
  return {
    specversion: "1.0",
    id: randomUUID(),
    type,
    source,
    subject: `tenant/${tenantId}`,
    time: new Date().toISOString(),
    datacontenttype: "application/json",
    data,
  };
}

export interface DagEdge {
  from: string;
  to: string;
}

export interface DagValidationResult {
  ok: boolean;
  order: string[];
  error?: string;
}

export function validateDagAcyclicKahn(
  nodeIds: readonly string[],
  edges: readonly DagEdge[],
  maxNodes = 64,
  maxEdges = 128,
): DagValidationResult {
  if (nodeIds.length === 0) {
    return { ok: false, order: [], error: "DAG must contain at least one node." };
  }
  if (nodeIds.length > maxNodes) {
    return { ok: false, order: [], error: `DAG exceeds max nodes (${maxNodes}).` };
  }
  if (edges.length > maxEdges) {
    return { ok: false, order: [], error: `DAG exceeds max edges (${maxEdges}).` };
  }

  const uniqueNodes = new Set<string>();
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();

  for (const id of nodeIds) {
    if (uniqueNodes.has(id)) {
      return { ok: false, order: [], error: `Duplicate DAG node id: ${id}` };
    }
    uniqueNodes.add(id);
    inDegree.set(id, 0);
    adj.set(id, []);
  }

  for (const edge of edges) {
    if (!uniqueNodes.has(edge.from) || !uniqueNodes.has(edge.to)) {
      return {
        ok: false,
        order: [],
        error: `DAG edge references unknown node (${edge.from} -> ${edge.to}).`,
      };
    }
    if (edge.from === edge.to) {
      return { ok: false, order: [], error: `Self-loop cycle detected on node ${edge.from}.` };
    }
    adj.get(edge.from)?.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  queue.sort();

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    order.push(current);
    const neighbors = adj.get(current) ?? [];
    for (const next of neighbors) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
        queue.sort();
      }
    }
  }

  if (order.length !== uniqueNodes.size) {
    return { ok: false, order: [], error: "Cycle detected in DAG via Kahn topological sort." };
  }

  return { ok: true, order };
}

export type CircuitState = "closed" | "open" | "half-open";

export class SlidingWindowCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private failureTimestamps: number[] = [];
  private openedAt: number | null = null;

  constructor(failureThreshold = 5, windowMs = 30_000, cooldownMs = 15_000) {
    this.failureThreshold = failureThreshold;
    this.windowMs = windowMs;
    this.cooldownMs = cooldownMs;
  }

  public getState(now = Date.now()): CircuitState {
    if (this.openedAt !== null) {
      if (now - this.openedAt >= this.cooldownMs) {
        return "half-open";
      }
      return "open";
    }
    return "closed";
  }

  public allowRequest(now = Date.now()): boolean {
    const state = this.getState(now);
    return state !== "open";
  }

  public recordSuccess(): void {
    this.failureTimestamps = [];
    this.openedAt = null;
  }

  public recordFailure(now = Date.now()): CircuitState {
    this.failureTimestamps = this.failureTimestamps.filter((ts) => now - ts <= this.windowMs);
    this.failureTimestamps.push(now);
    if (this.failureTimestamps.length >= this.failureThreshold) {
      this.openedAt = now;
      return "open";
    }
    return "closed";
  }
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

export class TenantTokenBucketLimiter {
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(capacity = 30, refillPerSecond = 10) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
  }

  public consume(tenantId: string, cost = 1, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const existing = this.buckets.get(tenantId) ?? { tokens: this.capacity, lastRefillMs: now };
    const elapsedSec = Math.max(0, (now - existing.lastRefillMs) / 1000);
    const refilled = Math.min(this.capacity, existing.tokens + elapsedSec * this.refillPerSecond);
    if (refilled < cost) {
      this.buckets.set(tenantId, { tokens: refilled, lastRefillMs: now });
      const needed = cost - refilled;
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil(needed / this.refillPerSecond)),
      };
    }
    this.buckets.set(tenantId, { tokens: refilled - cost, lastRefillMs: now });
    return { allowed: true, retryAfterSec: 0 };
  }
}

export function recordImmutableUsage(
  db: DatabaseSync,
  input: {
    tenantId: string;
    featureId: string;
    operation: string;
    units: number;
    latencyMs: number;
  },
): string {
  const id = `usg_${randomUUID()}`;
  db.prepare(
    `INSERT INTO advance_grok_usage_ledger (id, tenant_id, feature_id, operation, units, latency_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.tenantId,
    input.featureId,
    input.operation,
    Math.max(0, Math.trunc(input.units)),
    Math.max(0, input.latencyMs),
    new Date().toISOString(),
  );
  return id;
}

export function getTenantUsageTotal(db: DatabaseSync, tenantId: string, featureId: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(units), 0) AS total
       FROM advance_grok_usage_ledger
       WHERE tenant_id = ? AND feature_id = ?`,
    )
    .get(tenantId, featureId) as { total: number } | undefined;
  return Number(row?.total ?? 0);
}

export function getValidatedSigningSecret(
  envName = "ADVANCE_GROK_SIGNING_SECRET",
  envSource: Record<string, string | undefined> = process.env,
): string {
  return requireValidatedEnvSecret(envName, 32, envSource);
}

export function authenticateBatch1Route(
  db: DatabaseSync,
  ctx: RouteContext,
  requiredPermissions: readonly string[],
): { ok: true; principal: VerifiedPrincipal } | { ok: false } {
  const outcome = verifyTenantAuth({
    db,
    req: ctx.req,
    res: ctx.res,
    requestAuth: ctx.auth,
    requiredPermissions,
  });
  if (!outcome.ok) {
    ctx.json(ctx.res, outcome.status, {
      error: outcome.error,
      code: outcome.code,
    });
    return { ok: false };
  }
  return { ok: true, principal: outcome.principal };
}
