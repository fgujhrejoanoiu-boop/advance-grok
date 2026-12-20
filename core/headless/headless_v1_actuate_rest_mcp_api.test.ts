import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  openBatch2Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch2-runtime.ts";
import { createHeadlessActuateRoute } from "../../server/routes/headless-v1-actuate-rest-mcp-api.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F08_ALIAS_BASE,
  F08_API_BASE,
  F08_EVENT_TYPE,
  F08_FEATURE_ID,
  F08_V1_ACTUATE_BASE,
  F08_V1_SHORT_BASE,
  type ActuationRecord,
} from "./headless_v1_actuate_rest_mcp_api_schema.ts";

interface MockHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  passed: boolean;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: IncomingHttpHeaders;
    body?: unknown;
  },
): Promise<MockHttpResponse> {
  const responseHeaders: Record<string, string> = {};
  let capturedStatus = 200;
  let capturedBody: unknown = null;

  const req = {
    method: options.method,
    url: options.path,
    headers: options.headers ?? {},
  } as unknown as IncomingMessage;

  const res = {
    headersSent: false,
    writableEnded: false,
    get statusCode(): number {
      return capturedStatus;
    },
    set statusCode(code: number) {
      capturedStatus = code;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return res;
    },
    writeHead(statusCode: number) {
      capturedStatus = statusCode;
      (res as unknown as { headersSent: boolean }).headersSent = true;
      return res;
    },
    end(chunk?: string) {
      if (chunk !== undefined) {
        try {
          capturedBody = JSON.parse(chunk);
        } catch {
          capturedBody = chunk;
        }
      }
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
      return res;
    },
  } as unknown as ServerResponse;

  const url = new URL(`http://127.0.0.1${options.path}`);

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: options.method,
    auth: { kind: "loopback", scopes: ["client"], trust: "service" },
    json(targetRes: ServerResponse, status: number, payload: unknown) {
      capturedStatus = status;
      capturedBody = payload;
      (targetRes as unknown as { headersSent: boolean }).headersSent = true;
      (targetRes as unknown as { writableEnded: boolean }).writableEnded = true;
    },
    async readBody() {
      return options.body ?? {};
    },
  };

  const result = await handler(ctx);
  return {
    status: capturedStatus,
    headers: responseHeaders,
    body: capturedBody,
    passed: result === PASS,
  };
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey: "idem-actuate-0001",
    capabilityTier: "browser_actuate",
    targetUrl: "https://example.com/dashboard",
    instruction: "Click the export button and capture tabular summary",
    maxCpuMs: 1500,
    maxMemoryMb: 256,
    ...overrides,
  };
}

