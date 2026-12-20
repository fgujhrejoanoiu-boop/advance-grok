import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { json, readBody } from "../../server/harness/http.ts";
import {
  getTenantUsageTotal,
  openBatch7Db,
} from "../../server/prod/batch7-runtime.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { createSandboxedPluginRoute } from "../../server/routes/sandboxed-plugin-marketplace-hook-runtime.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F32_ALIAS_BASE,
  F32_API_BASE,
  F32_FEATURE_ID,
} from "./sandboxed_plugin_marketplace_hook_runtime_schema.ts";

const TEST_SIGNING_SECRET = "kestrel-f32-sandbox-hmac-key-0123456789abcdef";
const SAMPLE_BUNDLE_SHA256 = "a".repeat(64);

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  headersSent: boolean;
  writableEnded: boolean;
  res: ServerResponse;
  jsonBody: () => Record<string, unknown>;
}

function createMockRes(): MockResponse {
  const state = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: "",
    headersSent: false,
    writableEnded: false,
  };
  const res = {
    get statusCode(): number {
      return state.statusCode;
    },
    set statusCode(val: number) {
      state.statusCode = val;
    },
    get headersSent(): boolean {
      return state.headersSent;
    },
    get writableEnded(): boolean {
      return state.writableEnded;
    },
    setHeader(name: string, value: string | number | readonly string[]): void {
      state.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    getHeader(name: string): string | undefined {
      return state.headers[name.toLowerCase()];
    },
    writeHead(status: number, headers?: Record<string, string>): ServerResponse {
      state.statusCode = status;
      state.headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          state.headers[k.toLowerCase()] = v;
        }
      }
      return res;
    },
    end(chunk?: string | Buffer): ServerResponse {
      if (chunk !== undefined) {
        state.body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      state.headersSent = true;
      state.writableEnded = true;
      return res;
    },
  } as unknown as ServerResponse;

  return {
    get statusCode(): number {
      return state.statusCode;
    },
    get headers(): Record<string, string> {
      return state.headers;
    },
    get body(): string {
      return state.body;
    },
    get headersSent(): boolean {
      return state.headersSent;
    },
    get writableEnded(): boolean {
      return state.writableEnded;
    },
    res,
    jsonBody(): Record<string, unknown> {
      return JSON.parse(state.body) as Record<string, unknown>;
    },
  };
}

function createMockReq(
  method: string,
  urlPath: string,
  options?: {
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  },
): IncomingMessage {
  const payload =
    options?.rawBody !== undefined
      ? options.rawBody
      : options?.body !== undefined
        ? JSON.stringify(options.body)
        : "";
  const stream = Readable.from(payload.length > 0 ? [Buffer.from(payload, "utf8")] : []);
  const normalizedHeaders: Record<string, string> = {};
  if (options?.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
  }
  const req = Object.assign(stream, {
    method,
    url: urlPath,
    headers: normalizedHeaders,
    socket: { remoteAddress: "127.0.0.1" },
  });
  return req as unknown as IncomingMessage;
}

async function callRoute(
  handler: ReturnType<typeof createSandboxedPluginRoute>,
  method: string,
  urlPath: string,
  options?: {
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  },
): Promise<{ mock: MockResponse; passed: boolean }> {
  const url = new URL(urlPath, "http://localhost");
  const req = createMockReq(method, urlPath, options);
  const mock = createMockRes();
  const ctx: RouteContext = {
    req,
    res: mock.res,
    url,
    path: url.pathname,
    method,
    auth: {
      mode: "token",
      authenticated: false,
      scopes: [],
    } as unknown as RouteContext["auth"],
    json,
    readBody,
  };
  const out = await handler(ctx);
  return { mock, passed: out === PASS };
}

function setupHarness(rateLimitCapacity = 30) {
  const db = openBatch7Db(":memory:");
  const env = { ADVANCE_GROK_SIGNING_SECRET: TEST_SIGNING_SECRET };
  const route = createSandboxedPluginRoute({ db, env, rateLimitCapacity });
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const headersA = { authorization: `Bearer ${tenantA.rawKey}` };
  const headersB = { authorization: `Bearer ${tenantB.rawKey}` };
  return { db, route, tenantA, tenantB, headersA, headersB };
}

