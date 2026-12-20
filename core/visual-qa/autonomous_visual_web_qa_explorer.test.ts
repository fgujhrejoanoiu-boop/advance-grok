import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch10Db,
} from "../../server/prod/batch10-runtime.ts";
import { createVisualQaExplorerRoute } from "../../server/routes/autonomous-visual-web-qa-explorer.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F49_ALIAS_BASE,
  F49_API_BASE,
  F49_EVENT_TYPE,
  F49_FEATURE_ID,
} from "./autonomous_visual_web_qa_explorer_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f49-visual-qa-hmac-key-0123456789abcdef",
};

interface MockResponse {
  status: number;
  body: Record<string, unknown> | null;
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
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const res = {
    get statusCode() {
      return response.status;
    },
    set statusCode(code: number) {
      response.status = code;
    },
    setHeader(name: string, value: string | string[] | number) {
      response.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return res;
    },
    writeHead(status: number, headers?: Record<string, string | number>) {
      response.status = status;
      if (headers) {
        for (const [key, val] of Object.entries(headers)) {
          response.headers[key.toLowerCase()] = String(val);
        }
      }
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        response.raw += text;
        if (response.body === null && text.trim().startsWith("{")) {
          try {
            response.body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // Leave raw body as-is for non-JSON responses (e.g. SSE).
          }
        }
      }
      return res;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res,
    url: new URL(`http://localhost${path}`),
    method,
    path: path.split("?")[0],
    auth: { ok: false, status: 401, error: "unauthorized" } as unknown as RouteContext["auth"],
    json(_r: ServerResponse, status: number, data: unknown) {
      response.status = status;
      response.body = data as Record<string, unknown>;
    },
    readBody: async () => (options?.body !== undefined ? JSON.stringify(options.body) : ""),
  };
  return { ctx, res: response };
}

function sampleQaPayload(
  idempotencyKey = "f49-key-001",
  overrides?: Record<string, unknown>,
) {
  return {
    idempotencyKey,
    stagingOrigin: "https://staging.acme.example.com",
    ssimThreshold: 0.92,
    totalSeededBugs: 2,
    snapshots: [
      {
        url: "https://staging.acme.example.com/checkout",
        domHash: "dom-hash-checkout-v1",
        consoleErrors: ["Uncaught TypeError: Cannot read properties of undefined"],
        networkErrors: [
          {
            url: "https://staging.acme.example.com/api/pay",
            method: "POST",
            statusCode: 502,
          },
        ],
        ssimScore: 0.71,
        seededBugIds: ["seeded-checkout-crash", "seeded-visual-shift"],
      },
      {
        url: "https://staging.acme.example.com/pricing",
        domHash: "dom-hash-pricing-v1",
        consoleErrors: ["Deprecated API warning"],
        networkErrors: [
          {
            url: "https://staging.acme.example.com/api/plan",
            method: "GET",
            statusCode: 404,
          },
        ],
        ssimScore: 0.97,
        seededBugIds: [],
      },
    ],
    ...overrides,
  };
}

