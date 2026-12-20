import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch3Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch3-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createTypedMcpContractRoute } from "../../server/routes/typed-mcp-server-tool-schema-contract.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F12_ALIAS_BASE,
  F12_API_BASE,
  F12_EVENT_TYPE,
  F12_FEATURE_ID,
  type CreateMcpContractInput,
  type McpToolContractEntity,
} from "./typed_mcp_server_tool_schema_contract_schema.ts";
import {
  computeSchemaDigest,
  verifyContractManifest,
} from "./typed_mcp_server_tool_schema_contract_service.ts";

const VALID_SIGNING_SECRET = "k9X2mP7qR4vW8zB1nF6cJ3hL5tY0dS9aE2uG4iK7";

interface MockInvokeResult {
  passed: boolean;
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<MockInvokeResult> {
  const responseHeaders: Record<string, string> = {};
  let capturedStatus = 0;
  let capturedBody: Record<string, unknown> = {};

  const req = {
    headers: options.headers ?? {},
    method: options.method,
    url: options.path,
  } as unknown as IncomingMessage;

  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return this;
    },
    getHeader(name: string) {
      return responseHeaders[name.toLowerCase()];
    },
  } as unknown as ServerResponse;

  const url = new URL(`http://127.0.0.1:4100${options.path}`);

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: options.method,
    auth: { kind: "loopback", scopes: ["client"] },
    json: (targetRes, status, payload) => {
      capturedStatus = status;
      capturedBody = (payload ?? {}) as Record<string, unknown>;
      (targetRes as unknown as { headersSent: boolean }).headersSent = true;
      (targetRes as unknown as { writableEnded: boolean }).writableEnded = true;
    },
    readBody: async () => options.body ?? {},
  };

  const out = await handler(ctx);
  return {
    passed: out === PASS,
    status: capturedStatus,
    body: capturedBody,
    headers: responseHeaders,
  };
}

function makeValidPayload(overrides?: Partial<CreateMcpContractInput>): CreateMcpContractInput {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey: "idem-mcp-contract-0001",
    toolName: "kestrel.search_docs",
    contractVersion: "1.0.0",
    requiredScopes: ["docs:read", "mcp:invoke"],
    inputProperties: {
      query: { type: "string", required: true },
      topK: { type: "number", required: false },
    },
    ...overrides,
  };
}

