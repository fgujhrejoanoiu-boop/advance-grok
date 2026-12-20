import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch7Db,
} from "../../server/prod/batch7-runtime.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { createSovereignDeploymentRoute } from "../../server/routes/air-gapped-sovereign-docker-helm-bundle.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import {
  F31_ALIAS_BASE,
  F31_API_BASE,
  F31_FEATURE_ID,
} from "./air_gapped_sovereign_docker_helm_bundle_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-sovereign-hmac-key-0123456789abcdef",
  ADVANCE_GROK_ENCRYPTION_KEY: "kestrel-sovereign-enc-key-0123456789abcdef",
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

function samplePayload(idempotencyKey = "f31-key-001", overrides?: Record<string, unknown>) {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey,
    releaseTag: "v2.4.0-sovereign",
    clusterProfile: "eks-airgap",
    internalRegistryHost: "registry.internal.corp",
    egressBlocked: true,
    replicas: 3,
    images: [
      {
        name: "control-plane",
        repository: "advance-grok/control-plane",
        digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
      {
        name: "worker-pool",
        repository: "advance-grok/worker-pool",
        digest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
    ],
    ...overrides,
  };
}

describe("R15-F31 Air-Gapped Sovereign Docker/Helm Bundle", () => {
  let db: ReturnType<typeof openBatch7Db>;
  let route: ReturnType<typeof createSovereignDeploymentRoute>;
  let tenantAKey: string;
  let tenantAReadOnlyKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch7Db();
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
    route = createSovereignDeploymentRoute({ db, env: TEST_ENV, rateLimitCapacity: 10 });
  });

  afterEach(() => {
    db.close();
  });

  it("returns PASS for unmatched paths", async () => {
    const { ctx } = makeCtx("GET", "/api/v2/unrelated");
    expect(await route(ctx)).toBe(PASS);
  });

  it("rejects unauthenticated requests with 401 and spoofed x-tenant-id with 403", async () => {
    const unauth = makeCtx("GET", `${F31_API_BASE}/health`);
    await route(unauth.ctx);
    expect(unauth.res.status).toBe(401);

    const spoofed = makeCtx("GET", `${F31_API_BASE}/health`, {
      headers: {
        authorization: `Bearer ${tenantAKey}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    await route(spoofed.ctx);
    expect(spoofed.res.status).toBe(403);
  });

  it("enforces RBAC read-only restriction on POST", async () => {
    const { ctx, res } = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAReadOnlyKey}` },
      body: samplePayload("f31-rbac-001"),
    });
    await route(ctx);
    expect(res.status).toBe(403);
  });

  it("reconciles air-gapped bundle, verifies HMAC attestation, and meets <90s boot SLA", async () => {
    const create = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-create-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const body = create.res.body as {
      ok: boolean;
      data: {
        id: string;
        releaseTag: string;
        manifestSha256: string;
        attestationHmac: string;
        bootEstimateSec: number;
        result: { helmValuesYaml: string; coldBootSlaMet: boolean };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.bootEstimateSec).toBeLessThan(90);
    expect(body.data.result.coldBootSlaMet).toBe(true);
    expect(body.data.result.helmValuesYaml).toContain("registry.internal.corp");

    const verifyOk = makeCtx("POST", `${F31_API_BASE}/attestation/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        releaseTag: body.data.releaseTag,
        manifestSha256: body.data.manifestSha256,
        attestationHmac: body.data.attestationHmac,
      },
    });
    await route(verifyOk.ctx);
    expect(verifyOk.res.status).toBe(200);

    const verifyBad = makeCtx("POST", `${F31_API_BASE}/attestation/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        releaseTag: body.data.releaseTag,
        manifestSha256: body.data.manifestSha256,
        attestationHmac: "0".repeat(64),
      },
    });
    await route(verifyBad.ctx);
    expect(verifyBad.res.status).toBe(401);
  });

  it("blocks external public registries or :latest tags under air-gap policy", async () => {
    const { ctx, res } = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-airgap-violation", {
        images: [
          {
            name: "rogue",
            repository: "docker.io/library/nginx",
            digest: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
          },
        ],
      }),
    });
    await route(ctx);
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe(
      "AIRGAP_POLICY_VIOLATION_EXTERNAL_OR_UNPINNED_IMAGE",
    );
  });

  it("supports idempotency replay (200) and rejects payload mismatch with 409", async () => {
    const first = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-idem-001"),
    });
    await route(first.ctx);
    expect(first.res.status).toBe(201);

    const replay = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-idem-001"),
    });
    await route(replay.ctx);
    expect(replay.res.status).toBe(200);
    expect((replay.res.body as { replayed: boolean }).replayed).toBe(true);

    const conflict = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-idem-001", { replicas: 5 }),
    });
    await route(conflict.ctx);
    expect(conflict.res.status).toBe(409);
  });

  it("enforces optimistic locking (409 on stale version) and cross-tenant IDOR isolation (404)", async () => {
    const create = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-lock-001"),
    });
    await route(create.ctx);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const patchOk = makeCtx("PATCH", `${F31_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "rolled_back" },
    });
    await route(patchOk.ctx);
    expect(patchOk.res.status).toBe(200);
    expect((patchOk.res.body as { data: { version: number } }).data.version).toBe(2);

    const patchStale = makeCtx("PATCH", `${F31_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "rolled_back" },
    });
    await route(patchStale.ctx);
    expect(patchStale.res.status).toBe(409);

    const idorRead = makeCtx("GET", `${F31_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(idorRead.ctx);
    expect(idorRead.res.status).toBe(404);

    const idorDelete = makeCtx("DELETE", `${F31_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(idorDelete.ctx);
    expect(idorDelete.res.status).toBe(404);
  });

  it("verifies immutable audit chain, SSE stream, alias /api/v2/r15-f31, and immutable usage after DELETE", async () => {
    const create = makeCtx("POST", F31_ALIAS_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-alias-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const sse = makeCtx("GET", `${F31_ALIAS_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(sse.ctx);
    expect(sse.res.status).toBe(200);
    expect(sse.res.raw).toContain("event: sovereign.reconciled");

    const audit = makeCtx("GET", `${F31_ALIAS_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(audit.ctx);
    expect(audit.res.status).toBe(200);
    expect((audit.res.body as { data: { valid: boolean; count: number } }).data.valid).toBe(true);

    const del = makeCtx("DELETE", `${F31_ALIAS_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(del.ctx);
    expect(del.res.status).toBe(200);

    expect(getTenantUsageTotal(db, "tenant-alpha", F31_FEATURE_ID)).toBeGreaterThan(0);
  });

  it("returns 503 with SES-2 degraded envelope on registry outage and 429 on rate limit exhaustion", async () => {
    const degraded = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-degraded-001", { simulateRegistryDegraded: true }),
    });
    await route(degraded.ctx);
    expect(degraded.res.status).toBe(503);
    expect(
      (degraded.res.body as { ses2: { degraded_fallback_used: boolean } }).ses2.degraded_fallback_used,
    ).toBe(true);

    const tightRoute = createSovereignDeploymentRoute({ db, env: TEST_ENV, rateLimitCapacity: 1 });
    const first = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-rl-1"),
    });
    await tightRoute(first.ctx);
    expect(first.res.status).toBe(201);

    const second = makeCtx("POST", F31_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f31-rl-2"),
    });
    await tightRoute(second.ctx);
    expect(second.res.status).toBe(429);
  });
});