describe("R15-F08 Headless /v1/actuate REST/MCP API", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch2Db(":memory:");
    route = createHeadlessActuateRoute({ db });
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-alpha",
      roles: ["operator"],
      permissions: ["read", "execute"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "actor-beta",
      roles: ["operator"],
      permissions: ["read", "execute"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("executes full live SQLite CRUD with deterministic isolate_id, audit chain, and CloudEvent", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload(),
    });
    expect(created.passed).toBe(false);
    expect(created.status).toBe(201);

    const createBody = created.body as {
      featureId: string;
      replayed: boolean;
      record: ActuationRecord;
      event: { specversion: string; type: string; subject: string; data: { id: string } };
      usageUnitsTotal: number;
    };
    expect(createBody.featureId).toBe(F08_FEATURE_ID);
    expect(createBody.replayed).toBe(false);
    expect(createBody.record.isolateId).toMatch(/^iso_browser_actuate_[0-9a-f]{16}$/);
    expect(createBody.record.prevChecksum).toBe(GENESIS_CHECKSUM);
    expect(createBody.record.auditChecksum).toMatch(/^[0-9a-f]{64}$/);
    expect(createBody.record.version).toBe(1);
    expect(createBody.event.specversion).toBe("1.0");
    expect(createBody.event.type).toBe(F08_EVENT_TYPE);
    expect(createBody.event.subject).toBe("tenant/tenant-alpha");
    expect(createBody.event.data.id).toBe(createBody.record.id);
    expect(createBody.usageUnitsTotal).toBe(3);

    const listed = await invokeRoute(route, {
      method: "GET",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listed.status).toBe(200);
    const listBody = listed.body as { items: ActuationRecord[]; count: number };
    expect(listBody.count).toBe(1);
    expect(listBody.items[0]?.id).toBe(createBody.record.id);

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F08_API_BASE}/${createBody.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(fetched.status).toBe(200);
    const fetchedBody = fetched.body as { record: ActuationRecord };
    expect(fetchedBody.record.id).toBe(createBody.record.id);

    const patched = await invokeRoute(route, {
      method: "PATCH",
      path: `${F08_API_BASE}/${createBody.record.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        status: "terminated",
        notes: "Operator terminated isolate cleanly",
      },
    });
    expect(patched.status).toBe(200);
    const patchBody = patched.body as { record: ActuationRecord };
    expect(patchBody.record.version).toBe(2);
    expect(patchBody.record.status).toBe("terminated");
    expect(patchBody.record.result.notes).toBe("Operator terminated isolate cleanly");
    expect(patchBody.record.prevChecksum).toBe(createBody.record.auditChecksum);
    expect(patchBody.record.auditChecksum).not.toBe(createBody.record.auditChecksum);

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F08_API_BASE}/${createBody.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleted.status).toBe(200);

    const afterDelete = await invokeRoute(route, {
      method: "GET",
      path: `${F08_API_BASE}/${createBody.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(afterDelete.status).toBe(404);
  });

  it("blocks SSRF targets including localhost, loopback, cloud metadata, RFC1918, and IPv6 loopback", async () => {
    const blockedUrls = [
      "http://localhost:8080/admin",
      "http://127.0.0.1/internal",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.15/secret",
      "http://172.16.4.2/private",
      "http://192.168.1.1/router",
      "http://[::1]:3000/loopback",
      "http://metadata.google.internal/computeMetadata/v1/",
      "file:///etc/passwd",
    ];

    for (let i = 0; i < blockedUrls.length; i += 1) {
      const targetUrl = blockedUrls[i];
      const res = await invokeRoute(route, {
        method: "POST",
        path: F08_API_BASE,
        headers: { "x-api-key": tenantAKey },
        body: validPayload({
          idempotencyKey: `idem-ssrf-${i}`,
          targetUrl,
        }),
      });
      expect(res.status).toBe(400);
      const errBody = res.body as { code: string };
      expect(errBody.code).toBe("SSRF_TARGET_BLOCKED");
    }
  });

  it("enforces per-capability CPU and RAM hard quotas", async () => {
    const cpuExceeded = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({
        idempotencyKey: "idem-quota-cpu",
        capabilityTier: "sandbox_read",
        maxCpuMs: 3000,
        maxMemoryMb: 128,
      }),
    });
    expect(cpuExceeded.status).toBe(400);
    expect((cpuExceeded.body as { code: string }).code).toBe("CAPABILITY_QUOTA_EXCEEDED");

    const ramExceeded = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({
        idempotencyKey: "idem-quota-ram",
        capabilityTier: "browser_actuate",
        maxCpuMs: 2000,
        maxMemoryMb: 512,
      }),
    });
    expect(ramExceeded.status).toBe(400);
    expect((ramExceeded.body as { code: string }).code).toBe("CAPABILITY_QUOTA_EXCEEDED");

    const allowedMcp = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({
        idempotencyKey: "idem-quota-mcp-ok",
        capabilityTier: "mcp_tool",
        maxCpuMs: 5000,
        maxMemoryMb: 512,
      }),
    });
    expect(allowedMcp.status).toBe(201);
  });

  it("supports idempotent 200 replay and rejects conflicting payloads with 409", async () => {
    const payload = validPayload({ idempotencyKey: "idem-replay-key" });

    const first = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(first.status).toBe(201);
    const firstId = (first.body as { record: ActuationRecord }).record.id;

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(replay.status).toBe(200);
    const replayBody = replay.body as { replayed: boolean; record: ActuationRecord };
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.record.id).toBe(firstId);

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: { ...payload, instruction: "Different mutated instruction" },
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("returns 409 on optimistic locking version conflict", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-opt-lock" }),
    });
    const id = (created.body as { record: ActuationRecord }).record.id;

    const firstUpdate = await invokeRoute(route, {
      method: "PATCH",
      path: `${F08_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "running" },
    });
    expect(firstUpdate.status).toBe(200);

    const staleUpdate = await invokeRoute(route, {
      method: "PATCH",
      path: `${F08_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "terminated" },
    });
    expect(staleUpdate.status).toBe(409);
    expect((staleUpdate.body as { code: string }).code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("prevents cross-tenant IDOR with 404 on GET, PATCH, DELETE and isolates listings", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-idor-test" }),
    });
    const id = (created.body as { record: ActuationRecord }).record.id;

    const getOther = await invokeRoute(route, {
      method: "GET",
      path: `${F08_API_BASE}/${id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(getOther.status).toBe(404);

    const patchOther = await invokeRoute(route, {
      method: "PATCH",
      path: `${F08_API_BASE}/${id}`,
      headers: { "x-api-key": tenantBKey },
      body: { expectedVersion: 1, status: "terminated" },
    });
    expect(patchOther.status).toBe(404);

    const deleteOther = await invokeRoute(route, {
      method: "DELETE",
      path: `${F08_API_BASE}/${id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(deleteOther.status).toBe(404);

    const listOther = await invokeRoute(route, {
      method: "GET",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantBKey },
    });
    expect(listOther.status).toBe(200);
    expect((listOther.body as { count: number }).count).toBe(0);
  });

  it("rejects spoofed identity headers with 403", async () => {
    const res = await invokeRoute(route, {
      method: "GET",
      path: F08_API_BASE,
      headers: {
        "x-api-key": tenantAKey,
        "x-tenant-id": "tenant-beta",
      },
    });
    expect(res.status).toBe(403);
    expect((res.body as { code: string }).code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("rejects unauthenticated requests with 401", async () => {
    const res = await invokeRoute(route, {
      method: "GET",
      path: F08_API_BASE,
    });
    expect(res.status).toBe(401);
    expect((res.body as { code: string }).code).toBe("UNAUTHENTICATED");
  });

  it("enforces tenant token-bucket rate limiting with 429 and Retry-After header", async () => {
    const tightLimiter = new TenantTokenBucketLimiter(2, 0.1);
    const limitedRoute = createHeadlessActuateRoute({ db, limiter: tightLimiter });

    const r1 = await invokeRoute(limitedRoute, {
      method: "GET",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    const r2 = await invokeRoute(limitedRoute, {
      method: "GET",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    const r3 = await invokeRoute(limitedRoute, {
      method: "GET",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect((r3.body as { code: string }).code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(r3.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("trips sliding-window circuit breaker and falls back to degraded mode", async () => {
    const breaker = new SlidingWindowCircuitBreaker(2, 60_000, 60_000);
    const cbRoute = createHeadlessActuateRoute({ db, breaker });

    const fail1 = await invokeRoute(cbRoute, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-cb-1", simulatePoolDegraded: true }),
    });
    expect(fail1.status).toBe(201);
    expect((fail1.body as { record: ActuationRecord }).record.degradedFallbackUsed).toBe(true);

    const fail2 = await invokeRoute(cbRoute, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-cb-2", simulatePoolDegraded: true }),
    });
    expect(fail2.status).toBe(201);
    expect(breaker.getState()).toBe("open");

    const openFallback = await invokeRoute(cbRoute, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-cb-3" }),
    });
    expect(openFallback.status).toBe(201);
    const fallbackRecord = (openFallback.body as { record: ActuationRecord }).record;
    expect(fallbackRecord.status).toBe("degraded_fallback");
    expect(fallbackRecord.degradedFallbackUsed).toBe(true);
    expect(fallbackRecord.result.executionMode).toBe("degraded_fallback");
    expect(fallbackRecord.result.circuitState).toBe("open");

    const health = await invokeRoute(cbRoute, {
      method: "GET",
      path: `${F08_API_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(health.status).toBe(200);
    expect((health.body as { status: string; circuitState: string }).status).toBe("degraded");
    expect((health.body as { status: string; circuitState: string }).circuitState).toBe("open");
  });

  it("preserves immutable usage ledger totals after actuation DELETE", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F08_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-ledger-immutable" }),
    });
    const id = (created.body as { record: ActuationRecord }).record.id;
    const beforeDeleteTotal = getTenantUsageTotal(db, "tenant-alpha", F08_FEATURE_ID);
    expect(beforeDeleteTotal).toBe(3);

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F08_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleted.status).toBe(200);

    const afterDeleteTotal = getTenantUsageTotal(db, "tenant-alpha", F08_FEATURE_ID);
    expect(afterDeleteTotal).toBe(4);
    expect(afterDeleteTotal).toBeGreaterThanOrEqual(beforeDeleteTotal);
  });

  it("serves alias /api/v2/r15-f08 endpoints and returns PASS for unmatched paths/methods", async () => {
    const health = await invokeRoute(route, {
      method: "GET",
      path: `${F08_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(health.passed).toBe(false);
    expect(health.status).toBe(200);
    expect((health.body as { featureId: string; aliasBase: string }).featureId).toBe(F08_FEATURE_ID);
    expect((health.body as { featureId: string; aliasBase: string }).aliasBase).toBe(F08_ALIAS_BASE);

    const created = await invokeRoute(route, {
      method: "POST",
      path: F08_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-alias-create", capabilityTier: "sandbox_read" }),
    });
    expect(created.status).toBe(201);
    const id = (created.body as { record: ActuationRecord }).record.id;

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F08_ALIAS_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(fetched.status).toBe(200);
    expect((fetched.body as { record: ActuationRecord }).record.id).toBe(id);

    const unmatchedPath = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/other-feature",
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedPath.passed).toBe(true);

    const unmatchedMethod = await invokeRoute(route, {
      method: "PUT",
      path: `${F08_ALIAS_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedMethod.passed).toBe(true);
  });

  it("serves exact roadmap /v1/actuate and /api/v1/actuate endpoints including /healthz", async () => {
    const v1ShortHealth = await invokeRoute(route, {
      method: "GET",
      path: `${F08_V1_SHORT_BASE}/healthz`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(v1ShortHealth.passed).toBe(false);
    expect(v1ShortHealth.status).toBe(200);
    const healthBody = v1ShortHealth.body as {
      featureId: string;
      status: string;
      v1ActuateBase: string;
      v1ShortBase: string;
      mcpJsonRpcEnabled: boolean;
      otelSpanCapacity: number;
    };
    expect(healthBody.featureId).toBe(F08_FEATURE_ID);
    expect(healthBody.status).toBe("ok");
    expect(healthBody.v1ActuateBase).toBe(F08_V1_ACTUATE_BASE);
    expect(healthBody.v1ShortBase).toBe(F08_V1_SHORT_BASE);
    expect(healthBody.mcpJsonRpcEnabled).toBe(true);
    expect(healthBody.otelSpanCapacity).toBe(1000);

    const createdViaShort = await invokeRoute(route, {
      method: "POST",
      path: F08_V1_SHORT_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-v1-short-1" }),
    });
    expect(createdViaShort.status).toBe(201);
    const id = (createdViaShort.body as { record: ActuationRecord }).record.id;

    const fetchedViaApiV1 = await invokeRoute(route, {
      method: "GET",
      path: `${F08_V1_ACTUATE_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(fetchedViaApiV1.status).toBe(200);
    expect((fetchedViaApiV1.body as { record: ActuationRecord }).record.id).toBe(id);
  });

  it("handles MCP JSON-RPC 2.0 tools/list and tools/call with SQLite persistence and RBAC", async () => {
    const readOnlyKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-reader",
      roles: ["viewer"],
      permissions: ["r15:read"],
    }).rawKey;

    const rwKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-writer",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    const listToolsRes = await invokeRoute(route, {
      method: "POST",
      path: `${F08_V1_SHORT_BASE}/mcp`,
      headers: { "x-api-key": readOnlyKey },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      },
    });
    expect(listToolsRes.status).toBe(200);
    const listBody = listToolsRes.body as {
      jsonrpc: string;
      id: number;
      result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
    };
    expect(listBody.jsonrpc).toBe("2.0");
    expect(listBody.id).toBe(1);
    const toolNames = listBody.result.tools.map((t) => t.name);
    expect(toolNames).toEqual(["actuate_browser", "get_actuation", "list_actuations"]);

    const forbiddenCall = await invokeRoute(route, {
      method: "POST",
      path: `${F08_V1_SHORT_BASE}/mcp`,
      headers: { "x-api-key": readOnlyKey },
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "actuate_browser",
          arguments: validPayload({ idempotencyKey: "idem-mcp-forbidden" }),
        },
      },
    });
    expect(forbiddenCall.status).toBe(403);
    expect((forbiddenCall.body as { code: string }).code).toBe("FORBIDDEN_PERMISSION");

    const callRes = await invokeRoute(route, {
      method: "POST",
      path: `${F08_V1_ACTUATE_BASE}/mcp`,
      headers: { "x-api-key": rwKey },
      body: {
        jsonrpc: "2.0",
        id: "req-actuate-1",
        method: "tools/call",
        params: {
          name: "actuate_browser",
          arguments: validPayload({
            idempotencyKey: "idem-mcp-persist-1",
            capabilityTier: "mcp_tool",
          }),
        },
      },
    });
    expect(callRes.status).toBe(200);
    const callBody = callRes.body as {
      jsonrpc: string;
      id: string;
      result: {
        isError: boolean;
        structuredContent: { record: ActuationRecord; replayed: boolean };
      };
    };
    expect(callBody.jsonrpc).toBe("2.0");
    expect(callBody.id).toBe("req-actuate-1");
    expect(callBody.result.isError).toBe(false);
    const persistedId = callBody.result.structuredContent.record.id;

    const getCallRes = await invokeRoute(route, {
      method: "POST",
      path: `${F08_V1_SHORT_BASE}/mcp`,
      headers: { "x-api-key": rwKey },
      body: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "get_actuation",
          arguments: { id: persistedId },
        },
      },
    });
    expect(getCallRes.status).toBe(200);
    const getCallBody = getCallRes.body as {
      result: { structuredContent: { record: ActuationRecord } };
    };
    expect(getCallBody.result.structuredContent.record.id).toBe(persistedId);

    const listCallRes = await invokeRoute(route, {
      method: "POST",
      path: `${F08_V1_SHORT_BASE}/mcp`,
      headers: { "x-api-key": rwKey },
      body: {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "list_actuations",
          arguments: { limit: 10 },
        },
      },
    });
    expect(listCallRes.status).toBe(200);
    const listCallBody = listCallRes.body as {
      result: { structuredContent: { count: number } };
    };
    expect(listCallBody.result.structuredContent.count).toBe(1);
  });

  it("records deterministic lifecycle hooks, ABI v1 vs v2 lens, and cold-start/quota SLAs", async () => {
    const v1Res = await invokeRoute(route, {
      method: "POST",
      path: F08_V1_SHORT_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-abi-v1", abiVersion: "abi.v1" }),
    });
    expect(v1Res.status).toBe(201);
    const v1Record = (v1Res.body as { record: ActuationRecord }).record;
    expect(v1Record.result.abiVersion).toBe("abi.v1");
    expect(v1Record.result.abiOutput.abi).toBe("abi.v1");
    expect(v1Record.result.abiOutput.isolate_id).toBe(v1Record.isolateId);
    expect(v1Record.result.coldStartMs).toBeLessThan(20);
    expect(v1Record.result.quotaCheckMs).toBeLessThan(5);
    expect(v1Record.result.lifecycleHooks.map((h) => h.hook)).toEqual([
      "init",
      "pre_actuate",
      "execute",
      "post_actuate",
      "teardown",
    ]);
    expect(v1Record.result.lifecycleHooks.every((h) => h.status === "ok")).toBe(true);

    const v2Res = await invokeRoute(route, {
      method: "POST",
      path: F08_V1_SHORT_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-abi-v2", abiVersion: "abi.v2" }),
    });
    expect(v2Res.status).toBe(201);
    const v2Record = (v2Res.body as { record: ActuationRecord }).record;
    expect(v2Record.result.abiVersion).toBe("abi.v2");
    expect(v2Record.result.abiOutput.abi).toBe("abi.v2");
    expect((v2Record.result.abiOutput.isolate as { id: string }).id).toBe(v2Record.isolateId);
    expect(v2Record.result.coldStartMs).toBeLessThan(20);
    expect(v2Record.result.quotaCheckMs).toBeLessThan(5);
  });

  it("isolates simulated isolate faults with zero host crash propagation and SES-2 error envelope", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: F08_V1_SHORT_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({
        idempotencyKey: "idem-isolate-fault-1",
        simulateIsolateFault: true,
      }),
    });
    expect(res.status).toBe(201);
    const body = res.body as {
      record: ActuationRecord;
      ses2Error: Ses2ErrorEnvelope;
    };
    expect(body.record.status).toBe("failed");
    expect(body.record.degradedFallbackUsed).toBe(true);
    expect(body.record.result.faultCode).toBe("ISOLATE_EXECUTION_FAULT");
    expect(body.ses2Error.code).toBe("OWN20_PROVIDER_UNAVAILABLE");
    expect(body.ses2Error.degraded_fallback_used).toBe(true);
    expect(body.ses2Error.retryable).toBe(true);
    expect(body.record.result.lifecycleHooks.map((h) => [h.hook, h.status])).toEqual([
      ["init", "ok"],
      ["pre_actuate", "ok"],
      ["execute", "faulted"],
      ["post_actuate", "skipped"],
      ["teardown", "ok"],
    ]);
  });

  it("streams FR02 SSE progress frames and detects SQLite audit chain tampering", async () => {
    const created1 = await invokeRoute(route, {
      method: "POST",
      path: F08_V1_SHORT_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-stream-audit-1" }),
    });
    expect(created1.status).toBe(201);
    const id1 = (created1.body as { record: ActuationRecord }).record.id;

    const created2 = await invokeRoute(route, {
      method: "POST",
      path: F08_V1_SHORT_BASE,
      headers: { "x-api-key": tenantAKey },
      body: validPayload({ idempotencyKey: "idem-stream-audit-2" }),
    });
    expect(created2.status).toBe(201);

    const streamRes = await invokeRoute(route, {
      method: "GET",
      path: `${F08_V1_SHORT_BASE}/${id1}/stream`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers["content-type"]).toContain("text/event-stream");
    const sseText = String(streamRes.body);
    expect(sseText).toContain("event: lifecycle.hook");
    expect(sseText).toContain("event: actuation.complete");
    expect(sseText).toContain(`"actuationId":"${id1}"`);

    const auditClean = await invokeRoute(route, {
      method: "GET",
      path: `${F08_V1_SHORT_BASE}/audit/verify`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(auditClean.status).toBe(200);
    const cleanBody = auditClean.body as { valid: boolean; checkedCount: number; brokenIds: string[] };
    expect(cleanBody.valid).toBe(true);
    expect(cleanBody.checkedCount).toBe(2);
    expect(cleanBody.brokenIds).toEqual([]);

    // Tamper directly with a persisted SQLite row
    db.prepare(`UPDATE advance_grok_core_f08_state_f08 SET status = 'terminated' WHERE id = ?`).run(
      id1,
    );

    const auditTampered = await invokeRoute(route, {
      method: "GET",
      path: `${F08_V1_ACTUATE_BASE}/audit/verify`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(auditTampered.status).toBe(200);
    const tamperedBody = auditTampered.body as { valid: boolean; brokenIds: string[] };
    expect(tamperedBody.valid).toBe(false);
    expect(tamperedBody.brokenIds).toContain(id1);
  });
});
