import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, it } from "vitest";
import { openBatch10Db } from "../../server/prod/batch10-runtime.ts";
import { createTabExtractionSwarmRoute } from "../../server/routes/parallel-multi-tab-extraction-swarm.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F48_ALIAS_BASE,
  F48_API_BASE,
} from "./parallel_multi_tab_extraction_swarm_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f48-test-signing-secret-0123456789abcdef",
};

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

function makeMockCtx(
  method: string,
  pathWithQuery: string,
  options?: { headers?: Record<string, string>; body?: unknown },
): { ctx: RouteContext; res: MockResponse } {
  const responseState: MockResponse = {
    statusCode: 200,
    headers: {},
    body: "",
  };
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(options?.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }

  const req = {
    method,
    url: pathWithQuery,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | string[]) {
      responseState.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    },
    writeHead(status: number, hdrs?: Record<string, string>) {
      responseState.statusCode = status;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          responseState.headers[k.toLowerCase()] = v;
        }
      }
      return res;
    },
    write(chunk: string) {
      responseState.body += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) responseState.body += chunk;
      return res;
    },
  } as unknown as ServerResponse;

  const serializedBody =
    options?.body === undefined
      ? ""
      : typeof options.body === "string"
        ? options.body
        : JSON.stringify(options.body);

  const ctx: RouteContext = {
    req,
    res,
    url: new URL(`http://127.0.0.1${pathWithQuery}`),
    method,
    json: (_r: ServerResponse, status: number, payload: unknown) => {
      responseState.statusCode = status;
      responseState.headers["content-type"] = "application/json";
      responseState.body = JSON.stringify(payload);
    },
    readBody: async () => serializedBody,
  } as unknown as RouteContext;

  return { ctx, res: responseState };
}

function makeTenTabs(duplicatePartition = false) {
  return Array.from({ length: 10 }, (_, idx) => ({
    tabId: `tab-${String(idx + 1).padStart(2, "0")}`,
    url: `https://example.com/catalog/page-${idx + 1}`,
    partitionId: duplicatePartition && idx === 9 ? "jail-partition-1" : `jail-partition-${idx + 1}`,
    memoryBudgetMb: 256,
    durationMs: 200,
    extractedRows: [
      { sku: `SKU-${idx + 1}`, price: 100 + idx },
      { sku: "SKU-SHARED", price: 99 },
    ],
  }));
}

function createHarness(rateLimitCapacity = 60) {
  const db = openBatch10Db(":memory:");
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-a",
    actorId: "actor-a",
    roles: ["r15:read", "r15:write"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-b",
    actorId: "actor-b",
    roles: ["r15:read", "r15:write"],
    permissions: ["r15:read", "r15:write"],
  });
  const handler = createTabExtractionSwarmRoute({
    db,
    env: TEST_ENV,
    rateLimitCapacity,
  });
  return { db, tenantA, tenantB, handler };
}

