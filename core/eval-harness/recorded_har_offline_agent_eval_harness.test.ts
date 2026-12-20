import { describe, expect, it } from "vitest";
import { openBatch16Db } from "../../server/prod/batch16-runtime.ts";
import { createHarEvalHarnessRoute } from "../../server/routes/recorded-har-offline-agent-eval-harness.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F77_ALIAS_BASE, F77_API_BASE } from "./recorded_har_offline_agent_eval_harness_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f77-har-eval-harness-hmac-key-0123456789",
};

function setup(rateLimitCapacity = 40) {
  const db = openBatch16Db(":memory:");
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-f77-a",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-f77-b",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const readOnly = provisionApiKey(db, {
    tenantId: "tenant-f77-a",
    actorId: "viewer-a",
    roles: ["viewer"],
    permissions: ["r15:read"],
  });
  const handler = createHarEvalHarnessRoute({ db, env: TEST_ENV, rateLimitCapacity });
  return { db, handler, tenantA, tenantB, readOnly };
}

async function invoke(
  handler: RouteHandler,
  opts: { method: string; url: string; headers?: Record<string, string>; body?: unknown },
) {
  let status = 200;
  let raw = "";
  const headers: Record<string, string> = {};
  const ctx: RouteContext = {
    req: {
      method: opts.method,
      url: opts.url,
      headers: opts.headers ?? {},
    } as RouteContext["req"],
    res: {
      get statusCode() {
        return status;
      },
      set statusCode(v: number) {
        status = v;
      },
      setHeader(k: string, v: string) {
        headers[k.toLowerCase()] = String(v);
        return this;
      },
      writeHead(code: number) {
        status = code;
        return this;
      },
      write(chunk: string) {
        raw += chunk;
        return true;
      },
      end(chunk?: string) {
        if (chunk) raw += chunk;
        return this;
      },
    } as unknown as RouteContext["res"],
    auth: null as unknown as RouteContext["auth"],
    json(res, code, data) {
      res.statusCode = code;
      res.end(JSON.stringify(data));
    },
    readBody: async () => (opts.body !== undefined ? JSON.stringify(opts.body) : ""),
  };
  const ret = await handler(ctx);
  if (ret === PASS) return { passed: true as const, status: 0, body: {}, raw, headers };
  let body: Record<string, unknown> = {};
  try {
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    body = { raw };
  }
  return { passed: false as const, status, body, raw, headers };
}

describe("R15-F77 Recorded-HAR Offline Agent Eval Harness", () => {
  it("runs a 100-task offline HAR eval under 5m with frozen clock and scrubbed headers", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F77_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f77-eval-001",
        suiteName: "webarena-100-offline",
        taskCount: 100,
        passedTasks: 96,
        durationSeconds: 184.5,
        frozenClockIso: "2026-06-01T00:00:00Z",
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("passed");
    expect(data.passRatePct).toBe(96);
    expect(result.within5MinOfflineSla).toBe(true);
    expect(result.frozenClockShimActive).toBe(true);
  });

  it("supports alias /api/v2/r15-f77 and verifies HMAC receipt (200/401)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F77_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f77-alias-001",
        suiteName: "ci-smoke-20",
        taskCount: 20,
        passedTasks: 19,
        durationSeconds: 42,
        frozenClockIso: "2026-06-01T00:00:00Z",
      },
    });
    expect(created.status).toBe(201);
    const data = created.body.data as Record<string, unknown>;
    const ok = await invoke(handler, {
      method: "POST",
      url: `${F77_ALIAS_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        suiteName: "ci-smoke-20",
        frozenClockIso: "2026-06-01T00:00:00Z",
        evalReceiptHmac: data.evalReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    const bad = await invoke(handler, {
      method: "POST",
      url: `${F77_ALIAS_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        suiteName: "ci-smoke-20",
        frozenClockIso: "2026-06-01T00:00:00Z",
        evalReceiptHmac: "00000000000000000000000000000000",
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces idempotency, optimistic locking, cross-tenant 404, RBAC, rate limit, SSE, audit, and delete", async () => {
    const { handler, tenantA, tenantB, readOnly } = setup(2);
    const unauth = await invoke(handler, { method: "GET", url: F77_API_BASE });
    expect(unauth.status).toBe(401);

    const forbid = await invoke(handler, {
      method: "POST",
      url: F77_API_BASE,
      headers: { authorization: `Bearer ${readOnly.rawKey}` },
      body: {
        idempotencyKey: "f77-forbid",
        suiteName: "forbid",
        taskCount: 10,
        passedTasks: 10,
        durationSeconds: 10,
        frozenClockIso: "2026-06-01T00:00:00Z",
      },
    });
    expect(forbid.status).toBe(403);

    const body = {
      idempotencyKey: "f77-idem-1",
      suiteName: "suite-a",
      taskCount: 50,
      passedTasks: 48,
      durationSeconds: 95,
      frozenClockIso: "2026-06-01T00:00:00Z",
    };
    const r1 = await invoke(handler, {
      method: "POST",
      url: F77_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body,
    });
    expect(r1.status).toBe(201);
    const id = (r1.body.data as Record<string, unknown>).id as string;

    const r2 = await invoke(handler, {
      method: "POST",
      url: F77_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body,
    });
    expect(r2.status).toBe(200);
    expect(r2.body.replayed).toBe(true);

    const r3 = await invoke(handler, {
      method: "POST",
      url: F77_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...body, idempotencyKey: "f77-rl-3" },
    });
    expect(r3.status).toBe(429);

    const cross = await invoke(handler, {
      method: "GET",
      url: `${F77_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(cross.status).toBe(404);

    const p1 = await invoke(handler, {
      method: "PATCH",
      url: `${F77_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "baseline_pinned" },
    });
    expect(p1.status).toBe(200);

    const pStale = await invoke(handler, {
      method: "PATCH",
      url: `${F77_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(pStale.status).toBe(409);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F77_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.raw).toContain("eval_snapshot");

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F77_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.body.valid).toBe(true);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F77_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
  });
});
