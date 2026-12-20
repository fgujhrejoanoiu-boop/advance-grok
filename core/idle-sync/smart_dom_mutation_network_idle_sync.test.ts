import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch14Db } from "../../server/prod/batch14-runtime.ts";
import { createDomIdleSyncRoute } from "../../server/routes/smart-dom-mutation-network-idle-sync.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F67_ALIAS_BASE,
  F67_API_BASE,
} from "./smart_dom_mutation_network_idle_sync_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f67-batch14-signing-key-0123456789abcdef",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createDomIdleSyncRoute>,
  input: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<InvokeResult> {
  let status = 200;
  let body: Record<string, unknown> = {};
  let rawText = "";
  const req = {
    method: input.method,
    url: input.url,
    headers: input.headers ?? {},
  } as unknown as IncomingMessage;
  const res = {
    setHeader() {
      return this;
    },
    writeHead(code: number) {
      status = code;
      return this;
    },
    write(chunk: string | Buffer) {
      rawText += chunk.toString();
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) rawText += chunk.toString();
    },
  } as unknown as ServerResponse;

  const parsedUrl = new URL(`http://127.0.0.1${input.url}`);
  const ctx: RouteContext = {
    req,
    res,
    url: parsedUrl,
    path: parsedUrl.pathname,
    method: input.method,
    auth: null as unknown as RouteContext["auth"],
    json(_r, code, payload) {
      status = code;
      body = payload as Record<string, unknown>;
    },
    async readBody() {
      return input.body === undefined ? "" : JSON.stringify(input.body);
    },
  };

  await handler(ctx);
  return { status, body, rawText };
}