describe("R15-F12: Typed MCP Server & Tool-Schema Contract", () => {
  let db: DatabaseSync;
  let tenantAKey: string;
  let tenantBKey: string;
  let handler: RouteHandler;

  beforeEach(() => {
    db = openBatch3Db(":memory:");
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-a",
      roles: ["operator"],
      permissions: ["read", "write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "actor-b",
      roles: ["operator"],
      permissions: ["read", "write"],
    }).rawKey;
    handler = createTypedMcpContractRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
    });
  });

  afterEach(() => {
    db.close();
  });

  it("executes full live SQLite CRUD lifecycle and health check", async () => {
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload(),
    });
    expect(created.passed).toBe(false);
    expect(created.status).toBe(201);
    expect(created.body.featureId).toBe(F12_FEATURE_ID);
    expect(created.body.replayed).toBe(false);

    const contract = created.body.contract as McpToolContractEntity;
    expect(contract.id.startsWith("mcpc_")).toBe(true);
    expect(contract.status).toBe("published");
    expect(contract.version).toBe(1);
    expect((created.body.event as { type: string }).type).toBe(F12_EVENT_TYPE);

    const listed = await invokeRoute(handler, {
      method: "GET",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listed.status).toBe(200);
    expect(listed.body.count).toBe(1);

    const fetched = await invokeRoute(handler, {
      method: "GET",
      path: `${F12_API_BASE}/${contract.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(fetched.status).toBe(200);
    expect((fetched.body.contract as McpToolContractEntity).id).toBe(contract.id);

    const updated = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F12_API_BASE}/${contract.id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "deprecated", notes: "Superseded by v2" },
    });
    expect(updated.status).toBe(200);
    const updatedContract = updated.body.contract as McpToolContractEntity;
    expect(updatedContract.version).toBe(2);
    expect(updatedContract.status).toBe("deprecated");
    expect(updatedContract.result.notes).toBe("Superseded by v2");

    const health = await invokeRoute(handler, {
      method: "GET",
      path: `${F12_API_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(health.status).toBe(200);
    expect(health.body.status).toBe("ok");
    expect(health.body.contractCount).toBe(1);

    const deleted = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F12_API_BASE}/${contract.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);

    const afterDelete = await invokeRoute(handler, {
      method: "GET",
      path: `${F12_API_BASE}/${contract.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(afterDelete.status).toBe(404);
  });

  it("computes deterministic canonical SHA-256 schemaDigest and verifiable HMAC-SHA256 manifest", async () => {
    const digestA = computeSchemaDigest({
      toolName: "kestrel.search_docs",
      contractVersion: "1.0.0",
      requiredScopes: ["mcp:invoke", "docs:read"],
      inputProperties: {
        topK: { type: "number", required: false },
        query: { type: "string", required: true },
      },
    });
    const digestB = computeSchemaDigest({
      toolName: "kestrel.search_docs",
      contractVersion: "1.0.0",
      requiredScopes: ["docs:read", "mcp:invoke"],
      inputProperties: {
        query: { type: "string", required: true },
        topK: { type: "number", required: false },
      },
    });
    expect(digestA).toBe(digestB);
    expect(digestA).toMatch(/^[a-f0-9]{64}$/);

    const created = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-hmac-verify-001" }),
    });
    expect(created.status).toBe(201);
    const contract = created.body.contract as McpToolContractEntity;
    expect(contract.schemaDigest).toBe(digestA);

    const manifest = contract.result.manifest;
    expect(manifest).not.toBeNull();
    if (!manifest) {
      throw new Error("Expected signed manifest on published contract.");
    }

    const verified = verifyContractManifest(
      VALID_SIGNING_SECRET,
      {
        tenantId: "tenant-alpha",
        toolName: contract.toolName,
        contractVersion: contract.contractVersion,
        schemaDigest: contract.schemaDigest,
      },
      manifest.signatureHex,
    );
    expect(verified).toBe(true);

    const tampered = verifyContractManifest(
      VALID_SIGNING_SECRET,
      {
        tenantId: "tenant-alpha",
        toolName: contract.toolName,
        contractVersion: "1.0.1",
        schemaDigest: contract.schemaDigest,
      },
      manifest.signatureHex,
    );
    expect(tampered).toBe(false);
  });

  it("detects breaking schema changes against prior versions of the same tool", async () => {
    const v1 = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-break-v1", contractVersion: "1.0.0" }),
    });
    expect(v1.status).toBe(201);
    const v1Contract = v1.body.contract as McpToolContractEntity;
    expect(v1Contract.result.breakingChangeReport.hasBreakingChanges).toBe(false);

    const v2 = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({
        idempotencyKey: "idem-break-v2",
        contractVersion: "2.0.0",
        requiredScopes: ["docs:read", "mcp:invoke", "admin:audit"],
        inputProperties: {
          query: { type: "number", required: true },
        },
      }),
    });
    expect(v2.status).toBe(201);
    const v2Contract = v2.body.contract as McpToolContractEntity;
    expect(v2Contract.result.breakingChangeReport.hasBreakingChanges).toBe(true);
    expect(v2Contract.result.breakingChangeReport.comparedAgainstVersion).toBe("1.0.0");
    expect(v2Contract.result.breakingChangeReport.breakingReasons.length).toBeGreaterThanOrEqual(3);
  });

  it("replays identical idempotency requests and rejects conflicting payloads with 409", async () => {
    const payload = makeValidPayload({ idempotencyKey: "idem-replay-key-01" });

    const first = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(first.status).toBe(201);
    const firstId = (first.body.contract as McpToolContractEntity).id;

    const replay = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect((replay.body.contract as McpToolContractEntity).id).toBe(firstId);

    const conflict = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({
        idempotencyKey: "idem-replay-key-01",
        contractVersion: "1.0.1",
      }),
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces optimistic locking and returns 409 on stale expectedVersion", async () => {
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-opt-lock-001" }),
    });
    const id = (created.body.contract as McpToolContractEntity).id;

    const okUpdate = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F12_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "deprecated" },
    });
    expect(okUpdate.status).toBe(200);
    expect((okUpdate.body.contract as McpToolContractEntity).version).toBe(2);

    const staleUpdate = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F12_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "revoked" },
    });
    expect(staleUpdate.status).toBe(409);
    expect(staleUpdate.body.code).toBe("VERSION_CONFLICT");
  });

  it("prevents cross-tenant IDOR reads, updates, and deletes with 404", async () => {
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-idor-isolation-01" }),
    });
    const id = (created.body.contract as McpToolContractEntity).id;

    const getByOther = await invokeRoute(handler, {
      method: "GET",
      path: `${F12_API_BASE}/${id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(getByOther.status).toBe(404);

    const patchByOther = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F12_API_BASE}/${id}`,
      headers: { "x-api-key": tenantBKey },
      body: { expectedVersion: 1, status: "revoked" },
    });
    expect(patchByOther.status).toBe(404);

    const deleteByOther = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F12_API_BASE}/${id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(deleteByOther.status).toBe(404);
  });

  it("rejects spoofed identity headers with 403 and unauthenticated calls with 401", async () => {
    const spoofed = await invokeRoute(handler, {
      method: "GET",
      path: F12_API_BASE,
      headers: {
        "x-api-key": tenantAKey,
        "x-tenant-id": "tenant-beta",
      },
    });
    expect(spoofed.status).toBe(403);
    expect(spoofed.body.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");

    const unauth = await invokeRoute(handler, {
      method: "GET",
      path: F12_API_BASE,
    });
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe("UNAUTHENTICATED");
  });

  it("enforces per-tenant token-bucket rate limiting with 429 and Retry-After", async () => {
    const tightLimiter = new TenantTokenBucketLimiter(2, 0.1);
    const limitedRoute = createTypedMcpContractRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
      limiter: tightLimiter,
    });

    const r1 = await invokeRoute(limitedRoute, {
      method: "GET",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    const r2 = await invokeRoute(limitedRoute, {
      method: "GET",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    const r3 = await invokeRoute(limitedRoute, {
      method: "GET",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.body.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(r3.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("falls back gracefully when pool is degraded or circuit breaker is open", async () => {
    const sensitiveBreaker = new SlidingWindowCircuitBreaker(1, 30_000, 60_000);
    const degradedRoute = createTypedMcpContractRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
      breaker: sensitiveBreaker,
    });

    const simulated = await invokeRoute(degradedRoute, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({
        idempotencyKey: "idem-degraded-001",
        simulatePoolDegraded: true,
      }),
    });
    expect(simulated.status).toBe(201);
    const simContract = simulated.body.contract as McpToolContractEntity;
    expect(simContract.status).toBe("degraded_fallback");
    expect(simContract.degradedFallbackUsed).toBe(true);
    expect(simContract.result.fallbackReason).toBe("simulated_pool_degraded");
    expect(simContract.result.manifest).toBeNull();

    const openCircuitCall = await invokeRoute(degradedRoute, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({
        idempotencyKey: "idem-degraded-002",
        simulatePoolDegraded: false,
      }),
    });
    expect(openCircuitCall.status).toBe(201);
    const openContract = openCircuitCall.body.contract as McpToolContractEntity;
    expect(openContract.status).toBe("degraded_fallback");
    expect(openContract.result.fallbackReason).toBe("circuit_breaker_open");

    const health = await invokeRoute(degradedRoute, {
      method: "GET",
      path: `${F12_API_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(health.status).toBe(200);
    expect(health.body.status).toBe("degraded");
    expect(health.body.circuitBreakerState).toBe("open");
  });

  it("preserves immutable usage ledger entries even after entity DELETE", async () => {
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-usage-ledger-01" }),
    });
    expect(created.status).toBe(201);
    const id = (created.body.contract as McpToolContractEntity).id;

    const usageAfterCreate = getTenantUsageTotal(db, "tenant-alpha", F12_FEATURE_ID);
    expect(usageAfterCreate).toBe(1);

    const deleted = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F12_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleted.status).toBe(200);

    const usageAfterDelete = getTenantUsageTotal(db, "tenant-alpha", F12_FEATURE_ID);
    expect(usageAfterDelete).toBe(2);
  });

  it("supports /api/v2/r15-f12 alias for all operations and returns PASS on unmatched routes", async () => {
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F12_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-alias-route-01" }),
    });
    expect(created.status).toBe(201);
    const id = (created.body.contract as McpToolContractEntity).id;

    const fetched = await invokeRoute(handler, {
      method: "GET",
      path: `${F12_ALIAS_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(fetched.status).toBe(200);
    expect((fetched.body.contract as McpToolContractEntity).id).toBe(id);

    const health = await invokeRoute(handler, {
      method: "GET",
      path: `${F12_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(health.status).toBe(200);
    expect(health.body.featureId).toBe(F12_FEATURE_ID);

    const unmatched = await invokeRoute(handler, {
      method: "GET",
      path: "/api/v2/unrelated-endpoint",
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatched.passed).toBe(true);

    const badMethod = await invokeRoute(handler, {
      method: "PUT",
      path: `${F12_ALIAS_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(badMethod.passed).toBe(true);
  });

  it("rejects invalid Zod contract payloads with 400 VALIDATION_ERROR", async () => {
    const invalid = await invokeRoute(handler, {
      method: "POST",
      path: F12_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "bad",
        toolName: "x",
        contractVersion: "not-semver",
        requiredScopes: [],
        inputProperties: {},
      },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("VALIDATION_ERROR");
  });
});
