import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, readBody } from "../../server/harness/http.ts";
import {
  getTenantUsageTotal,
  openBatch4Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch4-runtime.ts";
import type { RequestAuth } from "../../server/request-auth.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createStoragePartitionRoute } from "../../server/routes/postgres-object-store-partitioning-backup.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F17_ALIAS_BASE,
  F17_API_BASE,
  F17_FEATURE_ID,
} from "./postgres_object_store_partitioning_backup_schema.ts";
import {
  computeShardBucket,
  generatePostgresPartitionDdl,
  resolveTimeRangeBounds,
} from "./postgres_object_store_partitioning_backup_service.ts";

interface MockHttpResult {
  passed: boolean;
  statusCode: number;
  headers: Record<string, string>;
  rawBody: string;
  body: Record<string, unknown> | null;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    apiKey?: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<MockHttpResult> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : "";
  const reqStream = Readable.from(payload ? [Buffer.from(payload, "utf8")] : []);
  const reqHeaders: Record<string, string> = {};
  if (options.apiKey) {
    reqHeaders["x-api-key"] = options.apiKey;
  }
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      reqHeaders[k.toLowerCase()] = v;
    }
  }

  const req = Object.assign(reqStream, {
    method: options.method,
    url: options.path,
    headers: reqHeaders,
  }) as unknown as IncomingMessage;

  const headers: Record<string, string> = {};
  let statusCode = 200;
  let rawBody = "";
  let headersSent = false;
  let writableEnded = false;

  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return writableEnded;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v;
        }
      }
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        rawBody += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      headersSent = true;
      writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  const url = new URL(`http://127.0.0.1${options.path}`);
  const auth: RequestAuth = { kind: "loopback", scopes: [] };
  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: options.method,
    auth,
    json,
    readBody,
  };

  const out = await handler(ctx);
  let parsed: Record<string, unknown> | null = null;
  if (rawBody.length > 0 && (headers["content-type"] ?? "").includes("application/json")) {
    parsed = JSON.parse(rawBody) as Record<string, unknown>;
  }

  return {
    passed: out === PASS,
    statusCode,
    headers,
    rawBody,
    body: parsed,
  };
}