describe("R15-F67 Smart DOM-Mutation & Network-Idle Sync", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch14Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f67-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f67-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f67-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createDomIdleSyncRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("computes DOM + XHR quiescence timestamp with zero hardcoded sleeps and >= 60% timing-failure reduction", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-sync-001",
        sessionId: "sess-dom-101",
        targetUrl: "https://app.example.com/dashboard",
        quietWindowMs: 300,
        maxWaitMs: 5000,
        domMutations: [
          { timestampMs: 120, type: "childList", targetSelector: "#grid" },
          { timestampMs: 410, type: "attributes", targetSelector: "#status-badge" },
        ],
        networkRequests: [
          {
            url: "https://app.example.com/api/orders",
            method: "GET",
            startedAtMs: 50,
            finishedAtMs: 580,
          },
        ],
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("synced");
    expect(data.mutationsObserved).toBe(2);
    expect(data.quiescenceMs).toBe(880);
    expect(data.degradedFallbackUsed).toBe(false);
    expect(result.hardcodedSleepsUsed).toBe(0);
    expect(Number(result.timingFailureReductionPct)).toBeGreaterThanOrEqual(60);
  });

  it("filters out polling heartbeat XHRs via ignoreHeartbeatPatterns and isPollingHeartbeat flag", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-hb-001",
        sessionId: "sess-hb-202",
        targetUrl: "https://app.example.com/orders",
        quietWindowMs: 300,
        maxWaitMs: 5000,
        domMutations: [{ timestampMs: 200, type: "characterData", targetSelector: ".total" }],
        networkRequests: [
          {
            url: "https://app.example.com/api/cart",
            method: "GET",
            startedAtMs: 100,
            finishedAtMs: 350,
          },
          {
            url: "https://app.example.com/health",
            method: "GET",
            startedAtMs: 4200,
          },
          {
            url: "https://app.example.com/api/heartbeat?seq=9",
            method: "POST",
            startedAtMs: 4500,
            finishedAtMs: 4600,
          },
          {
            url: "https://app.example.com/api/stream-ping",
            method: "GET",
            startedAtMs: 4900,
            isPollingHeartbeat: true,
          },
        ],
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("synced");
    expect(data.ignoredHeartbeatCount).toBe(3);
    expect(data.quiescenceMs).toBe(650);
    expect(result.activeNetworkRequests).toBe(1);
  });

  it("falls back to degraded_sync when a non-heartbeat request stays pending", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-timeout-001",
        sessionId: "sess-timeout-303",
        targetUrl: "https://app.example.com/checkout",
        quietWindowMs: 300,
        maxWaitMs: 2000,
        domMutations: [],
        networkRequests: [
          {
            url: "https://app.example.com/api/submit",
            method: "POST",
            startedAtMs: 100,
          },
        ],
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    expect(data.status).toBe("degraded_sync");
    expect(data.degradedFallbackUsed).toBe(true);
    expect(data.quiescenceMs).toBe(2000);
  });

  it("supports alias route /api/v2/r15-f67", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F67_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-alias-001",
        sessionId: "sess-alias-1",
        targetUrl: "https://app.example.com/alias",
      },
    });
    expect(res.status).toBe(201);
    const health = await invoke(handler, {
      method: "GET",
      url: `${F67_ALIAS_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);
    expect((health.body.data as Record<string, unknown>).featureId).toBe("R15-F67");
  });

  it("verifies HMAC-SHA256 sync receipt (200) and rejects tampered receipt (401)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-hmac-001",
        sessionId: "sess-hmac-1",
        targetUrl: "https://app.example.com/hmac",
        quietWindowMs: 300,
        domMutations: [{ timestampMs: 100, type: "childList", targetSelector: "#main" }],
      },
    });
    const record = created.body.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F67_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        sessionId: "sess-hmac-1",
        quiescenceMs: record.quiescenceMs,
        syncReceiptHmac: record.syncReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F67_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        sessionId: "sess-hmac-1",
        quiescenceMs: record.quiescenceMs,
        syncReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces idempotency replay (200) and payload conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f67-idem-001",
      sessionId: "sess-idem-1",
      targetUrl: "https://app.example.com/idem",
      quietWindowMs: 300,
    };

    const first = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, quietWindowMs: 750 },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces RBAC 401 for unauthenticated and 403 for read-only key", async () => {
    const { handler, tenantAReadOnly } = setup();
    const unauth = await invoke(handler, { method: "GET", url: F67_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f67-ro-001",
        sessionId: "sess-ro-1",
        targetUrl: "https://app.example.com/ro",
      },
    });
    expect(forbidden.status).toBe(403);
  });

  it("enforces cross-tenant isolation (404) on GET, PATCH, and DELETE", async () => {
    const { handler, tenantA, tenantB } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-iso-001",
        sessionId: "sess-iso-1",
        targetUrl: "https://app.example.com/iso",
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const getOther = await invoke(handler, {
      method: "GET",
      url: `${F67_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(getOther.status).toBe(404);

    const patchOther = await invoke(handler, {
      method: "PATCH",
      url: `${F67_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
      body: { expectedVersion: 1, status: "manual_override" },
    });
    expect(patchOther.status).toBe(404);

    const delOther = await invoke(handler, {
      method: "DELETE",
      url: `${F67_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(delOther.status).toBe(404);
  });

  it("enforces optimistic locking (409) on stale PATCH version", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-lock-001",
        sessionId: "sess-lock-1",
        targetUrl: "https://app.example.com/lock",
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const patched = await invoke(handler, {
      method: "PATCH",
      url: `${F67_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "manual_override", notes: "Operator verified idle" },
    });
    expect(patched.status).toBe(200);
    expect((patched.body.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F67_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "synced" },
    });
    expect(stale.status).toBe(409);
  });

  it("streams SSE quiescence event on GET /:id/stream", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-sse-001",
        sessionId: "sess-sse-1",
        targetUrl: "https://app.example.com/sse",
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F67_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("dom_idle_sync.quiesced");
    expect(sse.rawText).toContain("R15-F67");
  });

  it("verifies SHA-256 audit chain integrity and supports cascading DELETE", async () => {
    const { handler, tenantA } = setup();
    const first = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-audit-001",
        sessionId: "sess-audit-1",
        targetUrl: "https://app.example.com/audit/1",
      },
    });
    expect(first.status).toBe(201);

    const second = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-audit-002",
        sessionId: "sess-audit-2",
        targetUrl: "https://app.example.com/audit/2",
      },
    });
    expect(second.status).toBe(201);
    const secondId = String((second.body.data as Record<string, unknown>).id);

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F67_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    const auditData = audit.body.data as Record<string, unknown>;
    expect(auditData.valid).toBe(true);
    expect(auditData.checkedCount).toBe(2);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F67_API_BASE}/${secondId}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
    expect(del.body.deletedId).toBe(secondId);

    const afterDel = await invoke(handler, {
      method: "GET",
      url: `${F67_API_BASE}/${secondId}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(afterDel.status).toBe(404);
  });

  it("enforces per-tenant token bucket rate limit (429)", async () => {
    const { handler, tenantA } = setup(2);
    const r1 = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-rl-001",
        sessionId: "sess-rl-1",
        targetUrl: "https://app.example.com/rl/1",
      },
    });
    expect(r1.status).toBe(201);

    const r2 = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-rl-002",
        sessionId: "sess-rl-2",
        targetUrl: "https://app.example.com/rl/2",
      },
    });
    expect(r2.status).toBe(201);

    const r3 = await invoke(handler, {
      method: "POST",
      url: F67_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f67-rl-003",
        sessionId: "sess-rl-3",
        targetUrl: "https://app.example.com/rl/3",
      },
    });
    expect(r3.status).toBe(429);
  });
});
