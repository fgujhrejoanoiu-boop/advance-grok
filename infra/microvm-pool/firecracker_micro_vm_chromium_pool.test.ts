import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch9Db,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch9-runtime.ts";
import { createMicroVmPoolRoute } from "../../server/routes/firecracker-micro-vm-chromium-pool.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F44_ALIAS_BASE,
  F44_API_BASE,
  F44_FEATURE_ID,
} from "./firecracker_micro_vm_chromium_pool_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f44-microvm-hmac-key-0123456789abcdef",
  ADVANCE_GROK_ENCRYPTION_KEY: "kestrel-f44-microvm-encryption-key-0123456789abcdef",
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

function samplePayload(idempotencyKey = "f44-key-001", overrides?: Record<string, unknown>) {
  const base: Record<string, unknown> = {
    schemaVersion: "internal.core.v1",
    idempotencyKey,
    snapshotId: "snap-chromium-130-finserv-01",
    isolationProfile: "finserv_strict",
    vcpuCount: 2,
    memoryMib: 1024,
    cowMemoryPool: true,
    measuredWakeMs: 210,
  };
  if (overrides) {
    Object.assign(base, overrides);
  }
  return base;
}

describe("R15-F44 Firecracker Micro-VM Chromium Pool", () => {
  let db: ReturnType<typeof openBatch9Db>;
  let route: ReturnType<typeof createMicroVmPoolRoute>;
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
    route = createMicroVmPoolRoute({ db, env: TEST_ENV, rateLimitCapacity: 10 });
  });

  afterEach(() => {
    db.close();
  });

  it("returns PASS for unmatched paths and serves health/healthz", async () => {
    const unmatched = makeCtx("GET", "/api/v2/other-feature");
    expect(await route(unmatched.ctx)).toBe(PASS);

    const health = makeCtx("GET", `${F44_API_BASE}/health`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(health.ctx);
    expect(health.res.status).toBe(200);
    expect((health.res.body as { data: { featureId: string } }).data.featureId).toBe(F44_FEATURE_ID);

    const healthz = makeCtx("GET", `${F44_API_BASE}/healthz`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(healthz.ctx);
    expect(healthz.res.status).toBe(200);
  });

  it("creates a micro-VM lease with kernel isolation flags and CoW memory pool", async () => {
    const create = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-create-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const body = create.res.body as {
      ok: boolean;
      replayed: boolean;
      data: {
        id: string;
        snapshotId: string;
        isolationProfile: string;
        wakeLatencyMs: number;
        cdpEndpointHmac: string;
        status: string;
        version: number;
        result: {
          cdpWsUrl: string;
          cowMemoryPool: boolean;
          cowSnapshotPoolEnabled: boolean;
          wakeSlaMet: boolean;
          kernelIsolation: {
            seccomp: boolean;
            jailerUid: number;
            isolatedNetNs: string;
          };
        };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.replayed).toBe(false);
    expect(body.data.status).toBe("leased");
    expect(body.data.version).toBe(1);
    expect(body.data.wakeLatencyMs).toBe(210);
    expect(body.data.result.wakeSlaMet).toBe(true);
    expect(body.data.result.cowMemoryPool).toBe(true);
    expect(body.data.result.cowSnapshotPoolEnabled).toBe(true);
    expect(body.data.result.cdpWsUrl).toBe(`wss://cdp.microvm.internal/v1/${body.data.id}`);
    expect(body.data.result.kernelIsolation.seccomp).toBe(true);
    expect(body.data.result.kernelIsolation.jailerUid).toBe(12001);
    expect(body.data.result.kernelIsolation.isolatedNetNs).toMatch(/^fc-netns-[0-9a-f]{12}$/);
  });

  it("rejects leases violating the < 450ms Firecracker snapshot wake SLA with 400", async () => {
    const slow = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-slow-wake", { measuredWakeMs: 450 }),
    });
    await route(slow.ctx);
    expect(slow.res.status).toBe(400);
    expect((slow.res.body as { error: string }).error).toBe("MICROVM_WAKE_SLA_EXCEEDED");
  });

  it("supports GET, LIST, PATCH lifecycle updates and DELETE", async () => {
    const created = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-crud-001"),
    });
    await route(created.ctx);
    const id = (created.res.body as { data: { id: string } }).data.id;

    const fetched = makeCtx("GET", `${F44_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(fetched.ctx);
    expect(fetched.res.status).toBe(200);
    expect((fetched.res.body as { data: { id: string } }).data.id).toBe(id);

    const listed = makeCtx("GET", `${F44_API_BASE}?limit=10`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(listed.ctx);
    expect(listed.res.status).toBe(200);
    expect((listed.res.body as { data: unknown[] }).data.length).toBe(1);

    const patched = makeCtx("PATCH", `${F44_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "hibernated" },
    });
    await route(patched.ctx);
    expect(patched.res.status).toBe(200);
    expect((patched.res.body as { data: { status: string; version: number } }).data.status).toBe("hibernated");
    expect((patched.res.body as { data: { version: number } }).data.version).toBe(2);

    const deleted = makeCtx("DELETE", `${F44_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(deleted.ctx);
    expect(deleted.res.status).toBe(200);
    expect((deleted.res.body as { deletedId: string }).deletedId).toBe(id);
  });

  it("verifies valid HMAC-SHA256 CDP endpoints (200) and rejects tampered/cross-tenant HMACs (401)", async () => {
    const created = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-cdp-001"),
    });
    await route(created.ctx);
    const data = (created.res.body as {
      data: { snapshotId: string; cdpEndpointHmac: string; result: { cdpWsUrl: string } };
    }).data;

    const valid = makeCtx("POST", `${F44_API_BASE}/cdp/verify`, {
      headers: { authorization: `Bearer ${tenantAReadOnlyKey}` },
      body: {
        snapshotId: data.snapshotId,
        cdpWsUrl: data.result.cdpWsUrl,
        cdpEndpointHmac: data.cdpEndpointHmac,
      },
    });
    await route(valid.ctx);
    expect(valid.res.status).toBe(200);
    expect((valid.res.body as { valid: boolean }).valid).toBe(true);

    const crossTenant = makeCtx("POST", `${F44_API_BASE}/cdp/verify`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
      body: {
        snapshotId: data.snapshotId,
        cdpWsUrl: data.result.cdpWsUrl,
        cdpEndpointHmac: data.cdpEndpointHmac,
      },
    });
    await route(crossTenant.ctx);
    expect(crossTenant.res.status).toBe(401);
    expect((crossTenant.res.body as { error: string }).error).toBe("INVALID_CDP_ENDPOINT_HMAC");
  });

  it("replays identical idempotency keys (200) and conflicts on mismatched payloads (409)", async () => {
    const first = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-idem-001"),
    });
    await route(first.ctx);
    expect(first.res.status).toBe(201);

    const replay = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-idem-001"),
    });
    await route(replay.ctx);
    expect(replay.res.status).toBe(200);
    expect((replay.res.body as { replayed: boolean }).replayed).toBe(true);

    const conflict = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-idem-001", { vcpuCount: 4 }),
    });
    await route(conflict.ctx);
    expect(conflict.res.status).toBe(409);
    expect((conflict.res.body as { error: string }).error).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("enforces optimistic locking (409) on stale PATCH expectedVersion", async () => {
    const created = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-lock-001"),
    });
    await route(created.ctx);
    const id = (created.res.body as { data: { id: string } }).data.id;

    const okPatch = makeCtx("PATCH", `${F44_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "hibernated" },
    });
    await route(okPatch.ctx);
    expect(okPatch.res.status).toBe(200);

    const stalePatch = makeCtx("PATCH", `${F44_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "terminated" },
    });
    await route(stalePatch.ctx);
    expect(stalePatch.res.status).toBe(409);
    expect((stalePatch.res.body as { error: string }).error).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("prevents cross-tenant IDOR reads, updates, and deletes with 404", async () => {
    const created = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-idor-001"),
    });
    await route(created.ctx);
    const id = (created.res.body as { data: { id: string } }).data.id;

    const getOther = makeCtx("GET", `${F44_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(getOther.ctx);
    expect(getOther.res.status).toBe(404);

    const patchOther = makeCtx("PATCH", `${F44_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
      body: { expectedVersion: 1, status: "terminated" },
    });
    await route(patchOther.ctx);
    expect(patchOther.res.status).toBe(404);

    const delOther = makeCtx("DELETE", `${F44_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(delOther.ctx);
    expect(delOther.res.status).toBe(404);
  });

  it("rejects spoofed x-tenant-id header (403) and missing write permission (403)", async () => {
    const spoofed = makeCtx("GET", F44_API_BASE, {
      headers: {
        authorization: `Bearer ${tenantAKey}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    await route(spoofed.ctx);
    expect(spoofed.res.status).toBe(403);

    const forbidden = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAReadOnlyKey}` },
      body: samplePayload("f44-readonly-001"),
    });
    await route(forbidden.ctx);
    expect(forbidden.res.status).toBe(403);
  });

  it("enforces per-tenant token bucket rate limiting with 429", async () => {
    const limitedRoute = createMicroVmPoolRoute({ db, env: TEST_ENV, rateLimitCapacity: 1 });
    const first = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-rl-001"),
    });
    await limitedRoute(first.ctx);
    expect(first.res.status).toBe(201);

    const second = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-rl-002"),
    });
    await limitedRoute(second.ctx);
    expect(second.res.status).toBe(429);
    expect((second.res.body as { error: string }).error).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("returns SES-2 503 degraded fallback when pool is exhausted", async () => {
    const exhausted = makeCtx("POST", F44_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-exhausted-001", { simulatePoolExhausted: true }),
    });
    await route(exhausted.ctx);
    expect(exhausted.res.status).toBe(503);
    const body = exhausted.res.body as { ok: boolean; error: string; ses2: Ses2ErrorEnvelope };
    expect(body.ok).toBe(false);
    expect(body.ses2.degraded_fallback_used).toBe(true);
    expect(body.ses2.retryable).toBe(true);
  });

  it("streams SSE events, verifies SHA-256 audit chain, preserves immutable usage after DELETE, and supports alias base", async () => {
    const created = makeCtx("POST", F44_ALIAS_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f44-alias-001", { vcpuCount: 4 }),
    });
    await route(created.ctx);
    expect(created.res.status).toBe(201);
    const id = (created.res.body as { data: { id: string } }).data.id;

    const sse = makeCtx("GET", `${F44_ALIAS_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(sse.ctx);
    expect(sse.res.headers["content-type"]).toContain("text/event-stream");
    expect(sse.res.raw).toContain("microvm.lease_ready");

    const audit = makeCtx("GET", `${F44_ALIAS_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(audit.ctx);
    expect(audit.res.status).toBe(200);
    expect((audit.res.body as { data: { valid: boolean; count: number } }).data).toEqual({
      valid: true,
      count: 1,
      brokenAtId: null,
    });

    const del = makeCtx("DELETE", `${F44_ALIAS_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(del.ctx);
    expect(del.res.status).toBe(200);

    expect(getTenantUsageTotal(db, "tenant-alpha", F44_FEATURE_ID)).toBe(4);
  });
});