describe("R15-F48 Parallel Multi-Tab Extraction Swarm", () => {
  it("executes a 10-tab swarm with >=8x speedup and canonical deduplication", async () => {
    const { handler, tenantA } = createHarness();
    const { ctx, res } = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "swarm-10tab-0001",
        swarmKey: "catalog-10x",
        concurrencyCap: 10,
        vmMemoryLimitMb: 4096,
        cdpMultiplexEnabled: true,
        isolateCookieJails: true,
        tabs: makeTenTabs(false),
      },
    });
    await handler(ctx);
    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body) as {
      ok: boolean;
      data: {
        tabCount: number;
        estimatedSpeedup: number;
        status: string;
        result: {
          totalRawRows: number;
          deduplicatedCount: number;
          mergedRowCount: number;
          speedupTargetMet: boolean;
        };
      };
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.tabCount, 10);
    assert.ok(body.data.estimatedSpeedup >= 8, `expected >= 8x speedup, got ${body.data.estimatedSpeedup}`);
    assert.equal(body.data.status, "completed");
    assert.equal(body.data.result.speedupTargetMet, true);
    assert.equal(body.data.result.totalRawRows, 20);
    assert.equal(body.data.result.deduplicatedCount, 9);
    assert.equal(body.data.result.mergedRowCount, 11);
  });

  it("rejects duplicate cookie jail partition IDs with 400", async () => {
    const { handler, tenantA } = createHarness();
    const { ctx, res } = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "swarm-cookie-viol-0001",
        swarmKey: "catalog-shared-cookie",
        tabs: makeTenTabs(true),
      },
    });
    await handler(ctx);
    assert.equal(res.statusCode, 400);
    const body = JSON.parse(res.body) as { error: string };
    assert.equal(body.error, "COOKIE_JAIL_VIOLATION");
  });

  it("verifies valid swarm receipt HMAC (200) and rejects tampered receipt (401)", async () => {
    const { handler, tenantA } = createHarness();
    const createCall = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "swarm-receipt-0001",
        swarmKey: "receipt-test",
        tabs: makeTenTabs(false),
      },
    });
    await handler(createCall.ctx);
    const created = JSON.parse(createCall.res.body) as {
      data: { swarmKey: string; cookieJailHash: string; tabCount: number; swarmReceiptHmac: string };
    };

    const okCall = makeMockCtx("POST", `${F48_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        swarmKey: created.data.swarmKey,
        cookieJailHash: created.data.cookieJailHash,
        tabCount: created.data.tabCount,
        swarmReceiptHmac: created.data.swarmReceiptHmac,
      },
    });
    await handler(okCall.ctx);
    assert.equal(okCall.res.statusCode, 200);
    assert.equal((JSON.parse(okCall.res.body) as { valid: boolean }).valid, true);

    const badCall = makeMockCtx("POST", `${F48_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        swarmKey: created.data.swarmKey,
        cookieJailHash: created.data.cookieJailHash,
        tabCount: created.data.tabCount,
        swarmReceiptHmac: "0".repeat(64),
      },
    });
    await handler(badCall.ctx);
    assert.equal(badCall.res.statusCode, 401);
  });

  it("supports idempotency replay (200) and payload conflict (409)", async () => {
    const { handler, tenantA } = createHarness();
    const payload = {
      idempotencyKey: "swarm-idem-0001",
      swarmKey: "idem-swarm",
      tabs: makeTenTabs(false).slice(0, 2),
    };
    const first = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    await handler(first.ctx);
    assert.equal(first.res.statusCode, 201);

    const replay = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    await handler(replay.ctx);
    assert.equal(replay.res.statusCode, 200);
    assert.equal((JSON.parse(replay.res.body) as { replayed: boolean }).replayed, true);

    const conflict = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, swarmKey: "mutated-swarm-key" },
    });
    await handler(conflict.ctx);
    assert.equal(conflict.res.statusCode, 409);
  });

  it("enforces cross-tenant isolation (404)", async () => {
    const { handler, tenantA, tenantB } = createHarness();
    const createCall = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "swarm-iso-0001",
        swarmKey: "tenant-a-only",
        tabs: makeTenTabs(false).slice(0, 2),
      },
    });
    await handler(createCall.ctx);
    const id = (JSON.parse(createCall.res.body) as { data: { id: string } }).data.id;

    const getCall = makeMockCtx("GET", `${F48_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    await handler(getCall.ctx);
    assert.equal(getCall.res.statusCode, 404);
  });

  it("rejects spoofable identity headers with 403", async () => {
    const { handler, tenantA } = createHarness();
    const { ctx, res } = makeMockCtx("GET", `${F48_API_BASE}/health`, {
      headers: {
        authorization: `Bearer ${tenantA.rawKey}`,
        "x-tenant-id": "tenant-b",
      },
    });
    await handler(ctx);
    assert.equal(res.statusCode, 403);
  });

  it("enforces optimistic locking on PATCH (409 on stale version)", async () => {
    const { handler, tenantA } = createHarness();
    const createCall = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "swarm-lock-0001",
        swarmKey: "lock-test",
        tabs: makeTenTabs(false).slice(0, 2),
      },
    });
    await handler(createCall.ctx);
    const id = (JSON.parse(createCall.res.body) as { data: { id: string } }).data.id;

    const okPatch = makeMockCtx("PATCH", `${F48_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "archived", notes: "verified" },
    });
    await handler(okPatch.ctx);
    assert.equal(okPatch.res.statusCode, 200);
    assert.equal((JSON.parse(okPatch.res.body) as { data: { version: number } }).data.version, 2);

    const stalePatch = makeMockCtx("PATCH", `${F48_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "aborted" },
    });
    await handler(stalePatch.ctx);
    assert.equal(stalePatch.res.statusCode, 409);
  });

  it("verifies audit chain integrity across multiple swarm runs", async () => {
    const { handler, tenantA } = createHarness();
    for (let i = 1; i <= 2; i += 1) {
      const c = makeMockCtx("POST", `${F48_API_BASE}/`, {
        headers: { authorization: `Bearer ${tenantA.rawKey}` },
        body: {
          idempotencyKey: `swarm-audit-000${i}`,
          swarmKey: `audit-${i}`,
          tabs: makeTenTabs(false).slice(0, 2),
        },
      });
      await handler(c.ctx);
      assert.equal(c.res.statusCode, 201);
    }

    const verify = makeMockCtx("GET", `${F48_API_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    await handler(verify.ctx);
    assert.equal(verify.res.statusCode, 200);
    const data = (JSON.parse(verify.res.body) as { data: { valid: boolean; count: number } }).data;
    assert.equal(data.valid, true);
    assert.equal(data.count, 2);
  });

  it("enforces tenant rate limiting (429)", async () => {
    const { handler, tenantA } = createHarness(1);
    const first = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "swarm-rate-0001",
        swarmKey: "rate-1",
        tabs: makeTenTabs(false).slice(0, 1),
      },
    });
    await handler(first.ctx);
    assert.equal(first.res.statusCode, 201);

    const second = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "swarm-rate-0002",
        swarmKey: "rate-2",
        tabs: makeTenTabs(false).slice(0, 1),
      },
    });
    await handler(second.ctx);
    assert.equal(second.res.statusCode, 429);
  });

  it("opens circuit breaker after repeated CDP failures (503)", async () => {
    const { handler, tenantA } = createHarness();
    for (let i = 1; i <= 5; i += 1) {
      const failCall = makeMockCtx("POST", `${F48_API_BASE}/`, {
        headers: { authorization: `Bearer ${tenantA.rawKey}` },
        body: {
          idempotencyKey: `swarm-fail-000${i}`,
          swarmKey: `fail-${i}`,
          simulateFailure: true,
          tabs: makeTenTabs(false).slice(0, 1),
        },
      });
      await handler(failCall.ctx);
      assert.equal(failCall.res.statusCode, 503);
    }

    const blockedCall = makeMockCtx("POST", `${F48_API_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "swarm-fail-after-open",
        swarmKey: "after-open",
        tabs: makeTenTabs(false).slice(0, 1),
      },
    });
    await handler(blockedCall.ctx);
    assert.equal(blockedCall.res.statusCode, 503);
    assert.equal((JSON.parse(blockedCall.res.body) as { error: string }).error, "CDP_MULTIPLEXER_CIRCUIT_OPEN");
  });

  it("serves alias route /api/v2/r15-f48 and SSE stream", async () => {
    const { handler, tenantA } = createHarness();
    const createCall = makeMockCtx("POST", `${F48_ALIAS_BASE}/`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "swarm-alias-0001",
        swarmKey: "alias-swarm",
        tabs: makeTenTabs(false).slice(0, 2),
      },
    });
    await handler(createCall.ctx);
    assert.equal(createCall.res.statusCode, 201);
    const id = (JSON.parse(createCall.res.body) as { data: { id: string } }).data.id;

    const streamCall = makeMockCtx("GET", `${F48_ALIAS_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    await handler(streamCall.ctx);
    assert.equal(streamCall.res.statusCode, 200);
    assert.ok(streamCall.res.body.includes("event: tab_swarm.completed"));
  });
});
