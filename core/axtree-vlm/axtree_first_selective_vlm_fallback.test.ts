import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch9Db,
} from "../../server/prod/batch9-runtime.ts";
import { createAxTreeGroundingRoute } from "../../server/routes/axtree-first-selective-vlm-fallback.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F41_ALIAS_BASE,
  F41_API_BASE,
  F41_FEATURE_ID,
} from "./axtree_first_selective_vlm_fallback_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f41-axtree-hmac-signing-key-0123456789abcdef",
  ADVANCE_GROK_ENCRYPTION_KEY: "kestrel-f41-axtree-encryption-key-0123456789abcdef",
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

function sampleAxTreePayload(idempotencyKey = "f41-key-001", overrides?: Record<string, unknown>) {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey,
    pageUrl: "https://portal.example.com/checkout",
    targetIntent: "Submit Order",
    axNodes: [
      {
        nodeId: "ax-btn-1",
        role: "button",
        name: "Submit Order",
        isCanvas: false,
        bbox: { x: 100, y: 200, w: 120, h: 40 },
      },
      {
        nodeId: "ax-btn-2",
        role: "button",
        name: "Cancel",
        isCanvas: false,
        bbox: { x: 240, y: 200, w: 90, h: 40 },
      },
    ],
    ...overrides,
  };
}

