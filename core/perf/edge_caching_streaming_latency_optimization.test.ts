import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getTenantUsageTotal, openBatch5Db } from "../../server/prod/batch5-runtime.ts";
import { createEdgePerfOptimizationRoute } from "../../server/routes/edge-caching-streaming-latency-optimization.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F21_ALIAS_BASE, F21_API_BASE, F21_FEATURE_ID } from "./edge_caching_streaming_latency_optimization_schema.ts";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string;
}

async function invokeRoute(
  handler: ReturnType<typeof createEdgePerfOptimizationRoute>,
  opts: { method: string; pathname: string; headers?: Record<string, string>; body?: unknown },
): Promise<{ passed: boolean; response: MockResponse }> {
  const response: MockResponse = { statusCode: 0, headers: {}, body: null, rawBody: "" };
  const req = { headers: opts.headers ?? {} } as unknown as IncomingMessage;
  const res = {
    statusCode: 200,
    setHeader(k: string, v: string) {
      response.headers[k.toLowerCase()] = v;
    },
    writeHead(code: number, headers?: Record<string, string>) {
      response.statusCode = code;
      if (headers) {
        Object.assign(response.headers, headers);
      }
    },
    write(chunk: string) {
      response.rawBody += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) {
        response.rawBody += chunk;
      }
      if (response.statusCode === 0) {
        response.statusCode = (res as { statusCode: number }).statusCode || 200;
      }
    },
  } as unknown as ServerResponse;

  const ctx = {
    req,
    res,
    url: new URL(`http://127.0.0.1${opts.pathname}`),
    method: opts.method,
    readBody: async () => JSON.stringify(opts.body ?? {}),
    json: (_r: ServerResponse, status: number, payload: unknown) => {
      response.statusCode = status;
      response.body = payload;
    },
  } as unknown as RouteContext;

  const out = await handler(ctx);
  return { passed: out === PASS, response };
}

