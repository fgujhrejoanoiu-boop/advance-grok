import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch9Db,
} from "../../server/prod/batch9-runtime.ts";
import { createActionGraphReplayRoute } from "../../server/routes/deterministic-action-graph-cached-replay.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F42_ALIAS_BASE,
  F42_API_BASE,
  F42_CONTRACT,
  F42_EVENT_TYPE,
  F42_FEATURE_ID,
} from "./deterministic_action_graph_cached_replay_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f42-actiongraph-hmac-key-0123456789abcdef",
};

interface MockResponse {
  status: number;
  body: unknown;
  raw: string;
  headers: Record<string, string>;
}

function makeCtx(
  method: string,
  path: string,
  options?: { headers?: Record<string, string>; body?: unknown },
): { ctx: RouteContext; res: MockResponse } {
  const response: MockResponse = { status: 0, body: null, raw: "", headers: {} };
  const req = {
    method,
    url: path,
    headers: options?.headers ?? {},
  } as unknown as IncomingMessage;
  const res = {
    get statusCode() {
      return response.status;
    },
    set statusCode(code: number) {
      response.status = code;
    },
    setHeader(name: string, value: string | string[] | number) {
      response.headers[name.toLowerCase()] = String(value);
      return res;
    },
    writeHead(status: number, headers?: Record<string, string>) {
      response.status = status;
      if (headers) Object.assign(response.headers, headers);
      return res;
    },
    end(chunk?: string) {
      if (chunk) response.raw += chunk;
      return res;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res,
    url: new URL(`http://localhost${path}`),
    method,
    path: path.split("?")[0],
    auth: { ok: true, mode: "none" } as unknown as RouteContext["auth"],
    json(_r: ServerResponse, status: number, data: unknown) {
      response.status = status;
      response.body = data;
    },
    readBody: async () => (options?.body !== undefined ? JSON.stringify(options.body) : ""),
  };
  return { ctx, res: response };
}

function samplePayload(idempotencyKey = "f42-key-001", overrides?: Record<string, unknown>) {
  return {
    schemaVersion: F42_CONTRACT,
    idempotencyKey,
    portalKey: "portal.acme.invoices",
    cacheHit: true,
    nodes: [
      { id: "n3_submit", action: "click", selector: "#submit-login", dependsOn: ["n2_pass"] },
      { id: "n1_nav", action: "navigate", selector: "https://portal.acme.test/login", dependsOn: [] },
      { id: "n2_pass", action: "fill", selector: "input[name='password']", value: "<SECRET_REF:vault.acme.pw>", dependsOn: ["n1_nav"] },
      { id: "n4_assert", action: "assert", selector: "[data-testid='dashboard']", dependsOn: ["n3_submit"] },
    ],
    ...overrides,
  };
}

describe("R15-F42 Deterministic Action-Graph Cached Replay", () => {
  let db: ReturnType<typeof openBatch9Db>;
  let route: ReturnType<typeof createActionGraphReplayRoute>;
  let tenantAKey: string;
  let tenantAReadOnlyKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch9Db();
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "admin-alpha",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantAReadOnlyKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "viewer-alpha",
      roles: ["viewer"],
      permissions: ["r15:read"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "admin-beta",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    route = createActionGraphReplayRoute({ db, env: TEST_ENV, rateLimitCapacity: 10 });
  });

  afterEach(() => {
    db.close();
  });

  it("returns PASS for unmatched paths", async () => {
    const { ctx } = makeCtx("GET", "/api/v2/unrelated");
    expect(await route(ctx)).toBe(PASS);
  });

  it("rejects unauthenticated requests with 401 and spoofed x-tenant-id with 403", async () => {
    const unauth = makeCtx("GET", `${F42_API_BASE}/health`);
    await route(unauth.ctx);
    expect(unauth.res.status).toBe(401);

    const spoofed = makeCtx("GET", `${F42_API_BASE}/health`, {
      headers: {
        authorization: `Bearer ${tenantAKey}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    await route(spoofed.ctx);
    expect(spoofed.res.status).toBe(403);
  });

  it("enforces RBAC read-only restriction on POST", async () => {
    const { ctx, res } = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAReadOnlyKey}` },
      body: samplePayload("f42-rbac-001"),
    });
    await route(ctx);
    expect(res.status).toBe(403);
  });

  it("serves health and healthz endpoints", async () => {
    const h1 = makeCtx("GET", `${F42_API_BASE}/health`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(h1.ctx);
    expect(h1.res.status).toBe(200);
    expect((h1.res.body as { data: { featureId: string } }).data.featureId).toBe(F42_FEATURE_ID);

    const h2 = makeCtx("GET", `${F42_ALIAS_BASE}/healthz`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(h2.ctx);
    expect(h2.res.status).toBe(200);
  });

  it("creates replay with deterministic topological order and zeroLlmReplayRatio >= 0.90", async () => {
    const create = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-create-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);

    const body = create.res.body as {
      ok: boolean;
      replayed: boolean;
      event: { type: string };
      data: {
        id: string;
        dagSha256: string;
        zeroLlmReplayRatio: number;
        replayReceiptHmac: string;
        status: string;
        result: { executionOrder: string[]; parameterizedSecretsCount: number };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.replayed).toBe(false);
    expect(body.event.type).toBe(F42_EVENT_TYPE);
    expect(body.data.status).toBe("replayed");
    expect(body.data.zeroLlmReplayRatio).toBeGreaterThanOrEqual(0.9);
    expect(body.data.result.executionOrder).toEqual(["n1_nav", "n2_pass", "n3_submit", "n4_assert"]);
    expect(body.data.result.parameterizedSecretsCount).toBe(1);
    expect(body.data.dagSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects DAG cycles with 400 DAG_CYCLE_DETECTED", async () => {
    const { ctx, res } = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-cycle-001", {
        nodes: [
          { id: "a", action: "click", selector: "#a", dependsOn: ["b"] },
          { id: "b", action: "click", selector: "#b", dependsOn: ["a"] },
        ],
      }),
    });
    await route(ctx);
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe("DAG_CYCLE_DETECTED");
  });

  it("rejects raw inline secrets on fill nodes with 400 RAW_SECRET_IN_DAG_FORBIDDEN", async () => {
    const { ctx, res } = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-secret-001", {
        nodes: [
          { id: "n1", action: "fill", selector: "input[name='password']", value: "hunter2-plaintext", dependsOn: [] },
        ],
      }),
    });
    await route(ctx);
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe("RAW_SECRET_IN_DAG_FORBIDDEN");
  });

  it("verifies HMAC replay receipt with 200 and rejects tampered receipt with 401", async () => {
    const create = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-receipt-001"),
    });
    await route(create.ctx);
    const created = (create.res.body as {
      data: { portalKey: string; dagSha256: string; replayReceiptHmac: string };
    }).data;

    const okVerify = makeCtx("POST", `${F42_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        portalKey: created.portalKey,
        dagSha256: created.dagSha256,
        replayReceiptHmac: created.replayReceiptHmac,
      },
    });
    await route(okVerify.ctx);
    expect(okVerify.res.status).toBe(200);
    expect((okVerify.res.body as { valid: boolean }).valid).toBe(true);

    const badVerify = makeCtx("POST", `${F42_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        portalKey: created.portalKey,
        dagSha256: created.dagSha256,
        replayReceiptHmac: "0".repeat(64),
      },
    });
    await route(badVerify.ctx);
    expect(badVerify.res.status).toBe(401);
  });

  it("replays identical idempotency key with 200 and conflicts mutated payload with 409", async () => {
    const first = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-idem-001"),
    });
    await route(first.ctx);
    expect(first.res.status).toBe(201);

    const replay = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-idem-001"),
    });
    await route(replay.ctx);
    expect(replay.res.status).toBe(200);
    expect((replay.res.body as { replayed: boolean }).replayed).toBe(true);

    const conflict = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-idem-001", { portalKey: "portal.acme.mutated" }),
    });
    await route(conflict.ctx);
    expect(conflict.res.status).toBe(409);
    expect((conflict.res.body as { error: string }).error).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("enforces optimistic locking on PATCH (200 then 409)", async () => {
    const create = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-patch-001"),
    });
    await route(create.ctx);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const okPatch = makeCtx("PATCH", `${F42_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "invalidated" },
    });
    await route(okPatch.ctx);
    expect(okPatch.res.status).toBe(200);
    expect((okPatch.res.body as { data: { version: number; status: string } }).data.version).toBe(2);
    expect((okPatch.res.body as { data: { status: string } }).data.status).toBe("invalidated");

    const stalePatch = makeCtx("PATCH", `${F42_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    await route(stalePatch.ctx);
    expect(stalePatch.res.status).toBe(409);
    expect((stalePatch.res.body as { error: string }).error).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("isolates tenants against IDOR read/update/delete with 404", async () => {
    const create = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-idor-001"),
    });
    await route(create.ctx);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const crossGet = makeCtx("GET", `${F42_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(crossGet.ctx);
    expect(crossGet.res.status).toBe(404);

    const crossDelete = makeCtx("DELETE", `${F42_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(crossDelete.ctx);
    expect(crossDelete.res.status).toBe(404);
  });

  it("returns 429 when tenant token bucket rate limit is exceeded", async () => {
    const limitedRoute = createActionGraphReplayRoute({ db, env: TEST_ENV, rateLimitCapacity: 1 });
    const first = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-rl-001"),
    });
    await limitedRoute(first.ctx);
    expect(first.res.status).toBe(201);

    const second = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-rl-002"),
    });
    await limitedRoute(second.ctx);
    expect(second.res.status).toBe(429);
    expect((second.res.body as { error: string }).error).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("returns SES-2 503 fallback envelope when replay is degraded", async () => {
    const { ctx, res } = makeCtx("POST", F42_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-degraded-001", { simulateReplayDegraded: true }),
    });
    await route(ctx);
    expect(res.status).toBe(503);
    const body = res.body as { ok: boolean; ses2: { degraded_fallback_used: boolean; code: string } };
    expect(body.ok).toBe(false);
    expect(body.ses2.degraded_fallback_used).toBe(true);
    expect(body.ses2.code).toContain("CORE_F42");
  });

  it("streams SSE, verifies audit chain, preserves immutable usage after DELETE, and supports /api/v2/r15-f42 alias", async () => {
    const create = makeCtx("POST", F42_ALIAS_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f42-alias-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const list = makeCtx("GET", F42_ALIAS_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(list.ctx);
    expect(list.res.status).toBe(200);
    expect((list.res.body as { data: unknown[] }).data.length).toBe(1);

    const stream = makeCtx("GET", `${F42_ALIAS_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(stream.ctx);
    expect(stream.res.headers["content-type"]).toContain("text/event-stream");
    expect(stream.res.raw).toContain("event: action_graph.replay_ready");

    const audit = makeCtx("GET", `${F42_ALIAS_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(audit.ctx);
    expect(audit.res.status).toBe(200);
    expect((audit.res.body as { data: { valid: boolean; count: number } }).data).toEqual({
      valid: true,
      count: 1,
      brokenAtId: null,
    });

    const usageBefore = getTenantUsageTotal(db, "tenant-alpha", F42_FEATURE_ID);
    expect(usageBefore).toBe(4);

    const del = makeCtx("DELETE", `${F42_ALIAS_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(del.ctx);
    expect(del.res.status).toBe(200);

    const usageAfter = getTenantUsageTotal(db, "tenant-alpha", F42_FEATURE_ID);
    expect(usageAfter).toBe(usageBefore);
  });
});
