import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch8Db,
} from "../../../../server/prod/batch8-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../../../server/routes/pass.ts";
import { createStandaloneWebAppRoute } from "../../../../server/routes/standalone-web-application.ts";
import { provisionApiKey } from "../../../../server/security/tenant-auth-guard.ts";
import {
  F38_ALIAS_BASE,
  F38_API_BASE,
  F38_CONTRACT,
  F38_FEATURE_ID,
  SHELL_ROUTES,
} from "./standalone_web_application_schema.ts";
import {
  evaluateCoreWebVitals,
  StandaloneWebAppService,
} from "./standalone_web_application_service.ts";

const SIGNING_SECRET = "kestrel-f38-webshell-hmac-key-0123456789abcdef";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  bodyText: string;
  jsonBody: Record<string, unknown> | null;
  res: ServerResponse;
}

function createMockResponse(): MockResponse {
  const headers: Record<string, string> = {};
  const chunks: string[] = [];
  const state: MockResponse = {
    statusCode: 200,
    headers,
    bodyText: "",
    jsonBody: null,
    res: null as unknown as ServerResponse,
  };

  const mockRes = {
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(code: number) {
      state.statusCode = code;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    writeHead(code: number, hdrs?: Record<string, string | number | readonly string[]>) {
      state.statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
        }
      }
      return mockRes;
    },
    write(chunk: string | Buffer) {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      }
      state.bodyText = chunks.join("");
    },
  };

  state.res = mockRes as unknown as ServerResponse;
  return state;
}

function createRouteContext(params: {
  method: string;
  path: string;
  apiKey?: string;
  body?: unknown;
  extraHeaders?: Record<string, string>;
  auth?: Record<string, unknown> | null;
}): { ctx: RouteContext; mock: MockResponse } {
  const mock = createMockResponse();
  const headers: Record<string, string> = {
    ...params.extraHeaders,
  };
  if (params.apiKey) {
    headers.authorization = `Bearer ${params.apiKey}`;
  }
  const url = new URL(`http://localhost:3000${params.path}`);
  const req = {
    method: params.method,
    url: `${url.pathname}${url.search}`,
    headers,
  } as unknown as IncomingMessage;

  const ctx: RouteContext = {
    method: params.method,
    path: url.pathname,
    url,
    req,
    res: mock.res,
    auth: (params.auth ?? null) as unknown as RouteContext["auth"],
    readBody: async () => params.body,
    json: (_res: ServerResponse, status: number, payload: unknown) => {
      mock.statusCode = status;
      mock.jsonBody = payload as Record<string, unknown>;
      mock.bodyText = JSON.stringify(payload);
    },
  } as RouteContext;

  return { ctx, mock };
}

