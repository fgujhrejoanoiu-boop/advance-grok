import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch5Db,
  recordImmutableUsage,
} from "../../server/prod/batch5-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createEmbeddedAnalyticsRoute } from "../../server/routes/r37-embedded-analytics-executive-dashboards.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F23_ALIAS_BASE,
  F23_API_BASE,
  F23_CONTRACT,
  F23_FEATURE_ID,
} from "./r37_embedded_analytics_executive_dashboards_schema.ts";

interface MockResponse {
  statusCode: number;
  body: string;
  headers: Record<string, string>;
  jsonPayload: Record<string, unknown> | null;
}

function invokeRoute(
  handler: RouteHandler,
  params: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; res: MockResponse }> {
  const responseState: MockResponse = {
    statusCode: 200,
    body: "",
    headers: {},
    jsonPayload: null,
  };

  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v;
  }

  const req = {
    method: params.method,
    url: params.path,
    headers: normalizedHeaders,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      responseState.headers[name.toLowerCase()] = Array.isArray(value)
        ? value.join(",")
        : String(value);
    },
    getHeader(name: string) {
      return responseState.headers[name.toLowerCase()];
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        responseState.body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      responseState.statusCode = (this as { statusCode: number }).statusCode;
      (this as { headersSent: boolean }).headersSent = true;
      (this as { writableEnded: boolean }).writableEnded = true;
    },
  } as unknown as ServerResponse;

  const url = new URL(`http://127.0.0.1${params.path}`);
  const rawBody = params.body === undefined ? "" : JSON.stringify(params.body);

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: params.method,
    auth: { kind: "none" } as unknown as RouteContext["auth"],
    json(targetRes: ServerResponse, status: number, payload: unknown) {
      targetRes.statusCode = status;
      targetRes.setHeader("content-type", "application/json; charset=utf-8");
      responseState.statusCode = status;
      responseState.jsonPayload = payload as Record<string, unknown>;
      targetRes.end(JSON.stringify(payload));
    },
    async readBody() {
      return rawBody;
    },
  };

  return handler(ctx).then((out) => ({
    passed: out === PASS,
    res: {
      ...responseState,
      statusCode: res.statusCode,
    },
  }));
}

