import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch13Db } from "../../server/prod/batch13-runtime.ts";
import { createCostCircuitBreakerRoute } from "../../server/routes/token-proxy-gb-browser-min-circuit-breaker.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F61_ALIAS_BASE, F61_API_BASE } from "./token_proxy_gb_browser_min_circuit_breaker_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-batch13-f61-signing-key-0123456789abcdef",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createCostCircuitBreakerRoute>,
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
    setHeader() { return this; },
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

describe("R15-F61 Token, Proxy-GB & Browser-Min Circuit-Breaker", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f61-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f61-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f61-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCostCircuitBreakerRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("halts runaway session within 1s SLA and saves F60 checkpoint on hard cap breach", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f61-kill-001",
        sessionId: "sess-runaway-99",
        tokensUsed: 500_000,
        proxyGbUsed: 12.4,
        browserMinUsed: 95,
        caps: { maxTokens: 250_000, maxProxyGb: 5, maxBrowserMin: 60, alertThresholdPct: 80 },
        autoCheckpointOnKill: true,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.capTripped).toBe(true);
    expect(data.status).toBe("halted_checkpointed");
    expect(String(data.checkpointId)).toMatch(/^chk-f60-/);
    expect(result.within1sHaltSla).toBe(true);
    expect(result.f60CheckpointSaved).toBe(true);
  });

  it("triggers budget alert without hard kill when below 100% cap", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F61_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f61-alert-001",
        sessionId: "sess-alert-12",
        tokensUsed: 210_000,
        proxyGbUsed: 1.5,
        browserMinUsed: 20,
        caps: { maxTokens: 250_000, maxProxyGb: 5, maxBrowserMin: 60, alertThresholdPct: 80 },
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    expect(data.capTripped).toBe(false);
    expect(data.status).toBe("alerted");
    expect(data.checkpointId).toBeNull();
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f61-idem-001",
      sessionId: "sess-idem-1",
      tokensUsed: 50_000,
      proxyGbUsed: 0.5,
      browserMinUsed: 5,
    };
    const first = await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, tokensUsed: 99_000 },
    });
    expect(conflict.status).toBe(409);
  });

  it("verifies HMAC-SHA256 receipt and rejects tampered signature with 401", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f61-hmac-001",
        sessionId: "sess-hmac-1",
        tokensUsed: 300_000,
        proxyGbUsed: 1,
        browserMinUsed: 10,
      },
    });
    const record = created.body.data as Record<string, unknown>;
    const ok = await invoke(handler, {
      method: "POST",
      url: `${F61_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        sessionId: "sess-hmac-1",
        capTripped: true,
        breakerReceiptHmac: record.breakerReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F61_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        sessionId: "sess-hmac-1",
        capTripped: true,
        breakerReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces optimistic locking (409), tenant isolation (404), RBAC (401/403), SSE, audit chain, rate limit (429), and delete", async () => {
    const { handler, tenantA, tenantAReadOnly, tenantB } = setup(3);
    const unauth = await invoke(handler, { method: "GET", url: F61_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f61-ro-001",
        sessionId: "sess-ro",
        tokensUsed: 1000,
        proxyGbUsed: 0.1,
        browserMinUsed: 1,
      },
    });
    expect(forbidden.status).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f61-crud-001",
        sessionId: "sess-crud",
        tokensUsed: 10_000,
        proxyGbUsed: 0.2,
        browserMinUsed: 2,
      },
    });
    expect(created.status).toBe(201);
    const id = String((created.body.data as Record<string, unknown>).id);

    const crossTenant = await invoke(handler, {
      method: "GET",
      url: `${F61_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(crossTenant.status).toBe(404);

    const patched = await invoke(handler, {
      method: "PATCH",
      url: `${F61_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "override_approved", operatorNotes: "Approved burst" },
    });
    expect(patched.status).toBe(200);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F61_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "monitoring" },
    });
    expect(stale.status).toBe(409);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F61_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("cost_breaker.evaluated");

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F61_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F61_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);

    // Exhaust rate limit capacity (3)
    await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f61-rl-2", sessionId: "sess-2", tokensUsed: 1, proxyGbUsed: 0, browserMinUsed: 1 },
    });
    await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f61-rl-3", sessionId: "sess-3", tokensUsed: 1, proxyGbUsed: 0, browserMinUsed: 1 },
    });
    const rl = await invoke(handler, {
      method: "POST",
      url: F61_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f61-rl-4", sessionId: "sess-4", tokensUsed: 1, proxyGbUsed: 0, browserMinUsed: 1 },
    });
    expect(rl.status).toBe(429);
  });
});