describe("R15-F21 Edge Caching, Streaming & Latency Optimization", () => {
  let db: DatabaseSync;
  let route: ReturnType<typeof createEdgePerfOptimizationRoute>;
  let keyA: string;
  let keyB: string;

  beforeEach(() => {
    db = openBatch5Db(":memory:");
    route = createEdgePerfOptimizationRoute({ db, rateLimitCapacity: 25 });
    keyA = provisionApiKey(db, {
      tenantId: "tenant_perf_a",
      actorId: "actor_a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    keyB = provisionApiKey(db, {
      tenantId: "tenant_perf_b",
      actorId: "actor_b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("achieves >=40% P95 latency reduction SLA via adaptive LRU and persists in SQLite", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      pathname: F21_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f21-bench-001",
        cacheNamespace: "edge.products",
        maxEntries: 128,
        ttlMs: 30_000,
        sampleRequests: 40,
        baselineLatencyMs: 120,
      },
    });
    expect(res.passed).toBe(false);
    expect(res.response.statusCode).toBe(201);
    const dto = res.response.body as {
      id: string;
      reductionPct: number;
      meets40PctReductionSla: boolean;
      cacheHitRatio: number;
    };
    expect(dto.meets40PctReductionSla).toBe(true);
    expect(dto.reductionPct).toBeGreaterThanOrEqual(40);
    expect(dto.cacheHitRatio).toBeGreaterThan(0.5);
  });

  it("coalesces concurrent callers via singleflight into 1 origin execution and serves warm LRU hits", async () => {
    const cold = await invokeRoute(route, {
      method: "POST",
      pathname: `${F21_API_BASE}/coalesce`,
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        cacheNamespace: "edge.catalog",
        cacheKey: "item-42",
        concurrentCallers: 12,
        ttlMs: 30_000,
      },
    });
    expect(cold.response.statusCode).toBe(200);
    const coldData = cold.response.body as {
      originExecutions: number;
      coalescedCallers: number;
      cacheHit: boolean;
    };
    expect(coldData.originExecutions).toBe(1);
    expect(coldData.coalescedCallers).toBe(11);
    expect(coldData.cacheHit).toBe(false);

    const warm = await invokeRoute(route, {
      method: "POST",
      pathname: `${F21_API_BASE}/coalesce`,
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        cacheNamespace: "edge.catalog",
        cacheKey: "item-42",
        concurrentCallers: 5,
      },
    });
    expect((warm.response.body as { cacheHit: boolean; originExecutions: number }).cacheHit).toBe(true);
    expect((warm.response.body as { originExecutions: number }).originExecutions).toBe(0);
  });

  it("enforces idempotency replay (200), payload conflict (409), optimistic locking (409), IDOR (404), and spoofed header (403)", async () => {
    const spoofed = await invokeRoute(route, {
      method: "GET",
      pathname: F21_API_BASE,
      headers: { authorization: `Bearer ${keyA}`, "x-tenant-id": "tenant_perf_b" },
    });
    expect(spoofed.response.statusCode).toBe(403);

    const payload = {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "f21-idem-002",
      cacheNamespace: "edge.sessions",
      baselineLatencyMs: 100,
    };
    const first = await invokeRoute(route, {
      method: "POST",
      pathname: F21_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: payload,
    });
    expect(first.response.statusCode).toBe(201);
    const id = (first.response.body as { id: string }).id;

    const replay = await invokeRoute(route, {
      method: "POST",
      pathname: F21_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: payload,
    });
    expect(replay.response.statusCode).toBe(200);

    const conflict = await invokeRoute(route, {
      method: "POST",
      pathname: F21_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: { ...payload, baselineLatencyMs: 200 },
    });
    expect(conflict.response.statusCode).toBe(409);

    const idor = await invokeRoute(route, {
      method: "GET",
      pathname: `${F21_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyB}` },
    });
    expect(idor.response.statusCode).toBe(404);

    const okPatch = await invokeRoute(route, {
      method: "PATCH",
      pathname: `${F21_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyA}` },
      body: { expectedVersion: 1, status: "tuned" },
    });
    expect(okPatch.response.statusCode).toBe(200);

    const stalePatch = await invokeRoute(route, {
      method: "PATCH",
      pathname: `${F21_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyA}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stalePatch.response.statusCode).toBe(409);
  });

  it("supports SES-2 fallback, SSE stream, audit tamper detection, immutable usage after DELETE, rate limit 429, and alias", async () => {
    const degraded = await invokeRoute(route, {
      method: "POST",
      pathname: F21_ALIAS_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f21-degraded-001",
        cacheNamespace: "edge.fallback",
        simulateEdgeDegraded: true,
      },
    });
    expect(degraded.response.statusCode).toBe(201);
    const dto = degraded.response.body as {
      id: string;
      degradedFallbackUsed: boolean;
      fallbackEnvelope: { code: string } | null;
    };
    expect(dto.degradedFallbackUsed).toBe(true);
    expect(dto.fallbackEnvelope?.code).toBe("OWN21_PROVIDER_UNAVAILABLE");

    const sse = await invokeRoute(route, {
      method: "GET",
      pathname: `${F21_ALIAS_BASE}/${dto.id}/stream`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(sse.response.statusCode).toBe(200);
    expect(sse.response.rawBody).toContain("cache_warmed");

    const auditOk = await invokeRoute(route, {
      method: "GET",
      pathname: `${F21_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect((auditOk.response.body as { valid: boolean }).valid).toBe(true);

    db.prepare(`UPDATE advance_grok_perf_benchmark_runs_f21 SET status = 'archived' WHERE id = ?`).run(dto.id);
    const auditTampered = await invokeRoute(route, {
      method: "GET",
      pathname: `${F21_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect((auditTampered.response.body as { valid: boolean }).valid).toBe(false);

    const del = await invokeRoute(route, {
      method: "DELETE",
      pathname: `${F21_API_BASE}/${dto.id}`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(del.response.statusCode).toBe(200);
    expect(getTenantUsageTotal(db, "tenant_perf_a", F21_FEATURE_ID)).toBeGreaterThanOrEqual(1);

    const tight = createEdgePerfOptimizationRoute({ db, rateLimitCapacity: 1 });
    await invokeRoute(tight, {
      method: "POST",
      pathname: F21_API_BASE,
      headers: { authorization: `Bearer ${keyB}` },
      body: { schemaVersion: "internal.core.v1", idempotencyKey: "f21-rl-1", cacheNamespace: "edge.rl" },
    });
    const rl2 = await invokeRoute(tight, {
      method: "POST",
      pathname: F21_API_BASE,
      headers: { authorization: `Bearer ${keyB}` },
      body: { schemaVersion: "internal.core.v1", idempotencyKey: "f21-rl-2", cacheNamespace: "edge.rl" },
    });
    expect(rl2.response.statusCode).toBe(429);
  });
});