describe("R15-F49 Autonomous Visual Web QA Explorer", () => {
  let db: ReturnType<typeof openBatch10Db>;
  let route: ReturnType<typeof createVisualQaExplorerRoute>;
  let tenantAKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch10Db(":memory:");
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "qa-alpha",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "qa-beta",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    route = createVisualQaExplorerRoute({ db, env: TEST_ENV, rateLimitCapacity: 20 });
  });

  it("runs a staging visual QA exploration with deterministic bug triage and usage metering", async () => {
    const { ctx, res } = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload(),
    });
    await route(ctx);

    expect(res.status).toBe(201);
    expect(res.body?.ok).toBe(true);
    expect(res.body?.replayed).toBe(false);
    const data = res.body?.data as Record<string, unknown>;
    expect(data.stagingOrigin).toBe("https://staging.acme.example.com");
    expect(data.pagesVisited).toBe(2);
    expect(data.dedupDomHashes).toBe(2);
    expect(data.bugsFound).toBe(5);
    expect(typeof data.qaReceiptHmac).toBe("string");

    const result = data.result as Record<string, unknown>;
    expect(result.seededBugDetectionRate).toBe(1);
    const severityCounts = result.severityCounts as Record<string, number>;
    expect(severityCounts.critical).toBe(3);
    expect(severityCounts.high).toBe(1);
    expect(severityCounts.low).toBe(1);

    const event = res.body?.event as Record<string, unknown>;
    expect(event.type).toBe(F49_EVENT_TYPE);
    expect(getTenantUsageTotal(db, "tenant-alpha", F49_FEATURE_ID)).toBe(1);
  });

  it("blocks production-like non-staging origins with 403 NON_STAGING_ORIGIN_BLOCKED", async () => {
    const { ctx, res } = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-prod-blocked", {
        stagingOrigin: "https://app.production.com",
        snapshots: [
          {
            url: "https://app.production.com/",
            domHash: "dom-prod-1",
            consoleErrors: [],
            networkErrors: [],
            ssimScore: 1,
          },
        ],
      }),
    });
    await route(ctx);

    expect(res.status).toBe(403);
    expect(res.body?.ok).toBe(false);
    expect(res.body?.error).toBe("NON_STAGING_ORIGIN_BLOCKED");
  });

  it("allows explicitly allowlisted staging hosts", async () => {
    const { ctx, res } = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-allowlisted-host", {
        stagingOrigin: "https://qa-sandbox.internal-acme.io",
        allowlistedStagingHosts: ["qa-sandbox.internal-acme.io"],
        snapshots: [
          {
            url: "https://qa-sandbox.internal-acme.io/home",
            domHash: "dom-sandbox-1",
            consoleErrors: [],
            networkErrors: [],
            ssimScore: 0.99,
          },
        ],
      }),
    });
    await route(ctx);

    expect(res.status).toBe(201);
    expect((res.body!.data as Record<string, unknown>).stagingOrigin).toBe(
      "https://qa-sandbox.internal-acme.io",
    );
  });

  it("deduplicates repeated URL + DOM hash pairs to prevent SPA infinite loops", async () => {
    const { ctx, res } = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-dedup-001", {
        stagingOrigin: "http://localhost:3000",
        totalSeededBugs: 0,
        snapshots: [
          {
            url: "http://localhost:3000/dashboard",
            domHash: "dom-loop-a",
            consoleErrors: [],
            networkErrors: [],
            ssimScore: 0.98,
          },
          {
            url: "http://localhost:3000/dashboard",
            domHash: "dom-loop-a",
            consoleErrors: [],
            networkErrors: [],
            ssimScore: 0.98,
          },
          {
            url: "http://localhost:3000/dashboard",
            domHash: "dom-loop-b",
            consoleErrors: [],
            networkErrors: [],
            ssimScore: 0.95,
          },
        ],
      }),
    });
    await route(ctx);

    expect(res.status).toBe(201);
    const data = res.body?.data as Record<string, unknown>;
    expect(data.pagesVisited).toBe(2);
    expect(data.dedupDomHashes).toBe(2);
    const result = data.result as Record<string, unknown>;
    expect(result.duplicatesSkipped).toBe(1);
    expect(result.spaLoopPrevented).toBe(true);
  });

  it("verifies valid HMAC-SHA256 QA receipts (200) and rejects tampered receipts (401)", async () => {
    const createCall = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-receipt-001"),
    });
    await route(createCall.ctx);
    const created = createCall.res.body?.data as Record<string, unknown>;

    const validVerify = makeCtx("POST", `${F49_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        runId: created.id,
        stagingOrigin: created.stagingOrigin,
        pagesVisited: created.pagesVisited,
        bugsFound: created.bugsFound,
        dedupDomHashes: created.dedupDomHashes,
        qaReceiptHmac: created.qaReceiptHmac,
      },
    });
    await route(validVerify.ctx);
    expect(validVerify.res.status).toBe(200);
    expect(validVerify.res.body?.valid).toBe(true);

    const invalidVerify = makeCtx("POST", `${F49_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        runId: created.id,
        stagingOrigin: created.stagingOrigin,
        pagesVisited: created.pagesVisited,
        bugsFound: Number(created.bugsFound) + 1,
        dedupDomHashes: created.dedupDomHashes,
        qaReceiptHmac: created.qaReceiptHmac,
      },
    });
    await route(invalidVerify.ctx);
    expect(invalidVerify.res.status).toBe(401);
    expect(invalidVerify.res.body?.valid).toBe(false);
    expect(invalidVerify.res.body?.error).toBe("INVALID_QA_RECEIPT");
  });

  it("replays identical idempotency keys (200) and rejects mismatched payloads (409)", async () => {
    const first = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-idem-001"),
    });
    await route(first.ctx);
    expect(first.res.status).toBe(201);

    const replay = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-idem-001"),
    });
    await route(replay.ctx);
    expect(replay.res.status).toBe(200);
    expect(replay.res.body?.replayed).toBe(true);
    expect((replay.res.body!.data as Record<string, unknown>).id).toBe(
      (first.res.body!.data as Record<string, unknown>).id,
    );

    const conflict = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-idem-001", { ssimThreshold: 0.88 }),
    });
    await route(conflict.ctx);
    expect(conflict.res.status).toBe(409);
    expect(conflict.res.body?.error).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("isolates records across tenants (404 on cross-tenant GET/PATCH/DELETE)", async () => {
    const created = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-tenant-iso"),
    });
    await route(created.ctx);
    const id = String((created.res.body!.data as Record<string, unknown>).id);

    const getOther = makeCtx("GET", `${F49_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(getOther.ctx);
    expect(getOther.res.status).toBe(404);

    const patchOther = makeCtx("PATCH", `${F49_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
      body: { expectedVersion: 1, status: "triaged" },
    });
    await route(patchOther.ctx);
    expect(patchOther.res.status).toBe(404);

    const delOther = makeCtx("DELETE", `${F49_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(delOther.ctx);
    expect(delOther.res.status).toBe(404);
  });

  it("rejects spoofable identity headers with 403", async () => {
    const { ctx, res } = makeCtx("GET", `${F49_API_BASE}/health`, {
      headers: {
        authorization: `Bearer ${tenantAKey}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    await route(ctx);
    expect(res.status).toBe(403);
  });

  it("enforces optimistic locking on PATCH (200 matching, 409 stale version)", async () => {
    const created = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-lock-001"),
    });
    await route(created.ctx);
    const id = String((created.res.body!.data as Record<string, unknown>).id);

    const okPatch = makeCtx("PATCH", `${F49_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "triaged", triageNotes: "Assigned to UI team" },
    });
    await route(okPatch.ctx);
    expect(okPatch.res.status).toBe(200);
    expect((okPatch.res.body!.data as Record<string, unknown>).version).toBe(2);
    expect((okPatch.res.body!.data as Record<string, unknown>).status).toBe("triaged");

    const stalePatch = makeCtx("PATCH", `${F49_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    await route(stalePatch.ctx);
    expect(stalePatch.res.status).toBe(409);
    expect(stalePatch.res.body?.error).toBe("VERSION_CONFLICT");
  });

  it("verifies chronological audit chain and detects SQLite tampering", async () => {
    const first = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-audit-1"),
    });
    await route(first.ctx);
    const second = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-audit-2"),
    });
    await route(second.ctx);

    const verifyOk = makeCtx("GET", `${F49_API_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(verifyOk.ctx);
    expect(verifyOk.res.status).toBe(200);
    expect((verifyOk.res.body!.data as Record<string, unknown>).valid).toBe(true);
    expect((verifyOk.res.body!.data as Record<string, unknown>).count).toBe(2);

    const secondId = String((second.res.body!.data as Record<string, unknown>).id);
    db.prepare(`UPDATE advance_grok_visual_qa_runs_f49 SET payload_hash = 'tampered-hash' WHERE id = ?`).run(
      secondId,
    );

    const verifyBad = makeCtx("GET", `${F49_API_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(verifyBad.ctx);
    expect(verifyBad.res.status).toBe(200);
    expect((verifyBad.res.body!.data as Record<string, unknown>).valid).toBe(false);
    expect((verifyBad.res.body!.data as Record<string, unknown>).brokenAtId).toBe(secondId);
  });

  it("enforces tenant rate limiting with 429", async () => {
    const limitedRoute = createVisualQaExplorerRoute({
      db,
      env: TEST_ENV,
      rateLimitCapacity: 1,
    });

    const first = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-rl-1"),
    });
    await limitedRoute(first.ctx);
    expect(first.res.status).toBe(201);

    const second = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-rl-2"),
    });
    await limitedRoute(second.ctx);
    expect(second.res.status).toBe(429);
    expect(second.res.body?.error).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("opens circuit breaker after repeated failures and returns 503", async () => {
    for (let i = 0; i < 5; i++) {
      const fail = makeCtx("POST", F49_API_BASE, {
        headers: { authorization: `Bearer ${tenantAKey}` },
        body: sampleQaPayload(`f49-cb-fail-${i}`, { simulateFailure: true }),
      });
      await route(fail.ctx);
      expect(fail.res.status).toBe(503);
      expect(fail.res.body?.error).toBe("VISUAL_QA_EXPLORATION_FAILED");
    }

    const openCall = makeCtx("POST", F49_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-cb-open"),
    });
    await route(openCall.ctx);
    expect(openCall.res.status).toBe(503);
    expect(openCall.res.body?.error).toBe("VISUAL_QA_CIRCUIT_OPEN");
  });

  it("serves alias route /api/v2/r15-f49, SSE /stream, and returns PASS on unmatched paths", async () => {
    const createAlias = makeCtx("POST", F49_ALIAS_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: sampleQaPayload("f49-alias-001", {
        stagingOrigin: "https://preview.acme.example.com",
        snapshots: [
          {
            url: "https://preview.acme.example.com/",
            domHash: "dom-preview-1",
            consoleErrors: [],
            networkErrors: [],
            ssimScore: 0.99,
          },
        ],
      }),
    });
    await route(createAlias.ctx);
    expect(createAlias.res.status).toBe(201);
    const id = String((createAlias.res.body!.data as Record<string, unknown>).id);

    const streamCall = makeCtx("GET", `${F49_ALIAS_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(streamCall.ctx);
    expect(streamCall.res.status).toBe(200);
    expect(streamCall.res.raw).toContain("event: visual_qa.run");
    expect(streamCall.res.raw).toContain(F49_FEATURE_ID);

    const unmatched = makeCtx("GET", "/api/v2/unrelated-endpoint", {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    const outcome = await route(unmatched.ctx);
    expect(outcome).toBe(PASS);
  });
});