describe("R15-F17 Postgres/Object-Store Partitioning & Backup", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch4Db(":memory:");
    route = createStoragePartitionRoute({ db });
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant_alpha_9f3a",
      actorId: "actor_alpha_ops",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant_beta_7c1e",
      actorId: "actor_beta_ops",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("performs full SQLite CRUD lifecycle with cursor pagination", async () => {
    const create1 = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-crud-part-001",
        tableName: "telemetry_events",
        timeRangeKey: "2026-01",
        shardCount: 64,
        retentionDays: 180,
      },
    });
    expect(create1.statusCode).toBe(201);
    const part1 = create1.body?.partition as Record<string, unknown>;
    expect(part1.id).toBeTypeOf("string");
    expect(part1.lifecycleStatus).toBe("active");
    expect(part1.version).toBe(1);

    const create2 = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-crud-part-002",
        tableName: "telemetry_events",
        timeRangeKey: "2026-02",
        shardCount: 64,
      },
    });
    expect(create2.statusCode).toBe(201);

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}/${String(part1.id)}`,
      apiKey: tenantAKey,
    });
    expect(fetched.statusCode).toBe(200);
    expect((fetched.body?.partition as Record<string, unknown> | undefined)?.id).toBe(part1.id);

    const page1 = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}?limit=1`,
      apiKey: tenantAKey,
    });
    expect(page1.statusCode).toBe(200);
    expect((page1.body?.items as unknown[] | undefined)?.length).toBe(1);
    expect(page1.body?.nextCursor).toBeTypeOf("string");

    const page2 = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}?limit=1&cursor=${encodeURIComponent(String(page1.body?.nextCursor))}`,
      apiKey: tenantAKey,
    });
    expect(page2.statusCode).toBe(200);
    expect((page2.body?.items as unknown[] | undefined)?.length).toBe(1);
  });

  it("computes deterministic shard routing and generates ISO time-range Postgres partition DDL", async () => {
    const bucket1 = computeShardBucket("tenant_alpha_9f3a", 64);
    const bucket2 = computeShardBucket("tenant_alpha_9f3a", 64);
    expect(bucket1).toBe(bucket2);
    expect(bucket1).toBeGreaterThanOrEqual(0);
    expect(bucket1).toBeLessThan(64);

    const monthBounds = resolveTimeRangeBounds("2026-12");
    expect(monthBounds.rangeStartIso).toBe("2026-12-01T00:00:00.000Z");
    expect(monthBounds.rangeEndIso).toBe("2027-01-01T00:00:00.000Z");

    const dayBounds = resolveTimeRangeBounds("2026-06-15");
    expect(dayBounds.rangeStartIso).toBe("2026-06-15T00:00:00.000Z");
    expect(dayBounds.rangeEndIso).toBe("2026-06-16T00:00:00.000Z");

    const { ddl } = generatePostgresPartitionDdl({
      tableName: "audit_logs",
      shardBucket: bucket1,
      timeRangeKey: "2026-06-15",
      rangeStartIso: dayBounds.rangeStartIso,
      rangeEndIso: dayBounds.rangeEndIso,
    });
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS audit_logs_s");
    expect(ddl).toContain("PARTITION OF audit_logs");
    expect(ddl).toContain("FOR VALUES FROM ('2026-06-15T00:00:00.000Z') TO ('2026-06-16T00:00:00.000Z')");
  });

  it("creates object-store backup manifests and verifies PITR recovery plans and SHA-256 checksums", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-backup-pitr-001",
        tableName: "ledger_entries",
        timeRangeKey: "2026-03",
        objectStoreBucket: "s3://kestrel-prod-wal-backups",
      },
    });
    expect(created.statusCode).toBe(201);
    const partitionId = String((created.body?.partition as Record<string, unknown> | undefined)?.id);

    const manifestRes = await invokeRoute(route, {
      method: "POST",
      path: `${F17_API_BASE}/backups`,
      apiKey: tenantAKey,
      body: {
        partitionId,
        walStartLsn: "0/16B3748",
        walEndLsn: "0/16B9900",
        rowCount: 42_500,
      },
    });
    expect(manifestRes.statusCode).toBe(201);
    const manifest = manifestRes.body?.manifest as Record<string, unknown>;
    expect(String(manifest.manifestSha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(String(manifest.objectUri)).toContain("s3://kestrel-prod-wal-backups");

    const listRes = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}/backups/${partitionId}`,
      apiKey: tenantAKey,
    });
    expect(listRes.statusCode).toBe(200);
    expect((listRes.body?.manifests as unknown[] | undefined)?.length).toBe(1);

    const pitrOk = await invokeRoute(route, {
      method: "POST",
      path: `${F17_API_BASE}/pitr/verify`,
      apiKey: tenantAKey,
      body: {
        partitionId,
        targetLsn: "0/16B5000",
      },
    });
    expect(pitrOk.statusCode).toBe(200);
    const pitr = pitrOk.body?.pitr as Record<string, unknown>;
    expect(pitr.recoverable).toBe(true);
    expect(pitr.checksumsValid).toBe(true);
    expect(pitr.matchedManifestId).toBe(manifest.id);

    const pitrMiss = await invokeRoute(route, {
      method: "POST",
      path: `${F17_API_BASE}/pitr/verify`,
      apiKey: tenantAKey,
      body: {
        partitionId,
        targetLsn: "1/00000010",
      },
    });
    expect(pitrMiss.statusCode).toBe(200);
    expect((pitrMiss.body?.pitr as Record<string, unknown> | undefined)?.recoverable).toBe(false);
  });

  it("enforces lifecycle state machine transitions and optimistic locking 409 conflicts", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-lifecycle-001",
        tableName: "session_chunks",
        timeRangeKey: "2026-04",
      },
    });
    const partitionId = String((created.body?.partition as Record<string, unknown> | undefined)?.id);

    const invalidDirectExpire = await invokeRoute(route, {
      method: "PATCH",
      path: `${F17_API_BASE}/${partitionId}`,
      apiKey: tenantAKey,
      body: {
        expectedVersion: 1,
        lifecycleStatus: "expired",
      },
    });
    expect(invalidDirectExpire.statusCode).toBe(409);
    expect(invalidDirectExpire.body?.code).toBe("INVALID_LIFECYCLE_TRANSITION");

    const archiveRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F17_API_BASE}/${partitionId}`,
      apiKey: tenantAKey,
      body: {
        expectedVersion: 1,
        lifecycleStatus: "archived",
        note: "Moved to glacier tier",
      },
    });
    expect(archiveRes.statusCode).toBe(200);
    expect((archiveRes.body?.partition as Record<string, unknown> | undefined)?.lifecycleStatus).toBe("archived");
    expect((archiveRes.body?.partition as Record<string, unknown> | undefined)?.version).toBe(2);

    const staleVersion = await invokeRoute(route, {
      method: "PATCH",
      path: `${F17_API_BASE}/${partitionId}`,
      apiKey: tenantAKey,
      body: {
        expectedVersion: 1,
        lifecycleStatus: "expired",
      },
    });
    expect(staleVersion.statusCode).toBe(409);
    expect(staleVersion.body?.code).toBe("OPTIMISTIC_LOCK_CONFLICT");

    const expireRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F17_API_BASE}/${partitionId}`,
      apiKey: tenantAKey,
      body: {
        expectedVersion: 2,
        lifecycleStatus: "expired",
      },
    });
    expect(expireRes.statusCode).toBe(200);
    expect((expireRes.body?.partition as Record<string, unknown> | undefined)?.lifecycleStatus).toBe("expired");
    expect((expireRes.body?.partition as Record<string, unknown> | undefined)?.version).toBe(3);

    const invalidReactivate = await invokeRoute(route, {
      method: "PATCH",
      path: `${F17_API_BASE}/${partitionId}`,
      apiKey: tenantAKey,
      body: {
        expectedVersion: 3,
        lifecycleStatus: "active",
      },
    });
    expect(invalidReactivate.statusCode).toBe(409);
    expect(invalidReactivate.body?.code).toBe("INVALID_LIFECYCLE_TRANSITION");
  });

  it("supports idempotency replay (200) and rejects payload mismatch conflict (409)", async () => {
    const payload = {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "idem-replay-check-001",
      tableName: "vector_embeddings",
      timeRangeKey: "2026-05",
      shardCount: 32,
    };

    const first = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(first.statusCode).toBe(201);
    expect(first.body?.replayed).toBe(false);

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body?.replayed).toBe(true);
    expect((replay.body?.partition as Record<string, unknown> | undefined)?.id).toBe(
      (first.body?.partition as Record<string, unknown> | undefined)?.id,
    );

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        ...payload,
        retentionDays: 365,
      },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.body?.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("prevents cross-tenant IDOR access with 404 across GET, PATCH, DELETE, backups, PITR, and SSE", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-idor-tenant-a",
        tableName: "private_records",
        timeRangeKey: "2026-07",
      },
    });
    const partitionId = String((created.body?.partition as Record<string, unknown> | undefined)?.id);

    const crossGet = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}/${partitionId}`,
      apiKey: tenantBKey,
    });
    expect(crossGet.statusCode).toBe(404);

    const crossPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F17_API_BASE}/${partitionId}`,
      apiKey: tenantBKey,
      body: { expectedVersion: 1, lifecycleStatus: "archived" },
    });
    expect(crossPatch.statusCode).toBe(404);

    const crossBackups = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}/backups/${partitionId}`,
      apiKey: tenantBKey,
    });
    expect(crossBackups.statusCode).toBe(404);

    const crossPitr = await invokeRoute(route, {
      method: "POST",
      path: `${F17_API_BASE}/pitr/verify`,
      apiKey: tenantBKey,
      body: { partitionId, targetLsn: "0/16B5000" },
    });
    expect(crossPitr.statusCode).toBe(404);

    const crossSse = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}/${partitionId}/stream`,
      apiKey: tenantBKey,
    });
    expect(crossSse.statusCode).toBe(404);

    const crossDelete = await invokeRoute(route, {
      method: "DELETE",
      path: `${F17_API_BASE}/${partitionId}`,
      apiKey: tenantBKey,
    });
    expect(crossDelete.statusCode).toBe(404);
  });

  it("rejects spoofed identity headers with 403 and unauthenticated requests with 401", async () => {
    const spoofed = await invokeRoute(route, {
      method: "GET",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      headers: {
        "x-tenant-id": "tenant_beta_7c1e",
      },
    });
    expect(spoofed.statusCode).toBe(403);
    expect(spoofed.body?.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");

    const unauth = await invokeRoute(route, {
      method: "GET",
      path: F17_API_BASE,
    });
    expect(unauth.statusCode).toBe(401);
  });

  it("enforces per-tenant token bucket rate limit with 429 and Retry-After header", async () => {
    const tightLimiter = new TenantTokenBucketLimiter(2, 0.001);
    const limitedRoute = createStoragePartitionRoute({ db, rateLimiter: tightLimiter });

    for (let i = 1; i <= 2; i += 1) {
      const ok = await invokeRoute(limitedRoute, {
        method: "POST",
        path: F17_API_BASE,
        apiKey: tenantAKey,
        body: {
          schemaVersion: "internal.core.v1",
          idempotencyKey: `idem-rate-limit-${i}`,
          tableName: "rate_events",
          timeRangeKey: `2026-0${i}`,
        },
      });
      expect(ok.statusCode).toBe(201);
    }

    const blocked = await invokeRoute(limitedRoute, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-rate-limit-3",
        tableName: "rate_events",
        timeRangeKey: "2026-03",
      },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.body?.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("trips [SES-2] circuit breaker after 5 failures and returns OWN17 fallback envelope", async () => {
    const breaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    const resilientRoute = createStoragePartitionRoute({ db, circuitBreaker: breaker });

    for (let i = 1; i <= 5; i += 1) {
      const res = await invokeRoute(resilientRoute, {
        method: "POST",
        path: F17_API_BASE,
        apiKey: tenantAKey,
        body: {
          schemaVersion: "internal.core.v1",
          idempotencyKey: `idem-degraded-${i}`,
          tableName: "degraded_events",
          timeRangeKey: `2026-0${i}`,
          simulateStorageDegraded: true,
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.body?.degraded_fallback_used).toBe(true);
      const env = res.body?.errorEnvelope as Record<string, unknown>;
      expect(env.code).toBe("OWN17_PROVIDER_UNAVAILABLE");
      expect(env.degraded_fallback_used).toBe(true);
    }

    expect(breaker.getState()).toBe("open");

    const openCall = await invokeRoute(resilientRoute, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-after-open-6",
        tableName: "degraded_events",
        timeRangeKey: "2026-06",
      },
    });
    expect(openCall.statusCode).toBe(201);
    expect(openCall.body?.degraded_fallback_used).toBe(true);
    expect((openCall.body?.errorEnvelope as Record<string, unknown> | undefined)?.code).toBe("OWN17_PROVIDER_UNAVAILABLE");
  });

  it("verifies intact SHA-256 audit chain and detects direct SQLite row tampering", async () => {
    const created1 = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-audit-001",
        tableName: "audit_chain_tbl",
        timeRangeKey: "2026-01",
      },
    });
    const partId = String((created1.body?.partition as Record<string, unknown> | undefined)?.id);

    await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-audit-002",
        tableName: "audit_chain_tbl",
        timeRangeKey: "2026-02",
      },
    });

    const intact = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(intact.statusCode).toBe(200);
    expect(intact.body?.valid).toBe(true);
    expect(intact.body?.checkedRecords).toBe(2);

    db.prepare(
      `UPDATE advance_grok_storage_partition_catalog_f17 SET status = 'tampered_status' WHERE id = ?`,
    ).run(partId);

    const tampered = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(tampered.statusCode).toBe(200);
    expect(tampered.body?.valid).toBe(false);
    expect(tampered.body?.brokenAtId).toBe(partId);
  });

  it("streams SSE progress frames for a tenant partition", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-sse-001",
        tableName: "stream_events",
        timeRangeKey: "2026-08",
      },
    });
    const partitionId = String((created.body?.partition as Record<string, unknown> | undefined)?.id);

    const sseRes = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}/${partitionId}/stream`,
      apiKey: tenantAKey,
    });
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.headers["content-type"]).toContain("text/event-stream");
    expect(sseRes.rawBody).toContain("event: partition.verified");
    expect(sseRes.rawBody).toContain("event: backup.manifests.checked");
    expect(sseRes.rawBody).toContain("event: pitr.ready");
  });

  it("cascades delete to backup manifests while keeping usage ledger immutable", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F17_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-cascade-001",
        tableName: "cascade_events",
        timeRangeKey: "2026-09",
      },
    });
    const partitionId = String((created.body?.partition as Record<string, unknown> | undefined)?.id);

    const bkp = await invokeRoute(route, {
      method: "POST",
      path: `${F17_API_BASE}/backups`,
      apiKey: tenantAKey,
      body: {
        partitionId,
        walStartLsn: "0/2000000",
        walEndLsn: "0/2005000",
        rowCount: 1_200,
      },
    });
    expect(bkp.statusCode).toBe(201);

    const usageBefore = getTenantUsageTotal(db, "tenant_alpha_9f3a", F17_FEATURE_ID);
    expect(usageBefore).toBeGreaterThanOrEqual(2);

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F17_API_BASE}/${partitionId}`,
      apiKey: tenantAKey,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.body?.deleted).toBe(true);

    const remainingManifests = db
      .prepare(`SELECT COUNT(*) AS cnt FROM advance_grok_f17_backup_manifests WHERE partition_id = ?`)
      .get(partitionId) as unknown as { cnt: number };
    expect(Number(remainingManifests.cnt)).toBe(0);

    const usageAfter = getTenantUsageTotal(db, "tenant_alpha_9f3a", F17_FEATURE_ID);
    expect(usageAfter).toBeGreaterThan(usageBefore);
  });

  it("meets < 90ms P95 indexed read SLA across seeded tenant partitions", async () => {
    const seededIds: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const day = String(i).padStart(2, "0");
      const res = await invokeRoute(route, {
        method: "POST",
        path: F17_API_BASE,
        apiKey: tenantAKey,
        body: {
          schemaVersion: "internal.core.v1",
          idempotencyKey: `idem-sla-seed-${day}`,
          tableName: "sla_metrics",
          timeRangeKey: `2026-10-${day}`,
        },
      });
      expect(res.statusCode).toBe(201);
      seededIds.push(String((res.body?.partition as Record<string, unknown> | undefined)?.id));
    }

    const latencies: number[] = [];
    for (const id of seededIds) {
      const t0 = performance.now();
      const res = await invokeRoute(route, {
        method: "GET",
        path: `${F17_API_BASE}/${id}`,
        apiKey: tenantAKey,
      });
      latencies.push(performance.now() - t0);
      expect(res.statusCode).toBe(200);
    }

    latencies.sort((a, b) => a - b);
    const p95Index = Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95));
    const p95Ms = latencies[p95Index] ?? 0;
    expect(p95Ms).toBeLessThan(90);
  });

  it("supports /api/v2/r15-f17 alias parity and returns PASS for unmatched routes", async () => {
    const healthAlias = await invokeRoute(route, {
      method: "GET",
      path: `${F17_ALIAS_BASE}/health`,
      apiKey: tenantAKey,
    });
    expect(healthAlias.statusCode).toBe(200);
    expect(healthAlias.body?.featureId).toBe(F17_FEATURE_ID);

    const healthzCanonical = await invokeRoute(route, {
      method: "GET",
      path: `${F17_API_BASE}/healthz`,
      apiKey: tenantAKey,
    });
    expect(healthzCanonical.statusCode).toBe(200);
    expect((healthzCanonical.body?.otel as Record<string, unknown> | undefined)?.capacity).toBe(1_000);

    const createdAlias = await invokeRoute(route, {
      method: "POST",
      path: F17_ALIAS_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-alias-001",
        tableName: "alias_events",
        timeRangeKey: "2026-11",
      },
    });
    expect(createdAlias.statusCode).toBe(201);
    const partId = String((createdAlias.body?.partition as Record<string, unknown> | undefined)?.id);

    const getAlias = await invokeRoute(route, {
      method: "GET",
      path: `${F17_ALIAS_BASE}/${partId}`,
      apiKey: tenantAKey,
    });
    expect(getAlias.statusCode).toBe(200);

    const unmatched = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/r15-f16/health",
      apiKey: tenantAKey,
    });
    expect(unmatched.passed).toBe(true);
  });
});