describe("R15-F41 AXTree-First + Selective VLM Fallback", () => {
  let db: ReturnType<typeof openBatch9Db>;
  let route: ReturnType<typeof createAxTreeGroundingRoute>;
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
    route = createAxTreeGroundingRoute({ db, env: TEST_ENV, rateLimitCapacity: 10 });
  });

  afterEach(() => {
    db.close();
  });

  it("returns PASS for unmatched paths", async () => {
    const { ctx } = makeCtx("GET", "/api/v2/unrelated");
    expect(await route(ctx)).toBe(PASS);
  });

  it("rejects unauthenticated requests with 401 and spoofed x-tenant-id with 403", async () => {
    const unauth = makeCtx("GET", `${F41_API_BASE}/health`);
    await route(unauth.ctx);
    expect(unauth.res.status).toBe(401);

    const spoofed = makeCtx("GET", `${F41_API_BASE}/health`, {
      headers: {
        authorization: `Bearer ${tenantAKey}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    await route(spoofed.ctx);
    expect(spoofed.res.status).toBe(403);
  });

  it("enforces RBAC read-only restriction on POST", async () => {
    const { ctx, res } = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAReadOnlyKey}` },
      body: sampleAxTreePayload("f41-rbac-001"),
    });
    await route(ctx);
    expect(res.status).toBe(403);
  });

  it("grounds deterministically via AXTree-only with <400ms SLA, >=80% token savings, and verifies HMAC receipt", async () => {
    const create = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-axtree-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const body = create.res.body as {
      ok: boolean;
      data: {
        id: string;
        pageUrl: string;
        groundingMode: string;
        vlmInvoked: boolean;
        stepLatencyMs: number;
        groundingReceiptHmac: string;
        result: { tokenSavingsPct: number; slaMet: boolean; selectedNodeId: string };
      };
    };
    expect(body.data.groundingMode).toBe("axtree_only");
    expect(body.data.vlmInvoked).toBe(false);
    expect(body.data.stepLatencyMs).toBeLessThan(400);
    expect(body.data.result.tokenSavingsPct).toBeGreaterThanOrEqual(80);
    expect(body.data.result.selectedNodeId).toBe("ax-btn-1");

    const verifyOk = makeCtx("POST", `${F41_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        pageUrl: body.data.pageUrl,
        groundingMode: body.data.groundingMode,
        groundingReceiptHmac: body.data.groundingReceiptHmac,
      },
    });
    await route(verifyOk.ctx);
    expect(verifyOk.res.status).toBe(200);

    const verifyBad = makeCtx("POST", `${F41_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        pageUrl: body.data.pageUrl,
        groundingMode: body.data.groundingMode,
        groundingReceiptHmac: "0".repeat(64),
      },
    });
    await route(verifyBad.ctx);
    expect(verifyBad.res.status).toBe(401);
  });

  it("escalates canvas nodes to selective VLM fallback while stripping PII pre-VLM", async () => {
    const create = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-vlm-canvas-001", {
        targetIntent: "Draw signature on canvas",
        screenshotContextText: "Customer alice@example.com SSN 123-45-6789",
        axNodes: [
          {
            nodeId: "ax-canvas-1",
            role: "canvas",
            name: "",
            isCanvas: true,
            bbox: { x: 10, y: 10, w: 300, h: 150 },
          },
        ],
      }),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const body = create.res.body as {
      data: {
        groundingMode: string;
        vlmInvoked: boolean;
        piiRedactionsCount: number;
        result: { sanitizedVlmPrompt: string };
      };
    };
    expect(body.data.groundingMode).toBe("vlm_fallback");
    expect(body.data.vlmInvoked).toBe(true);
    expect(body.data.piiRedactionsCount).toBe(2);
    expect(body.data.result.sanitizedVlmPrompt).not.toContain("alice@example.com");
    expect(body.data.result.sanitizedVlmPrompt).not.toContain("123-45-6789");
  });

  it("supports idempotency replay (200) and rejects payload mismatch with 409", async () => {
    const first = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-idem-001"),
    });
    await route(first.ctx);
    expect(first.res.status).toBe(201);

    const replay = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-idem-001"),
    });
    await route(replay.ctx);
    expect(replay.res.status).toBe(200);
    expect((replay.res.body as { replayed: boolean }).replayed).toBe(true);

    const conflict = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-idem-001", { targetIntent: "Cancel" }),
    });
    await route(conflict.ctx);
    expect(conflict.res.status).toBe(409);
  });

  it("enforces optimistic locking (409) and cross-tenant IDOR isolation (404)", async () => {
    const create = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-lock-001"),
    });
    await route(create.ctx);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const patchOk = makeCtx("PATCH", `${F41_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    await route(patchOk.ctx);
    expect(patchOk.res.status).toBe(200);
    expect((patchOk.res.body as { data: { version: number } }).data.version).toBe(2);

    const patchStale = makeCtx("PATCH", `${F41_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "rejected" },
    });
    await route(patchStale.ctx);
    expect(patchStale.res.status).toBe(409);

    const idorRead = makeCtx("GET", `${F41_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(idorRead.ctx);
    expect(idorRead.res.status).toBe(404);
  });

  it("verifies immutable audit chain, SSE stream, alias /api/v2/r15-f41, and immutable usage after DELETE", async () => {
    const create = makeCtx("POST", F41_ALIAS_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-alias-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const sse = makeCtx("GET", `${F41_ALIAS_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(sse.ctx);
    expect(sse.res.status).toBe(200);
    expect(sse.res.raw).toContain("event: axtree.grounded");

    const audit = makeCtx("GET", `${F41_ALIAS_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(audit.ctx);
    expect(audit.res.status).toBe(200);
    expect((audit.res.body as { data: { valid: boolean } }).data.valid).toBe(true);

    const del = makeCtx("DELETE", `${F41_ALIAS_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(del.ctx);
    expect(del.res.status).toBe(200);

    expect(getTenantUsageTotal(db, "tenant-alpha", F41_FEATURE_ID)).toBeGreaterThan(0);
  });

  it("returns 503 with SES-2 degraded envelope on VLM outage and 429 on rate limit exhaustion", async () => {
    const degraded = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-degraded-001", {
        targetIntent: "Unmatched Canvas Control",
        simulateVlmDegraded: true,
      }),
    });
    await route(degraded.ctx);
    expect(degraded.res.status).toBe(503);
    expect(
      (degraded.res.body as { ses2: { degraded_fallback_used: boolean } }).ses2
        .degraded_fallback_used,
    ).toBe(true);

    const tightRoute = createAxTreeGroundingRoute({ db, env: TEST_ENV, rateLimitCapacity: 1 });
    const first = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-rl-1"),
    });
    await tightRoute(first.ctx);
    expect(first.res.status).toBe(201);

    const second = makeCtx("POST", F41_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleAxTreePayload("f41-rl-2"),
    });
    await tightRoute(second.ctx);
    expect(second.res.status).toBe(429);
  });
});
