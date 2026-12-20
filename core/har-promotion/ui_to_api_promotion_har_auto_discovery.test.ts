import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openBatch10Db } from "../../server/prod/batch10-runtime.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { createHarApiPromotionRoute } from "../../server/routes/ui-to-api-promotion-har-auto-discovery.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F50_ALIAS_BASE,
  F50_API_BASE,
  F50_FEATURE_ID,
  F50_SECRET_PLACEHOLDER,
} from "./ui_to_api_promotion_har_auto_discovery_schema.ts";

const SIGNING_SECRET = "kestrel-f50-har-promotion-hmac-key-0123456789abcdef";
const F50_SCOPES = ["r15:read", "r15:write"] as const;

interface MockResponse {
  res: ServerResponse;
  getStatus: () => number;
  getBody: () => string;
  getJson: () => Record<string, unknown>;
  getHeaders: () => Map<string, string>;
}

function createMockResponse(): MockResponse {
  let status = 200;
  let body = "";
  const headers = new Map<string, string>();

  const mockRes = {
    get statusCode(): number {
      return status;
    },
    set statusCode(code: number) {
      status = code;
    },
    setHeader(name: string, value: string | number | readonly string[]): void {
      headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
    },
    writeHead(code: number, hdrs?: Record<string, string | number>): unknown {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers.set(k.toLowerCase(), String(v));
        }
      }
      return mockRes;
    },
    end(chunk?: string | Buffer): void {
      if (chunk !== undefined) {
        body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    },
  };

  return {
    res: mockRes as unknown as ServerResponse,
    getStatus: () => status,
    getBody: () => body,
    getJson: () => (body ? (JSON.parse(body) as Record<string, unknown>) : {}),
    getHeaders: () => headers,
  };
}

function createTestHarness(rateLimitCapacity = 25): {
  db: DatabaseSync;
  handler: ReturnType<typeof createHarApiPromotionRoute>;
  keyA: string;
  keyB: string;
  invoke: (params: {
    method: string;
    path: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    body?: unknown;
  }) => Promise<{ res: MockResponse; result: typeof PASS | void }>;
} {
  const db = openBatch10Db(":memory:");
  const keyA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-alpha",
    roles: [...F50_SCOPES],
    permissions: [...F50_SCOPES],
  }).rawKey;
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-beta",
    roles: [...F50_SCOPES],
    permissions: [...F50_SCOPES],
  }).rawKey;

  const handler = createHarApiPromotionRoute({
    db,
    env: { ADVANCE_GROK_SIGNING_SECRET: SIGNING_SECRET },
    rateLimitCapacity,
  });

  const invoke = async (params: {
    method: string;
    path: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    body?: unknown;
  }): Promise<{ res: MockResponse; result: typeof PASS | void }> => {
    const headers: Record<string, string> = {
      ...params.extraHeaders,
    };
    if (params.apiKey) {
      headers.authorization = `Bearer ${params.apiKey}`;
    }
    const mockReq = {
      method: params.method,
      url: params.path,
      headers,
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;
    const mockRes = createMockResponse();
    const url = new URL(`http://localhost${params.path}`);
    const ctx: RouteContext = {
      req: mockReq,
      res: mockRes.res,
      url,
      path: url.pathname,
      method: params.method,
      auth: null as unknown as RouteContext["auth"],
      json: (_res, code, payload) => {
        mockRes.res.statusCode = code;
        mockRes.res.setHeader("content-type", "application/json");
        mockRes.res.end(JSON.stringify(payload));
      },
      readBody: async () =>
        typeof params.body === "string" ? params.body : JSON.stringify(params.body ?? {}),
    };
    const result = await handler(ctx);
    return { res: mockRes, result };
  };

  return { db, handler, keyA, keyB, invoke };
}