describe("R15-F23 R37 Embedded Analytics & Executive Dashboards", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch5Db(":memory:");
    route = createEmbeddedAnalyticsRoute({ db, rateLimitCapacity: 5 });

    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    recordImmutableUsage(db, {
      tenantId: "tenant-alpha",
      featureId: "R15-F23",
      operation: "seed",
      units: 42,
      latencyMs: 12.5,
    });
  });

  it("returns PASS for unmatched routes", async () => {
    const out = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated",
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(out.passed).toBe(true);
  });

  it("returns health and healthz metadata with keyId", async () => {
    const h1 = await invokeRoute(route, {
      method: "GET",
      path: `${F23_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    const h2 = await invokeRoute(route, {
      method: "GET",
      path: `${F23_API_BASE}/healthz`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(h1.res.statusCode).toBe(200);
    expect(h2.res.statusCode).toBe(200);
    expect(h1.res.jsonPayload?.featureId).toBe(F23_FEATURE_ID);
    expect(h1.res.jsonPayload?.contract).toBe(F23_CONTRACT);
    expect(String(h1.res.jsonPayload?.keyId)).toMatch(/^r37_/);
  });

  it("exposes public RS256 JWKS endpoint", async () => {
    const out = await invokeRoute(route, {
      method: "GET",
      path: `${F23_API_BASE}/jwks`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(out.res.statusCode).toBe(200);
    const keys = out.res.jsonPayload?.keys as Array<Record<string, unknown>>;
    expect(Array.isArray(keys)).toBe(true);
    expect(keys.length).toBe(1);
    expect(keys[0]?.kty).toBe("RSA");
    expect(keys[0]?.alg).toBe("RS256");
    expect(keys[0]?.use).toBe("sig");
    expect(String(keys[0]?.n ?? "").length).toBeGreaterThan(100);
  });

  it("creates, reads, lists, updates, and deletes report schedules in SQLite", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-crud-001",
        dashboardId: "exec-overview",
        scheduleCron: "0 9 * * 1",
        widgets: ["revenue_arr", "p95_latency", "active_tenants", "sla_uptime", "cost_per_run"],
        embedTtlSec: 300,
      },
    });
    expect(created.res.statusCode).toBe(201);
    const data = created.res.jsonPayload?.data as Record<string, unknown>;
    const id = String(data.id);
    expect(id).toMatch(/^rpt_/);

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F23_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(fetched.res.statusCode).toBe(200);

    const listed = await invokeRoute(route, {
      method: "GET",
      path: `${F23_API_BASE}?limit=10`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(listed.res.statusCode).toBe(200);
    const items = listed.res.jsonPayload?.items as Array<Record<string, unknown>>;
    expect(items.length).toBe(1);

    const patched = await invokeRoute(route, {
      method: "PATCH",
      path: `${F23_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "paused", scheduleCron: "0 10 * * 1" },
    });
    expect(patched.res.statusCode).toBe(200);
    const updated = patched.res.jsonPayload?.data as Record<string, unknown>;
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("paused");

    const usageBeforeDelete = getTenantUsageTotal(db, "tenant-alpha", F23_FEATURE_ID);
    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F23_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(deleted.res.statusCode).toBe(200);
    // Usage ledger stays immutable after delete
    expect(getTenantUsageTotal(db, "tenant-alpha", F23_FEATURE_ID)).toBe(usageBeforeDelete);
  });

  it("mints and verifies a real RS256 embed JWT", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-jwt-001",
        dashboardId: "board-kpi",
        widgets: ["revenue_arr", "sla_uptime"],
      },
    });
    const scheduleId = String((created.res.jsonPayload?.data as Record<string, unknown> | undefined)?.id);

    const minted = await invokeRoute(route, {
      method: "POST",
      path: `${F23_API_BASE}/embed-token`,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { scheduleId, viewerId: "ceo@alpha.example", ttlSec: 180 },
    });
    expect(minted.res.statusCode).toBe(200);
    expect(minted.res.jsonPayload?.alg).toBe("RS256");
    const token = String(minted.res.jsonPayload?.token);
    expect(token.split(".").length).toBe(3);

    const verified = await invokeRoute(route, {
      method: "POST",
      path: `${F23_API_BASE}/embed-token/verify`,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { token },
    });
    expect(verified.res.statusCode).toBe(200);
    expect(verified.res.jsonPayload?.valid).toBe(true);
    const claims = verified.res.jsonPayload?.claims as Record<string, unknown>;
    expect(claims.tenant_id).toBe("tenant-alpha");
    expect(claims.dashboard_id).toBe("board-kpi");
    expect(claims.sub).toBe("ceo@alpha.example");
  });

  it("rejects tampered RS256 JWT with 401", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-tamper-001",
        dashboardId: "finance-dash",
        widgets: ["revenue_arr"],
      },
    });
    const scheduleId = String((created.res.jsonPayload?.data as Record<string, unknown> | undefined)?.id);

    const minted = await invokeRoute(route, {
      method: "POST",
      path: `${F23_API_BASE}/embed-token`,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { scheduleId, viewerId: "cfo@alpha.example", ttlSec: 120 },
    });
    const token = String(minted.res.jsonPayload?.token);
    const parts = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        iss: "kestrel.bi.r37",
        sub: "attacker",
        tenant_id: "tenant-alpha",
        dashboard_id: "finance-dash",
        schedule_id: scheduleId,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
      "utf8",
    )
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
    const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

    const verified = await invokeRoute(route, {
      method: "POST",
      path: `${F23_API_BASE}/embed-token/verify`,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { token: tampered },
    });
    expect(verified.res.statusCode).toBe(401);
    expect(verified.res.jsonPayload?.code).toBe("INVALID_JWT_SIGNATURE");
  });

  it("rejects cross-tenant embed JWT with 401", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-xtenant-jwt-001",
        dashboardId: "alpha-secret-dash",
        widgets: ["active_tenants"],
      },
    });
    const scheduleId = String((created.res.jsonPayload?.data as Record<string, unknown> | undefined)?.id);

    const minted = await invokeRoute(route, {
      method: "POST",
      path: `${F23_API_BASE}/embed-token`,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { scheduleId, viewerId: "alice", ttlSec: 120 },
    });
    const token = String(minted.res.jsonPayload?.token);

    const crossVerify = await invokeRoute(route, {
      method: "POST",
      path: `${F23_API_BASE}/embed-token/verify`,
      headers: { authorization: `Bearer ${tenantBKey}` },
      body: { token },
    });
    expect(crossVerify.res.statusCode).toBe(401);
    expect(crossVerify.res.jsonPayload?.code).toBe("JWT_TENANT_MISMATCH");
  });

  it("meets < 250ms P95 embedded widget render SLA", async () => {
    const largeRoute = createEmbeddedAnalyticsRoute({ db, rateLimitCapacity: 100 });
    const latencies: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const out = await invokeRoute(largeRoute, {
        method: "POST",
        path: F23_API_BASE,
        headers: { authorization: `Bearer ${tenantAKey}` },
        body: {
          idempotencyKey: `f23-sla-${i}`,
          dashboardId: `sla-dash-${i}`,
          widgets: ["revenue_arr", "p95_latency", "active_tenants", "sla_uptime", "cost_per_run"],
        },
      });
      expect(out.res.statusCode).toBe(201);
      const data = out.res.jsonPayload?.data as Record<string, unknown>;
      const result = data.result as Record<string, unknown>;
      expect(result.slaMet).toBe(true);
      latencies.push(Number(result.renderLatencyMs));
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] ?? 0;
    expect(p95).toBeLessThan(250);
  });

  it("enforces optimistic locking 409 on stale version update", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-optlock-001",
        dashboardId: "ops-dash",
        widgets: ["sla_uptime"],
      },
    });
    const id = String((created.res.jsonPayload?.data as Record<string, unknown> | undefined)?.id);

    const first = await invokeRoute(route, {
      method: "PATCH",
      path: `${F23_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "paused" },
    });
    expect(first.res.statusCode).toBe(200);

    const stale = await invokeRoute(route, {
      method: "PATCH",
      path: `${F23_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stale.res.statusCode).toBe(409);
    expect(stale.res.jsonPayload?.code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("replays identical idempotency key with 200 and conflicts mismatched payload with 409", async () => {
    const body = {
      idempotencyKey: "f23-idem-001",
      dashboardId: "growth-dash",
      widgets: ["revenue_arr", "active_tenants"],
    };
    const first = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body,
    });
    expect(first.res.statusCode).toBe(201);
    expect(first.res.jsonPayload?.replayed).toBe(false);

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body,
    });
    expect(replay.res.statusCode).toBe(200);
    expect(replay.res.jsonPayload?.replayed).toBe(true);

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { ...body, dashboardId: "different-dash" },
    });
    expect(conflict.res.statusCode).toBe(409);
    expect(conflict.res.jsonPayload?.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("prevents cross-tenant IDOR read/delete with 404", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-idor-001",
        dashboardId: "private-dash",
        widgets: ["cost_per_run"],
      },
    });
    const id = String((created.res.jsonPayload?.data as Record<string, unknown> | undefined)?.id);

    const crossRead = await invokeRoute(route, {
      method: "GET",
      path: `${F23_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    expect(crossRead.res.statusCode).toBe(404);

    const crossDelete = await invokeRoute(route, {
      method: "DELETE",
      path: `${F23_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    expect(crossDelete.res.statusCode).toBe(404);
  });

  it("rejects spoofed tenant header with 403", async () => {
    const out = await invokeRoute(route, {
      method: "GET",
      path: F23_API_BASE,
      headers: {
        authorization: `Bearer ${tenantAKey}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    expect(out.res.statusCode).toBe(403);
  });

  it("enforces per-tenant token bucket rate limit with 429", async () => {
    const tightRoute = createEmbeddedAnalyticsRoute({ db, rateLimitCapacity: 1 });
    const r1 = await invokeRoute(tightRoute, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-rl-1",
        dashboardId: "rl-dash-1",
        widgets: ["sla_uptime"],
      },
    });
    expect(r1.res.statusCode).toBe(201);

    const r2 = await invokeRoute(tightRoute, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-rl-2",
        dashboardId: "rl-dash-2",
        widgets: ["sla_uptime"],
      },
    });
    expect(r2.res.statusCode).toBe(429);
    expect(r2.res.headers["retry-after"]).toBeDefined();
  });

  it("returns [SES-2] OWN15_PROVIDER_UNAVAILABLE degraded fallback when BI is degraded", async () => {
    const out = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-degraded-001",
        dashboardId: "degraded-dash",
        widgets: ["revenue_arr", "sla_uptime"],
        simulateBiDegraded: true,
      },
    });
    expect(out.res.statusCode).toBe(201);
    const data = out.res.jsonPayload?.data as Record<string, unknown>;
    expect(data.degradedFallbackUsed).toBe(true);
    const result = data.result as Record<string, unknown>;
    const ses2 = result.ses2Error as Record<string, unknown>;
    expect(ses2.code).toBe("OWN15_PROVIDER_UNAVAILABLE");
    expect(ses2.degraded_fallback_used).toBe(true);
  });

  it("detects audit chain tampering via /audit/verify", async () => {
    await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-audit-1",
        dashboardId: "audit-dash-1",
        widgets: ["revenue_arr"],
      },
    });
    const okCheck = await invokeRoute(route, {
      method: "GET",
      path: `${F23_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(okCheck.res.statusCode).toBe(200);
    expect(okCheck.res.jsonPayload?.ok).toBe(true);

    db.prepare(
      `UPDATE advance_grok_report_schedules_f23 SET audit_checksum = 'tampered' WHERE idempotency_key = 'f23-audit-1'`,
    ).run();

    const tamperedCheck = await invokeRoute(route, {
      method: "GET",
      path: `${F23_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(tamperedCheck.res.statusCode).toBe(409);
    expect(tamperedCheck.res.jsonPayload?.ok).toBe(false);
  });

  it("streams SSE frames for GET /:id/stream", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F23_API_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-sse-001",
        dashboardId: "stream-dash",
        widgets: ["p95_latency"],
      },
    });
    const id = String((created.res.jsonPayload?.data as Record<string, unknown> | undefined)?.id);

    const stream = await invokeRoute(route, {
      method: "GET",
      path: `${F23_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(stream.res.statusCode).toBe(200);
    expect(stream.res.headers["content-type"]).toContain("text/event-stream");
    expect(stream.res.body).toContain("event: snapshot.started");
    expect(stream.res.body).toContain("event: snapshot.completed");
  });

  it("supports /api/v2/r15-f23 alias base path", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F23_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        idempotencyKey: "f23-alias-001",
        dashboardId: "alias-dash",
        widgets: ["active_tenants"],
      },
    });
    expect(created.res.statusCode).toBe(201);

    const health = await invokeRoute(route, {
      method: "GET",
      path: `${F23_ALIAS_BASE}/health`,
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    expect(health.res.statusCode).toBe(200);
    expect(health.res.jsonPayload?.featureId).toBe(F23_FEATURE_ID);
  });
});
