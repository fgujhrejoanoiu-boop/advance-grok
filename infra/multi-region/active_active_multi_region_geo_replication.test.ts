import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch8Db,
} from "../../server/prod/batch8-runtime.ts";
import { createGeoReplicationRoute } from "../../server/routes/active-active-multi-region-geo-replication.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F36_ALIAS_BASE,
  F36_API_BASE,
  F36_FEATURE_ID,
} from "./active_active_multi_region_geo_replication_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f36-geo-hmac-signing-key-0123456789abcdef",
  ADVANCE_GROK_ENCRYPTION_KEY: "kestrel-f36-geo-encryption-key-0123456789abcdef",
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

function samplePayload(idempotencyKey = "f36-key-001", overrides?: Record<string, unknown>) {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey,
    homeRegion: "us-east-1",
    replicaRegions: ["us-west-2", "eu-central-1"],
    conflictPolicy: "lww_hlc",
    dataResidencyStrict: false,
    ...overrides,
  };
}

describe("R15-F36 Active-Active Multi-Region Geo-Replication", () => {
  let db: ReturnType<typeof openBatch8Db>;
  let route: ReturnType<typeof createGeoReplicationRoute>;
  let tenantAKey: string;
  let tenantAReadOnlyKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch8Db();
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
    route = createGeoReplicationRoute({ db, env: TEST_ENV, rateLimitCapacity: 10 });
  });

  afterEach(() => {
    db.close();
  });

  it("returns PASS for unmatched paths", async () => {
    const { ctx } = makeCtx("GET", "/api/v2/unrelated");
    expect(await route(ctx)).toBe(PASS);
  });

  it("rejects unauthenticated requests with 401 and spoofed x-tenant-id with 403", async () => {
    const unauth = makeCtx("GET", `${F36_API_BASE}/health`);
    await route(unauth.ctx);
    expect(unauth.res.status).toBe(401);

    const spoofed = makeCtx("GET", `${F36_API_BASE}/health`, {
      headers: {
        authorization: `Bearer ${tenantAKey}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    await route(spoofed.ctx);
    expect(spoofed.res.status).toBe(403);
  });

  it("enforces RBAC read-only restriction on POST", async () => {
    const { ctx, res } = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAReadOnlyKey}` },
      body: samplePayload("f36-rbac-001"),
    });
    await route(ctx);
    expect(res.status).toBe(403);
  });

  it("configures multi-region topology, verifies HMAC signature, and meets <80ms edge TTFB SLA", async () => {
    const create = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-create-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const body = create.res.body as {
      ok: boolean;
      data: {
        id: string;
        homeRegion: string;
        activeRegions: string[];
        edgeTtfbMs: number;
        replicationSignatureHmac: string;
        result: { ttfbSlaMet: boolean; routingTable: Array<{ region: string }> };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.edgeTtfbMs).toBeLessThan(80);
    expect(body.data.result.ttfbSlaMet).toBe(true);
    expect(body.data.result.routingTable.length).toBe(3);

    const verifyOk = makeCtx("POST", `${F36_API_BASE}/signature/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        homeRegion: body.data.homeRegion,
        activeRegions: body.data.activeRegions,
        replicationSignatureHmac: body.data.replicationSignatureHmac,
      },
    });
    await route(verifyOk.ctx);
    expect(verifyOk.res.status).toBe(200);

    const verifyBad = makeCtx("POST", `${F36_API_BASE}/signature/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        homeRegion: body.data.homeRegion,
        activeRegions: body.data.activeRegions,
        replicationSignatureHmac: "0".repeat(64),
      },
    });
    await route(verifyBad.ctx);
    expect(verifyBad.res.status).toBe(401);
  });

  it("enforces strict EU data residency and <80ms TTFB SLA guard", async () => {
    const residencyViolation = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-eu-violation", {
        homeRegion: "eu-central-1",
        replicaRegions: ["us-east-1"],
        dataResidencyStrict: true,
      }),
    });
    await route(residencyViolation.ctx);
    expect(residencyViolation.res.status).toBe(400);
    expect((residencyViolation.res.body as { error: string }).error).toBe(
      "DATA_RESIDENCY_POLICY_VIOLATION_CROSS_BORDER_REPLICA",
    );

    const slowTtfb = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-ttfb-violation", {
        edgePopLatenciesMs: { "us-east-1": 120 },
      }),
    });
    await route(slowTtfb.ctx);
    expect(slowTtfb.res.status).toBe(400);
    expect((slowTtfb.res.body as { error: string }).error).toBe("GEO_DNS_TTFB_SLA_EXCEEDED");
  });

  it("supports idempotency replay (200) and rejects payload mismatch with 409", async () => {
    const first = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-idem-001"),
    });
    await route(first.ctx);
    expect(first.res.status).toBe(201);

    const replay = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-idem-001"),
    });
    await route(replay.ctx);
    expect(replay.res.status).toBe(200);
    expect((replay.res.body as { replayed: boolean }).replayed).toBe(true);

    const conflict = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-idem-001", { conflictPolicy: "crdt_merge" }),
    });
    await route(conflict.ctx);
    expect(conflict.res.status).toBe(409);
  });

  it("enforces optimistic locking (409) and cross-tenant IDOR isolation (404)", async () => {
    const create = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-lock-001"),
    });
    await route(create.ctx);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const patchOk = makeCtx("PATCH", `${F36_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "failover_active" },
    });
    await route(patchOk.ctx);
    expect(patchOk.res.status).toBe(200);
    expect((patchOk.res.body as { data: { version: number } }).data.version).toBe(2);

    const patchStale = makeCtx("PATCH", `${F36_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "draining" },
    });
    await route(patchStale.ctx);
    expect(patchStale.res.status).toBe(409);

    const idorRead = makeCtx("GET", `${F36_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(idorRead.ctx);
    expect(idorRead.res.status).toBe(404);

    const idorDelete = makeCtx("DELETE", `${F36_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(idorDelete.ctx);
    expect(idorDelete.res.status).toBe(404);
  });

  it("verifies immutable audit chain, SSE stream, alias /api/v2/r15-f36, and immutable usage after DELETE", async () => {
    const create = makeCtx("POST", F36_ALIAS_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-alias-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const sse = makeCtx("GET", `${F36_ALIAS_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(sse.ctx);
    expect(sse.res.status).toBe(200);
    expect(sse.res.raw).toContain("event: geo.topology_active");

    const audit = makeCtx("GET", `${F36_ALIAS_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(audit.ctx);
    expect(audit.res.status).toBe(200);
    expect((audit.res.body as { data: { valid: boolean; count: number } }).data.valid).toBe(true);

    const del = makeCtx("DELETE", `${F36_ALIAS_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(del.ctx);
    expect(del.res.status).toBe(200);

    expect(getTenantUsageTotal(db, "tenant-alpha", F36_FEATURE_ID)).toBeGreaterThan(0);
  });

  it("returns 503 with SES-2 degraded envelope on region outage and 429 on rate limit exhaustion", async () => {
    const degraded = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-degraded-001", { simulateRegionDegraded: true }),
    });
    await route(degraded.ctx);
    expect(degraded.res.status).toBe(503);
    expect(
      (degraded.res.body as { ses2: { degraded_fallback_used: boolean } }).ses2
        .degraded_fallback_used,
    ).toBe(true);

    const tightRoute = createGeoReplicationRoute({ db, env: TEST_ENV, rateLimitCapacity: 1 });
    const first = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-rl-1"),
    });
    await tightRoute(first.ctx);
    expect(first.res.status).toBe(201);

    const second = makeCtx("POST", F36_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f36-rl-2"),
    });
    await tightRoute(second.ctx);
    expect(second.res.status).toBe(429);
  });
});