const SAMPLE_HAR_PAYLOAD = {
  idempotencyKey: "har-promo-001",
  appOrigin: "https://shop.example.com",
  workflowId: "wf-orders-sync",
  entries: [
    {
      method: "GET",
      url: "https://shop.example.com/api/orders/12345",
      status: 200,
      headers: [
        { name: "Authorization", value: "Bearer super-secret-jwt-token-xyz" },
        { name: "Accept", value: "application/json" },
      ],
      cookies: [{ name: "session_id", value: "sess-raw-cookie-999" }],
    },
    {
      method: "GET",
      url: "https://shop.example.com/api/orders/67890",
      status: 200,
      headers: [{ name: "X-Api-Key", value: "raw-api-key-abc123" }],
      cookies: [],
    },
    {
      method: "GET",
      url: "https://shop.example.com/api/users/550e8400-e29b-41d4-a716-446655440000/profile",
      status: 200,
      headers: [{ name: "Cookie", value: "sid=raw-header-cookie-777" }],
      cookies: [],
    },
    {
      method: "HEAD",
      url: "https://shop.example.com/api/health",
      status: 204,
      headers: [{ name: "X-Auth-Token", value: "raw-auth-token-555" }],
      cookies: [],
    },
    {
      method: "POST",
      url: "https://shop.example.com/api/orders",
      status: 201,
      headers: [
        { name: "X-Csrf-Token", value: "raw-csrf-token-888" },
        { name: "Set-Cookie", value: "refresh=raw-refresh-444" },
      ],
      cookies: [],
    },
  ],
};

