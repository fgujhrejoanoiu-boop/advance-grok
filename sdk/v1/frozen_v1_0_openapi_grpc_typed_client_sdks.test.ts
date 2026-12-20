import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getTenantUsageTotal, openBatch4Db } from "../../server/prod/batch4-runtime.ts";
import { createFrozenSdkContractRoute } from "../../server/routes/frozen-v1-0-openapi-grpc-typed-client-sdks.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F16_ALIAS_BASE, F16_API_BASE, F16_FEATURE_ID } from "./frozen_v1_0_openapi_grpc_typed_client_sdks_schema.ts";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string;
}

async function invokeRoute(
  handler: ReturnType<typeof createFrozenSdkContractRoute>,
  opts: {
    method: string;
    pathname: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; response: MockResponse }> {
  const response: MockResponse = { statusCode: 0, headers: {}, body: null, rawBody: "" };
  const req = { headers: opts.headers ?? {} } as unknown as IncomingMessage;
  const res = {
    statusCode: 200,
    setHeader(k: string, v: string) { response.headers[k.toLowerCase()] = v; },
    writeHead(code: number, headers?: Record<string, string>) {
      response.statusCode = code;
      if (headers) {
        Object.assign(response.headers, headers);
      }
    },
    write(chunk: string) {
      response.rawBody += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) {
        response.rawBody += chunk;
      }
      if (response.statusCode === 0) {
        response.statusCode = (res as { statusCode: number }).statusCode || 200;
      }
    },
  } as unknown as ServerResponse;

  const ctx = {
    req,
    res,
    url: new URL(`http://127.0.0.1${opts.pathname}`),
    pathname: opts.pathname.split("?")[0]!,
    method: opts.method,
    readBody: async () => JSON.stringify(opts.body ?? {}),
    json: (_r: ServerResponse, status: number, payload: unknown) => {
      response.statusCode = status;
      response.body = payload;
    },
  } as unknown as RouteContext;

  const out = await handler(ctx);
  return { passed: out === PASS, response };
}