describe("R15-F38 Standalone Web Application (L1 SaaS Shell)", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;
  const env = { ADVANCE_GROK_SIGNING_SECRET: SIGNING_SECRET };

  beforeEach(() => {
    db = openBatch8Db(":memory:");
    route = createStandaloneWebAppRoute({ db, env, rateLimitCapacity: 10 });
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
  });

  it("returns full CRUD lifecycle (POST 201, GET list 200, GET by id 200, PATCH 200, DELETE 200)", async () => {
    const createCall = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-crud-1",
        userId: "user-001",
        billingTier: "team",
        activeRoute: "/missions",
        onboardingStep: "configure_guardrails",
      },
    });
    await route(createCall.ctx);
    expect(createCall.mock.statusCode).toBe(201);
    const createdRecord = createCall.mock.jsonBody?.record as Record<string, unknown>;
    const id = String(createdRecord.id);
    expect(createdRecord.version).toBe(1);
    expect(createdRecord.status).toBe("active");

    const listCall = createRouteContext({
      method: "GET",
      path: `${F38_API_BASE}?userId=user-001`,
      apiKey: tenantAKey,
    });
    await route(listCall.ctx);
    expect(listCall.mock.statusCode).toBe(200);
    expect((listCall.mock.jsonBody?.items as unknown[] | undefined)?.length).toBe(1);

    const getCall = createRouteContext({
      method: "GET",
      path: `${F38_API_BASE}/${id}`,
      apiKey: tenantAKey,
    });
    await route(getCall.ctx);
    expect(getCall.mock.statusCode).toBe(200);
    expect((getCall.mock.jsonBody?.record as Record<string, unknown> | undefined)?.id).toBe(id);

    const patchCall = createRouteContext({
      method: "PATCH",
      path: `${F38_API_BASE}/${id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, status: "suspended" },
    });
    await route(patchCall.ctx);
    expect(patchCall.mock.statusCode).toBe(200);
    const patchedRecord = patchCall.mock.jsonBody?.record as Record<string, unknown>;
    expect(patchedRecord.status).toBe("suspended");
    expect(patchedRecord.version).toBe(2);

    const deleteCall = createRouteContext({
      method: "DELETE",
      path: `${F38_API_BASE}/${id}`,
      apiKey: tenantAKey,
    });
    await route(deleteCall.ctx);
    expect(deleteCall.mock.statusCode).toBe(200);
    expect(deleteCall.mock.jsonBody?.deleted).toBe(true);
  });

  it("bootstraps L1 route manifest, W3C DTCG tokens, billing entitlements, and verifiable HMAC session token", async () => {
    const createCall = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-manifest-1",
        userId: "user-manifest",
        billingTier: "enterprise",
        activeRoute: "/guardrails",
      },
    });
    await route(createCall.ctx);
    expect(createCall.mock.statusCode).toBe(201);
    const result = createCall.mock.jsonBody?.result as Record<string, unknown>;
    const routes = (result.routeManifest as Array<{ path: string }>).map((r) => r.path);
    expect(routes).toEqual([...SHELL_ROUTES]);

    const tokens = result.designTokens as { version: string; tokens: Record<string, unknown> };
    expect(tokens.version).toBe("w3c.dtcg.2025.10");
    expect(tokens.tokens.colorFocusRing).toBeDefined();

    const entitlements = result.entitlements as { ssoEnabled: boolean; customGuardrails: boolean };
    expect(entitlements.ssoEnabled).toBe(true);
    expect(entitlements.customGuardrails).toBe(true);

    const svc = new StandaloneWebAppService({ db, env });
    expect(
      svc.verifySessionToken(
        "tenant-alpha",
        String(result.sessionId),
        "user-manifest",
        "enterprise",
        String(result.sessionHmac),
      ),
    ).toBe(true);
  });

  it("evaluates Core Web Vitals SLA pass and fail thresholds accurately", () => {
    const passed = evaluateCoreWebVitals(620, 0.02, 45);
    expect(passed.allPassed).toBe(true);
    expect(passed.wcagLevel).toBe("WCAG-2.2-AA");

    const failed = evaluateCoreWebVitals(1500, 0.08, 140);
    expect(failed.lcpPassed).toBe(false);
    expect(failed.clsPassed).toBe(false);
    expect(failed.inpPassed).toBe(false);
    expect(failed.allPassed).toBe(false);
  });

  it("performs Cmd/Ctrl+K fuzzy command palette search", async () => {
    const call = createRouteContext({
      method: "POST",
      path: `${F38_API_BASE}/commands/palette`,
      apiKey: tenantAKey,
      body: { query: "grd" },
    });
    await route(call.ctx);
    expect(call.mock.statusCode).toBe(200);
    const items = call.mock.jsonBody?.items as Array<{ route: string; score: number }>;
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]?.route).toBe("/guardrails");
  });

  it("replays identical idempotency key with 200 and replayed=true", async () => {
    const payload = {
      idempotencyKey: "idem-replay-1",
      userId: "user-replay",
      billingTier: "pro",
      activeRoute: "/runs",
    };
    const first = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    await route(first.ctx);
    expect(first.mock.statusCode).toBe(201);

    const second = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    await route(second.ctx);
    expect(second.mock.statusCode).toBe(200);
    expect(second.mock.jsonBody?.replayed).toBe(true);
    expect((second.mock.jsonBody?.record as Record<string, unknown> | undefined)?.id).toBe(
      (first.mock.jsonBody?.record as Record<string, unknown> | undefined)?.id,
    );
  });

  it("rejects reused idempotency key with modified payload with 409", async () => {
    const first = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-conflict-1", userId: "u1", billingTier: "free" },
    });
    await route(first.ctx);
    expect(first.mock.statusCode).toBe(201);

    const second = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-conflict-1", userId: "u1", billingTier: "enterprise" },
    });
    await route(second.ctx);
    expect(second.mock.statusCode).toBe(409);
    expect(second.mock.jsonBody?.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces optimistic locking version conflict (409) on PATCH", async () => {
    const created = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-lock-1", userId: "u-lock" },
    });
    await route(created.ctx);
    const id = String((created.mock.jsonBody?.record as Record<string, unknown> | undefined)?.id);

    const stale = createRouteContext({
      method: "PATCH",
      path: `${F38_API_BASE}/${id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 99, status: "closed" },
    });
    await route(stale.ctx);
    expect(stale.mock.statusCode).toBe(409);
    expect(stale.mock.jsonBody?.code).toBe("VERSION_CONFLICT");
    expect(stale.mock.jsonBody?.currentVersion).toBe(1);
  });

  it("blocks cross-tenant IDOR access with 404 on GET, PATCH, and DELETE", async () => {
    const created = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-idor-1", userId: "u-alpha" },
    });
    await route(created.ctx);
    const id = String((created.mock.jsonBody?.record as Record<string, unknown> | undefined)?.id);

    const getOther = createRouteContext({
      method: "GET",
      path: `${F38_API_BASE}/${id}`,
      apiKey: tenantBKey,
    });
    await route(getOther.ctx);
    expect(getOther.mock.statusCode).toBe(404);

    const patchOther = createRouteContext({
      method: "PATCH",
      path: `${F38_API_BASE}/${id}`,
      apiKey: tenantBKey,
      body: { expectedVersion: 1, status: "closed" },
    });
    await route(patchOther.ctx);
    expect(patchOther.mock.statusCode).toBe(404);

    const deleteOther = createRouteContext({
      method: "DELETE",
      path: `${F38_API_BASE}/${id}`,
      apiKey: tenantBKey,
    });
    await route(deleteOther.ctx);
    expect(deleteOther.mock.statusCode).toBe(404);
  });

  it("rejects spoofed x-tenant-id header mismatch with 403", async () => {
    const call = createRouteContext({
      method: "GET",
      path: `${F38_API_BASE}/health`,
      apiKey: tenantAKey,
      extraHeaders: { "x-tenant-id": "tenant-evil-spoof" },
    });
    await route(call.ctx);
    expect(call.mock.statusCode).toBe(403);
  });

  it("enforces tenant rate limit with 429 and Retry-After header", async () => {
    const tightRoute = createStandaloneWebAppRoute({ db, env, rateLimitCapacity: 1 });
    const first = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-rl-1", userId: "u-rl" },
    });
    await tightRoute(first.ctx);
    expect(first.mock.statusCode).toBe(201);

    const second = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-rl-2", userId: "u-rl" },
    });
    await tightRoute(second.ctx);
    expect(second.mock.statusCode).toBe(429);
    expect(second.mock.headers["retry-after"]).toBeDefined();
  });

  it("returns 503 SES-2 degraded fallback envelope when simulateShellDegraded is true", async () => {
    const call = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-degraded-1",
        userId: "u-deg",
        simulateShellDegraded: true,
      },
    });
    await route(call.ctx);
    expect(call.mock.statusCode).toBe(503);
    const ses2Error = call.mock.jsonBody?.ses2Error as Record<string, unknown>;
    expect(ses2Error).toBeTruthy();
    expect(ses2Error.degraded_fallback_used).toBe(true);
    expect((call.mock.jsonBody?.record as Record<string, unknown> | undefined)?.degradedFallbackUsed).toBe(true);
  });

  it("streams SSE frames on GET /:id/stream", async () => {
    const created = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-sse-1", userId: "u-sse" },
    });
    await route(created.ctx);
    const id = String((created.mock.jsonBody?.record as Record<string, unknown> | undefined)?.id);

    const streamCall = createRouteContext({
      method: "GET",
      path: `${F38_API_BASE}/${id}/stream`,
      apiKey: tenantAKey,
    });
    await route(streamCall.ctx);
    expect(streamCall.mock.statusCode).toBe(200);
    expect(streamCall.mock.headers["content-type"]).toContain("text/event-stream");
    expect(streamCall.mock.bodyText).toContain("event: shell.bootstrap.started");
    expect(streamCall.mock.bodyText).toContain("event: shell.vitals.evaluated");
    expect(streamCall.mock.bodyText).toContain("event: shell.bootstrap.completed");
  });

  it("verifies SHA-256 audit chain integrity and detects tampering", async () => {
    const c1 = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-audit-1", userId: "u-a1" },
    });
    await route(c1.ctx);
    const c2 = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-audit-2", userId: "u-a2" },
    });
    await route(c2.ctx);

    const verifyOk = createRouteContext({
      method: "GET",
      path: `${F38_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    await route(verifyOk.ctx);
    expect(verifyOk.mock.statusCode).toBe(200);
    expect(verifyOk.mock.jsonBody?.valid).toBe(true);
    expect(verifyOk.mock.jsonBody?.recordCount).toBe(2);

    db.prepare(
      `UPDATE advance_grok_web_workspace_sessions_f38 SET audit_checksum = ? WHERE idempotency_key = ?`,
    ).run("f".repeat(64), "idem-audit-1");

    const verifyTampered = createRouteContext({
      method: "GET",
      path: `${F38_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    await route(verifyTampered.ctx);
    expect(verifyTampered.mock.jsonBody?.valid).toBe(false);
    expect(verifyTampered.mock.jsonBody?.brokenAtId).toBeTruthy();
  });

  it("preserves immutable usage ledger totals after session DELETE", async () => {
    const created = createRouteContext({
      method: "POST",
      path: F38_API_BASE,
      apiKey: tenantAKey,
      body: { idempotencyKey: "idem-usage-1", userId: "u-usage" },
    });
    await route(created.ctx);
    const id = String((created.mock.jsonBody?.record as Record<string, unknown> | undefined)?.id);
    const usageBefore = getTenantUsageTotal(db, "tenant-alpha", F38_FEATURE_ID);
    expect(usageBefore).toBeGreaterThanOrEqual(1);

    const del = createRouteContext({
      method: "DELETE",
      path: `${F38_API_BASE}/${id}`,
      apiKey: tenantAKey,
    });
    await route(del.ctx);
    expect(del.mock.statusCode).toBe(200);

    const usageAfter = getTenantUsageTotal(db, "tenant-alpha", F38_FEATURE_ID);
    expect(usageAfter).toBe(usageBefore);
  });

  it("serves /api/v2/r15-f38 alias routes and returns PASS for unmatched paths", async () => {
    const health = createRouteContext({
      method: "GET",
      path: `${F38_ALIAS_BASE}/healthz`,
      apiKey: tenantAKey,
    });
    await route(health.ctx);
    expect(health.mock.statusCode).toBe(200);
    expect(health.mock.jsonBody?.featureId).toBe(F38_FEATURE_ID);
    expect(health.mock.jsonBody?.contract).toBe(F38_CONTRACT);

    const unmatched = createRouteContext({
      method: "GET",
      path: "/api/v2/unrelated-endpoint",
      apiKey: tenantAKey,
    });
    const res = await route(unmatched.ctx);
    expect(res).toBe(PASS);
  });
});