function sampleInstallBody(overrides?: {
  idempotencyKey?: string;
  pluginId?: string;
  pluginVersion?: string;
  capabilities?: string[];
  hookName?: string;
  bundleSha256?: string;
  simulateSandboxDegraded?: boolean;
}) {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey: overrides?.idempotencyKey ?? "idem-plugin-001",
    pluginId: overrides?.pluginId ?? "acme.note-guard",
    pluginVersion: overrides?.pluginVersion ?? "1.2.3",
    capabilities: overrides?.capabilities ?? ["read:events", "write:notes"],
    hookName: overrides?.hookName ?? "onMessage",
    bundleSha256: overrides?.bundleSha256 ?? SAMPLE_BUNDLE_SHA256,
    simulateSandboxDegraded: overrides?.simulateSandboxDegraded,
  };
}

describe("R15-F32 Sandboxed Plugin & Marketplace Hook Runtime", () => {
  it("supports full SQLite CRUD lifecycle (install, list, get, delete)", async () => {
    const { route, headersA } = setupHarness();

    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody(),
    });
    expect(install.mock.statusCode).toBe(201);
    const created = install.mock.jsonBody().extension as Record<string, unknown>;
    expect(created.pluginId).toBe("acme.note-guard");
    expect(created.status).toBe("active");
    expect(created.version).toBe(1);
    const id = String(created.id);

    const list = await callRoute(route, "GET", F32_API_BASE, { headers: headersA });
    expect(list.mock.statusCode).toBe(200);
    expect(list.mock.jsonBody().count).toBe(1);

    const getOne = await callRoute(route, "GET", `${F32_API_BASE}/${id}`, { headers: headersA });
    expect(getOne.mock.statusCode).toBe(200);
    expect((getOne.mock.jsonBody().extension as Record<string, unknown>).id).toBe(id);

    const del = await callRoute(route, "DELETE", `${F32_API_BASE}/${id}`, { headers: headersA });
    expect(del.mock.statusCode).toBe(200);
    expect(del.mock.jsonBody().deleted).toBe(true);

    const afterDel = await callRoute(route, "GET", `${F32_API_BASE}/${id}`, { headers: headersA });
    expect(afterDel.mock.statusCode).toBe(404);
  });

  it("executes hook when requested capabilities are declared in manifest and returns HMAC receipt", async () => {
    const { route, headersA } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({ capabilities: ["read:events", "write:notes"] }),
    });
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    const exec = await callRoute(route, "POST", `${F32_API_BASE}/execute`, {
      headers: headersA,
      body: {
        extensionId: id,
        requestedCapabilities: ["read:events"],
        inputPayload: { message: "  hello sandbox  ", count: 3 },
      },
    });
    expect(exec.mock.statusCode).toBe(200);
    const data = exec.mock.jsonBody();
    expect(data.receiptHmac).toMatch(/^[0-9a-f]{64}$/);
    expect(data.withinSla).toBe(true);
    expect((data.transformedPayload as Record<string, unknown>).sandboxed).toBe(true);
  });

  it("denies undeclared capability with 403 CAPABILITY_DENIED", async () => {
    const { route, headersA } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({ capabilities: ["read:events"] }),
    });
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    const exec = await callRoute(route, "POST", `${F32_API_BASE}/execute`, {
      headers: headersA,
      body: {
        extensionId: id,
        requestedCapabilities: ["http:allowlist"],
        inputPayload: { url: "https://example.com" },
      },
    });
    expect(exec.mock.statusCode).toBe(403);
    expect(exec.mock.jsonBody().code).toBe("CAPABILITY_DENIED");
  });

  it("enforces < 20ms cold-start and hook execution SLA", async () => {
    const { route, headersA } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody(),
    });
    const ext = install.mock.jsonBody().extension as Record<string, unknown>;
    expect(Number(ext.coldStartMs)).toBeLessThan(20);

    const exec = await callRoute(route, "POST", `${F32_API_BASE}/execute`, {
      headers: headersA,
      body: {
        extensionId: String(ext.id),
        requestedCapabilities: ["read:events"],
        inputPayload: { key: "value" },
      },
    });
    expect(exec.mock.statusCode).toBe(200);
    expect(Number(exec.mock.jsonBody().executionMs)).toBeLessThan(20);
    expect(exec.mock.jsonBody().withinSla).toBe(true);
  });

  it("rejects prototype-pollution keys in hook input payload", async () => {
    const { route, headersA } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody(),
    });
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    const rawBody = JSON.stringify({
      extensionId: id,
      requestedCapabilities: ["read:events"],
      inputPayload: {},
    }).replace("{}", '{"__proto__":{"isAdmin":true}}');

    const exec = await callRoute(route, "POST", `${F32_API_BASE}/execute`, {
      headers: headersA,
      rawBody,
    });
    expect(exec.mock.statusCode).toBe(400);
    expect(exec.mock.jsonBody().code).toBe("PROTOTYPE_POLLUTION_REJECTED");
  });

  it("denies hook execution for suspended plugin with 403 CAPABILITY_DENIED", async () => {
    const { route, headersA } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody(),
    });
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    const patch = await callRoute(route, "PATCH", `${F32_API_BASE}/${id}`, {
      headers: headersA,
      body: { expectedVersion: 1, status: "suspended" },
    });
    expect(patch.mock.statusCode).toBe(200);

    const exec = await callRoute(route, "POST", `${F32_API_BASE}/execute`, {
      headers: headersA,
      body: {
        extensionId: id,
        requestedCapabilities: ["read:events"],
        inputPayload: { ok: true },
      },
    });
    expect(exec.mock.statusCode).toBe(403);
    expect(exec.mock.jsonBody().code).toBe("CAPABILITY_DENIED");
  });

  it("enforces optimistic locking and returns 409 on stale version", async () => {
    const { route, headersA } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody(),
    });
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    const firstPatch = await callRoute(route, "PATCH", `${F32_API_BASE}/${id}`, {
      headers: headersA,
      body: { expectedVersion: 1, status: "suspended" },
    });
    expect(firstPatch.mock.statusCode).toBe(200);
    expect((firstPatch.mock.jsonBody().extension as Record<string, unknown>).version).toBe(2);

    const stalePatch = await callRoute(route, "PATCH", `${F32_API_BASE}/${id}`, {
      headers: headersA,
      body: { expectedVersion: 1, status: "revoked" },
    });
    expect(stalePatch.mock.statusCode).toBe(409);
    expect(stalePatch.mock.jsonBody().code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("replays identical idempotency key with 200 and idempotentReplay=true", async () => {
    const { route, headersA } = setupHarness();
    const body = sampleInstallBody({ idempotencyKey: "idem-replay-123" });

    const first = await callRoute(route, "POST", F32_API_BASE, { headers: headersA, body });
    expect(first.mock.statusCode).toBe(201);
    const firstId = String((first.mock.jsonBody().extension as Record<string, unknown>).id);

    const replay = await callRoute(route, "POST", F32_API_BASE, { headers: headersA, body });
    expect(replay.mock.statusCode).toBe(200);
    expect(replay.mock.jsonBody().idempotentReplay).toBe(true);
    expect(String((replay.mock.jsonBody().extension as Record<string, unknown>).id)).toBe(firstId);
  });

  it("returns 409 IDEMPOTENCY_CONFLICT when idempotency key is reused with different payload", async () => {
    const { route, headersA } = setupHarness();
    const first = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({ idempotencyKey: "idem-conflict-123", pluginVersion: "1.0.0" }),
    });
    expect(first.mock.statusCode).toBe(201);

    const conflict = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({ idempotencyKey: "idem-conflict-123", pluginVersion: "2.0.0" }),
    });
    expect(conflict.mock.statusCode).toBe(409);
    expect(conflict.mock.jsonBody().code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("prevents cross-tenant IDOR access with 404", async () => {
    const { route, headersA, headersB } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody(),
    });
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    const crossGet = await callRoute(route, "GET", `${F32_API_BASE}/${id}`, { headers: headersB });
    expect(crossGet.mock.statusCode).toBe(404);

    const crossPatch = await callRoute(route, "PATCH", `${F32_API_BASE}/${id}`, {
      headers: headersB,
      body: { expectedVersion: 1, status: "revoked" },
    });
    expect(crossPatch.mock.statusCode).toBe(404);

    const crossExec = await callRoute(route, "POST", `${F32_API_BASE}/execute`, {
      headers: headersB,
      body: {
        extensionId: id,
        requestedCapabilities: ["read:events"],
        inputPayload: { attempt: "idor" },
      },
    });
    expect(crossExec.mock.statusCode).toBe(404);

    const crossDel = await callRoute(route, "DELETE", `${F32_API_BASE}/${id}`, { headers: headersB });
    expect(crossDel.mock.statusCode).toBe(404);
  });

  it("rejects spoofed x-tenant-id header with 403", async () => {
    const { route, headersA } = setupHarness();
    const res = await callRoute(route, "GET", F32_API_BASE, {
      headers: {
        authorization: headersA.authorization,
        "x-tenant-id": "tenant-evil",
      },
    });
    expect(res.mock.statusCode).toBe(403);
  });

  it("rate-limits excessive requests with 429 and Retry-After header", async () => {
    const { route, headersA } = setupHarness(1);
    const first = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({ idempotencyKey: "idem-rate-1" }),
    });
    expect(first.mock.statusCode).toBe(201);

    const second = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({ idempotencyKey: "idem-rate-2" }),
    });
    expect(second.mock.statusCode).toBe(429);
    expect(second.mock.headers["retry-after"]).toBeDefined();
  });

  it("returns [SES-2] degraded fallback envelope when simulateSandboxDegraded is true", async () => {
    const { route, headersA } = setupHarness();
    const res = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({
        idempotencyKey: "idem-degraded-1",
        simulateSandboxDegraded: true,
      }),
    });
    expect(res.mock.statusCode).toBe(201);
    const payload = res.mock.jsonBody();
    const ext = payload.extension as Record<string, unknown>;
    const env = payload.degradedEnvelope as Record<string, unknown>;
    expect(ext.degradedFallbackUsed).toBe(true);
    expect(ext.status).toBe("suspended");
    expect(env.code).toBe("CORE_F32_PROVIDER_UNAVAILABLE");
    expect(env.degraded_fallback_used).toBe(true);
    expect(env.retryable).toBe(true);
  });

  it("verifies SHA-256 audit chain and detects SQLite tampering", async () => {
    const { db, route, headersA } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({ idempotencyKey: "idem-audit-1" }),
    });
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    const clean = await callRoute(route, "GET", `${F32_API_BASE}/audit/verify`, {
      headers: headersA,
    });
    expect(clean.mock.statusCode).toBe(200);
    expect(clean.mock.jsonBody().valid).toBe(true);
    expect(clean.mock.jsonBody().checkedCount).toBe(1);

    db.prepare(`UPDATE advance_grok_installed_extensions_f32 SET status = 'revoked' WHERE id = ?`).run(id);

    const tampered = await callRoute(route, "GET", `${F32_API_BASE}/audit/verify`, {
      headers: headersA,
    });
    expect(tampered.mock.statusCode).toBe(200);
    expect(tampered.mock.jsonBody().valid).toBe(false);
    expect(tampered.mock.jsonBody().brokenAtId).toBe(id);
  });

  it("streams extension snapshot and audit frames over SSE", async () => {
    const { route, headersA } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({ idempotencyKey: "idem-sse-1" }),
    });
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    const stream = await callRoute(route, "GET", `${F32_API_BASE}/${id}/stream`, {
      headers: headersA,
    });
    expect(stream.mock.statusCode).toBe(200);
    expect(stream.mock.headers["content-type"]).toContain("text/event-stream");
    expect(stream.mock.body).toContain("event: extension.snapshot");
    expect(stream.mock.body).toContain("event: extension.audit");
    expect(stream.mock.body).toContain(`id: ${id}-1`);
  });

  it("preserves immutable usage ledger entries after extension deletion", async () => {
    const { db, route, headersA, tenantA } = setupHarness();
    const install = await callRoute(route, "POST", F32_API_BASE, {
      headers: headersA,
      body: sampleInstallBody({ idempotencyKey: "idem-usage-1" }),
    });
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    await callRoute(route, "DELETE", `${F32_API_BASE}/${id}`, { headers: headersA });

    const total = getTenantUsageTotal(db, tenantA.tenantId, F32_FEATURE_ID);
    expect(total).toBeGreaterThanOrEqual(2);
  });

  it("supports /api/v2/r15-f32 alias base path for health, install, execute, and list", async () => {
    const { route, headersA } = setupHarness();

    const health = await callRoute(route, "GET", `${F32_ALIAS_BASE}/healthz`, {
      headers: headersA,
    });
    expect(health.mock.statusCode).toBe(200);
    expect(health.mock.jsonBody().featureId).toBe(F32_FEATURE_ID);

    const install = await callRoute(route, "POST", F32_ALIAS_BASE, {
      headers: headersA,
      body: sampleInstallBody({ idempotencyKey: "idem-alias-1" }),
    });
    expect(install.mock.statusCode).toBe(201);
    const id = String((install.mock.jsonBody().extension as Record<string, unknown>).id);

    const exec = await callRoute(route, "POST", `${F32_ALIAS_BASE}/execute`, {
      headers: headersA,
      body: {
        extensionId: id,
        requestedCapabilities: ["read:events"],
        inputPayload: { via: "alias" },
      },
    });
    expect(exec.mock.statusCode).toBe(200);

    const list = await callRoute(route, "GET", F32_ALIAS_BASE, { headers: headersA });
    expect(list.mock.statusCode).toBe(200);
    expect(list.mock.jsonBody().count).toBe(1);
  });
});