describe("R15-F16 Frozen v1.0 OpenAPI/gRPC & Typed Client SDKs", () => {
  let db: DatabaseSync;
  let route: ReturnType<typeof createFrozenSdkContractRoute>;
  let keyTenantA: string;
  let keyTenantB: string;

  beforeEach(() => {
    db = openBatch4Db(":memory:");
    route = createFrozenSdkContractRoute({ db, rateLimitCapacity: 25 });
    keyTenantA = provisionApiKey(db, {
      tenantId: "tenant_alpha",
      actorId: "actor_alpha",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    keyTenantB = provisionApiKey(db, {
      tenantId: "tenant_beta",
      actorId: "actor_beta",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("issues an API key grant, persists in SQLite, verifies key in <15ms SLA, and supports CRUD", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      pathname: F16_API_BASE,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f16-idem-0001",
        label: "CI SDK Key",
        scopes: ["r15:read", "sdk:codegen"],
        contractVersion: "v1.0.0",
        ttlDays: 30,
        sdkTargets: ["typescript", "grpc-proto"],
      },
    });
    expect(createRes.passed).toBe(false);
    expect(createRes.response.statusCode).toBe(201);
    const created = createRes.response.body as {
      id: string;
      issuedRawKey: string;
      sdkArtifacts: { openapiDigest: string };
      version: number;
    };
    expect(created.issuedRawKey.startsWith("agk_v1_")).toBe(true);
    expect(created.sdkArtifacts.openapiDigest).toHaveLength(64);
    expect(created.version).toBe(1);

    // Verify issued key within < 15ms SLA
    const verifyRes = await invokeRoute(route, {
      method: "POST",
      pathname: `${F16_API_BASE}/verify-key`,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: { rawApiKey: created.issuedRawKey, requiredScope: "sdk:codegen" },
    });
    expect(verifyRes.response.statusCode).toBe(200);
    const verified = verifyRes.response.body as { valid: boolean; withinSla15Ms: boolean };
    expect(verified.valid).toBe(true);
    expect(verified.withinSla15Ms).toBe(true);

    // Missing scope returns 401
    const badScope = await invokeRoute(route, {
      method: "POST",
      pathname: `${F16_API_BASE}/verify-key`,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: { rawApiKey: created.issuedRawKey, requiredScope: "grpc:invoke" },
    });
    expect(badScope.response.statusCode).toBe(401);
  });

  it("serves frozen OpenAPI 3.1 + proto3 + typed SDK spec and backward compatibility checks", async () => {
    const specRes = await invokeRoute(route, {
      method: "GET",
      pathname: `${F16_API_BASE}/spec`,
      headers: { authorization: `Bearer ${keyTenantA}` },
    });
    expect(specRes.response.statusCode).toBe(200);
    const spec = specRes.response.body as {
      openapi: string;
      paths: Record<string, unknown>;
      grpcProto3: string;
      typedSdkSnippet: string;
    };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.grpcProto3).toContain("service AdvanceGrokControlPlane");
    expect(spec.typedSdkSnippet).toContain("AdvanceGrokV1Client");

    const compatFail = await invokeRoute(route, {
      method: "POST",
      pathname: `${F16_API_BASE}/compatibility`,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: { proposedPaths: ["/only-one"], proposedFields: ["id"] },
    });
    expect(compatFail.response.statusCode).toBe(200);
    expect((compatFail.response.body as { compatible: boolean }).compatible).toBe(false);
  });

  it("enforces idempotency replay (200) and payload mismatch conflict (409)", async () => {
    const payload = {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "f16-idem-replay",
      label: "Replay Key",
      scopes: ["r15:read"],
    };
    const first = await invokeRoute(route, {
      method: "POST",
      pathname: F16_API_BASE,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: payload,
    });
    expect(first.response.statusCode).toBe(201);

    const replay = await invokeRoute(route, {
      method: "POST",
      pathname: F16_API_BASE,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: payload,
    });
    expect(replay.response.statusCode).toBe(200);
    expect((replay.response.body as { id: string }).id).toBe(
      (first.response.body as { id: string }).id,
    );

    const conflict = await invokeRoute(route, {
      method: "POST",
      pathname: F16_API_BASE,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: { ...payload, label: "Mutated Label" },
    });
    expect(conflict.response.statusCode).toBe(409);
  });

  it("enforces optimistic locking (409), cross-tenant IDOR isolation (404), and spoofed header rejection (403)", async () => {
    const spoofed = await invokeRoute(route, {
      method: "GET",
      pathname: F16_API_BASE,
      headers: { authorization: `Bearer ${keyTenantA}`, "x-tenant-id": "tenant_beta" },
    });
    expect(spoofed.response.statusCode).toBe(403);

    const created = await invokeRoute(route, {
      method: "POST",
      pathname: F16_API_BASE,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f16-idem-idor",
        label: "Tenant A Only",
        scopes: ["r15:read"],
      },
    });
    const id = (created.response.body as { id: string }).id;

    // Cross-tenant GET returns 404
    const idor = await invokeRoute(route, {
      method: "GET",
      pathname: `${F16_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyTenantB}` },
    });
    expect(idor.response.statusCode).toBe(404);

    // Valid PATCH advances version to 2
    const patchOk = await invokeRoute(route, {
      method: "PATCH",
      pathname: `${F16_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: { expectedVersion: 1, status: "rotated" },
    });
    expect(patchOk.response.statusCode).toBe(200);
    expect((patchOk.response.body as { version: number }).version).toBe(2);

    // Stale version returns 409
    const patchStale = await invokeRoute(route, {
      method: "PATCH",
      pathname: `${F16_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: { expectedVersion: 1, status: "revoked" },
    });
    expect(patchStale.response.statusCode).toBe(409);
  });

  it("supports SES-2 fallback, audit tamper detection, SSE streaming, immutable usage after DELETE, rate limiting (429), and alias", async () => {
    // Alias route + degraded fallback
    const degraded = await invokeRoute(route, {
      method: "POST",
      pathname: F16_ALIAS_BASE,
      headers: { authorization: `Bearer ${keyTenantA}` },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f16-idem-degraded",
        label: "Offline Codegen",
        scopes: ["r15:read"],
        simulateCodegenDegraded: true,
      },
    });
    expect(degraded.response.statusCode).toBe(201);
    const dto = degraded.response.body as {
      id: string;
      degradedFallbackUsed: boolean;
      fallbackEnvelope: { code: string } | null;
    };
    expect(dto.degradedFallbackUsed).toBe(true);
    expect(dto.fallbackEnvelope?.code).toBe("OWN16_PROVIDER_UNAVAILABLE");

    // SSE Stream
    const sse = await invokeRoute(route, {
      method: "GET",
      pathname: `${F16_ALIAS_BASE}/${dto.id}/stream`,
      headers: { authorization: `Bearer ${keyTenantA}` },
    });
    expect(sse.response.statusCode).toBe(200);
    expect(sse.response.rawBody).toContain("spec_frozen");

    // Audit chain valid before tamper, invalid after tamper
    const auditOk = await invokeRoute(route, {
      method: "GET",
      pathname: `${F16_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyTenantA}` },
    });
    expect((auditOk.response.body as { valid: boolean }).valid).toBe(true);

    db.prepare(`UPDATE advance_grok_api_key_grants_f16 SET status = 'revoked' WHERE id = ?`).run(dto.id);
    const auditTampered = await invokeRoute(route, {
      method: "GET",
      pathname: `${F16_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyTenantA}` },
    });
    expect((auditTampered.response.body as { valid: boolean }).valid).toBe(false);

    // DELETE keeps immutable usage ledger intact
    const del = await invokeRoute(route, {
      method: "DELETE",
      pathname: `${F16_API_BASE}/${dto.id}`,
      headers: { authorization: `Bearer ${keyTenantA}` },
    });
    expect(del.response.statusCode).toBe(200);
    expect(getTenantUsageTotal(db, "tenant_alpha", F16_FEATURE_ID)).toBeGreaterThanOrEqual(1);

    // Rate limiting 429
    const tightRoute = createFrozenSdkContractRoute({ db, rateLimitCapacity: 1 });
    await invokeRoute(tightRoute, {
      method: "POST",
      pathname: F16_API_BASE,
      headers: { authorization: `Bearer ${keyTenantB}` },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f16-rl-1",
        label: "RL 1",
        scopes: ["r15:read"],
      },
    });
    const rl2 = await invokeRoute(tightRoute, {
      method: "POST",
      pathname: F16_API_BASE,
      headers: { authorization: `Bearer ${keyTenantB}` },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f16-rl-2",
        label: "RL 2",
        scopes: ["r15:read"],
      },
    });
    expect(rl2.response.statusCode).toBe(429);
  });
});