describe("R15-F50 UI-to-API Promotion (HAR Auto-Discovery)", () => {
  it("discovers normalized REST templates, OpenAPI 3.1 summary, and R03 workflow metadata", async () => {
    const { invoke, keyA } = createTestHarness();
    const { res } = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: SAMPLE_HAR_PAYLOAD,
    });
    expect(res.getStatus()).toBe(201);
    const json = res.getJson();
    expect(json.ok).toBe(true);
    expect(json.replayed).toBe(false);
    const data = json.data as Record<string, unknown>;
    expect(data.status).toBe("promoted");
    expect(data.discoveredEndpoints).toBe(4);
    expect(data.promotedReadRatio).toBe(0.75);
    expect(data.degradedFallbackUsed).toBe(false);

    const result = data.result as Record<string, unknown>;
    const openApi = result.openApiSummary as Record<string, unknown>;
    expect(openApi.openapi).toBe("3.1.0");
    const paths = openApi.paths as Record<string, unknown>;
    expect(paths["/api/orders/{id}"]).toBeDefined();
    expect(paths["/api/users/{id}/profile"]).toBeDefined();
    expect(paths["/api/health"]).toBeDefined();
    expect(paths["/api/orders"]).toBeDefined();

    const r03 = result.r03WorkflowNode as Record<string, unknown>;
    expect(r03.nodeType).toBe("r03.har_api_invocation");
    expect(r03.workflowId).toBe("wf-orders-sync");
    expect(r03.authRef).toBe(F50_SECRET_PLACEHOLDER);
  });

  it("strips all sensitive headers and cookies with zero raw token leakage in DB or response", async () => {
    const { db, invoke, keyA } = createTestHarness();
    const { res } = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: SAMPLE_HAR_PAYLOAD,
    });
    expect(res.getStatus()).toBe(201);
    const rawBody = res.getBody();
    const data = res.getJson().data as Record<string, unknown>;
    expect(data.secretsStrippedCount).toBe(7);

    const rawSecrets = [
      "super-secret-jwt-token-xyz",
      "sess-raw-cookie-999",
      "raw-api-key-abc123",
      "raw-header-cookie-777",
      "raw-auth-token-555",
      "raw-csrf-token-888",
      "raw-refresh-444",
    ];
    for (const secret of rawSecrets) {
      expect(rawBody).not.toContain(secret);
    }

    const row = db
      .prepare("SELECT payload_json, result_json FROM advance_grok_har_api_promotions_f50 WHERE id = ?")
      .get(data.id as string) as { payload_json: string; result_json: string };
    for (const secret of rawSecrets) {
      expect(row.payload_json).not.toContain(secret);
      expect(row.result_json).not.toContain(secret);
    }
    expect(row.result_json).toContain(F50_SECRET_PLACEHOLDER);
  });

  it("verifies valid HMAC-SHA256 promotion receipt (200) and rejects tampered receipt (401)", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: SAMPLE_HAR_PAYLOAD,
    });
    const data = created.res.getJson().data as Record<string, unknown>;

    const validRes = await invoke({
      method: "POST",
      path: `${F50_API_BASE}/receipt/verify`,
      apiKey: keyA,
      body: {
        promotionId: data.id,
        appOrigin: data.appOrigin,
        discoveredEndpoints: data.discoveredEndpoints,
        secretsStrippedCount: data.secretsStrippedCount,
        promotionReceiptHmac: data.promotionReceiptHmac,
      },
    });
    expect(validRes.res.getStatus()).toBe(200);
    expect(validRes.res.getJson().valid).toBe(true);

    const invalidRes = await invoke({
      method: "POST",
      path: `${F50_API_BASE}/receipt/verify`,
      apiKey: keyA,
      body: {
        promotionId: data.id,
        appOrigin: data.appOrigin,
        discoveredEndpoints: data.discoveredEndpoints,
        secretsStrippedCount: data.secretsStrippedCount,
        promotionReceiptHmac: "0".repeat(64),
      },
    });
    expect(invalidRes.res.getStatus()).toBe(401);
    expect(invalidRes.res.getJson().valid).toBe(false);
  });

  it("replays identical idempotency key (200) and rejects conflicting payload (409)", async () => {
    const { invoke, keyA } = createTestHarness();
    const first = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: SAMPLE_HAR_PAYLOAD,
    });
    expect(first.res.getStatus()).toBe(201);

    const replay = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: SAMPLE_HAR_PAYLOAD,
    });
    expect(replay.res.getStatus()).toBe(200);
    expect(replay.res.getJson().replayed).toBe(true);

    const conflict = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: { ...SAMPLE_HAR_PAYLOAD, appOrigin: "https://different.example.com" },
    });
    expect(conflict.res.getStatus()).toBe(409);
    expect(conflict.res.getJson().error).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("enforces cross-tenant isolation (404 on GET/PATCH/DELETE/stream)", async () => {
    const { invoke, keyA, keyB } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: SAMPLE_HAR_PAYLOAD,
    });
    const id = (created.res.getJson().data as Record<string, unknown>).id as string;

    const getB = await invoke({ method: "GET", path: `${F50_API_BASE}/${id}`, apiKey: keyB });
    expect(getB.res.getStatus()).toBe(404);

    const streamB = await invoke({
      method: "GET",
      path: `${F50_API_BASE}/${id}/stream`,
      apiKey: keyB,
    });
    expect(streamB.res.getStatus()).toBe(404);

    const patchB = await invoke({
      method: "PATCH",
      path: `${F50_API_BASE}/${id}`,
      apiKey: keyB,
      body: { expectedVersion: 1, status: "verified" },
    });
    expect(patchB.res.getStatus()).toBe(404);

    const delB = await invoke({ method: "DELETE", path: `${F50_API_BASE}/${id}`, apiKey: keyB });
    expect(delB.res.getStatus()).toBe(404);
  });

  it("rejects spoofable identity headers with 403", async () => {
    const { invoke, keyA } = createTestHarness();
    const { res } = await invoke({
      method: "GET",
      path: `${F50_API_BASE}/health`,
      apiKey: keyA,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(res.getStatus()).toBe(403);
  });

  it("enforces optimistic locking on PATCH (200 then 409)", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: SAMPLE_HAR_PAYLOAD,
    });
    const id = (created.res.getJson().data as Record<string, unknown>).id as string;

    const okPatch = await invoke({
      method: "PATCH",
      path: `${F50_API_BASE}/${id}`,
      apiKey: keyA,
      body: { expectedVersion: 1, status: "verified", notes: "Verified in staging" },
    });
    expect(okPatch.res.getStatus()).toBe(200);
    expect((okPatch.res.getJson().data as Record<string, unknown>).version).toBe(2);

    const stalePatch = await invoke({
      method: "PATCH",
      path: `${F50_API_BASE}/${id}`,
      apiKey: keyA,
      body: { expectedVersion: 1, status: "deprecated" },
    });
    expect(stalePatch.res.getStatus()).toBe(409);
    expect(stalePatch.res.getJson().error).toBe("VERSION_CONFLICT");
  });

  it("verifies chronological audit chain integrity and detects tampering", async () => {
    const { db, invoke, keyA } = createTestHarness();
    await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: SAMPLE_HAR_PAYLOAD,
    });
    await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: { ...SAMPLE_HAR_PAYLOAD, idempotencyKey: "har-promo-002" },
    });

    const validAudit = await invoke({
      method: "GET",
      path: `${F50_API_BASE}/audit/verify`,
      apiKey: keyA,
    });
    expect(validAudit.res.getStatus()).toBe(200);
    expect(validAudit.res.getJson().data).toEqual({ valid: true, count: 2, brokenAtId: null });

    db.prepare(
      "UPDATE advance_grok_har_api_promotions_f50 SET audit_checksum = 'tampered' WHERE idempotency_key = 'har-promo-002'",
    ).run();

    const brokenAudit = await invoke({
      method: "GET",
      path: `${F50_API_BASE}/audit/verify`,
      apiKey: keyA,
    });
    expect(brokenAudit.res.getStatus()).toBe(200);
    expect((brokenAudit.res.getJson().data as Record<string, unknown>).valid).toBe(false);
  });

  it("enforces per-tenant rate limiting (429)", async () => {
    const { invoke, keyA } = createTestHarness(1);
    const first = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: SAMPLE_HAR_PAYLOAD,
    });
    expect(first.res.getStatus()).toBe(201);

    const second = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: { ...SAMPLE_HAR_PAYLOAD, idempotencyKey: "har-promo-rate-2" },
    });
    expect(second.res.getStatus()).toBe(429);
    expect(second.res.getJson().error).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("opens circuit breaker after consecutive failures (503)", async () => {
    const { invoke, keyA } = createTestHarness(25);
    for (let i = 0; i < 5; i += 1) {
      const failRes = await invoke({
        method: "POST",
        path: F50_API_BASE,
        apiKey: keyA,
        body: {
          ...SAMPLE_HAR_PAYLOAD,
          idempotencyKey: `har-promo-fail-${i}`,
          simulateFailure: true,
        },
      });
      expect(failRes.res.getStatus()).toBe(503);
      expect(failRes.res.getJson().error).toBe("HAR_DISCOVERY_FAILED");
    }

    const openRes = await invoke({
      method: "POST",
      path: F50_API_BASE,
      apiKey: keyA,
      body: { ...SAMPLE_HAR_PAYLOAD, idempotencyKey: "har-promo-after-open" },
    });
    expect(openRes.res.getStatus()).toBe(503);
    expect(openRes.res.getJson().error).toBe("HAR_DISCOVERY_CIRCUIT_OPEN");
  });

  it("serves alias route /api/v2/r15-f50 including SSE stream", async () => {
    const { invoke, keyA } = createTestHarness();
    const health = await invoke({
      method: "GET",
      path: `${F50_ALIAS_BASE}/health`,
      apiKey: keyA,
    });
    expect(health.res.getStatus()).toBe(200);
    expect((health.res.getJson().data as Record<string, unknown>).featureId).toBe(F50_FEATURE_ID);

    const created = await invoke({
      method: "POST",
      path: F50_ALIAS_BASE,
      apiKey: keyA,
      body: { ...SAMPLE_HAR_PAYLOAD, idempotencyKey: "har-promo-alias-001" },
    });
    expect(created.res.getStatus()).toBe(201);
    const id = (created.res.getJson().data as Record<string, unknown>).id as string;

    const stream = await invoke({
      method: "GET",
      path: `${F50_ALIAS_BASE}/${id}/stream`,
      apiKey: keyA,
    });
    expect(stream.res.getStatus()).toBe(200);
    expect(stream.res.getBody()).toContain("event: har.api_promotion");
    expect(stream.res.getBody()).toContain(F50_FEATURE_ID);
  });
});
