import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  openBatch2Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch2-runtime.ts";
import { createPerSitePolicyRoute } from "../../server/routes/per-site-rebac-action-policy-engine.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F07_ALIAS_BASE,
  F07_API_BASE,
  F07_EVENT_TYPE,
  F07_FEATURE_ID,
  type AuditChainVerificationResult,
  type DispatchDeliveryResult,
  type PerSitePolicyRecord,
  type PerSiteRuleRecord,
} from "./per_site_rebac_action_policy_engine_schema.ts";
import {
  matchSitePattern,
  PerSitePolicyService,
} from "./per_site_rebac_action_policy_engine_service.ts";

const VALID_SIGNING_SECRET = "kestrel_prod_f07_hmac_signing_key_9f8e7d6c5b4a3210";

interface MockResponseState {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ result: typeof PASS | void; res: MockResponseState }> {
  const headers: Record<string, string> = {};
  const state: MockResponseState = {
    status: 0,
    headers,
    body: undefined,
  };

  const reqHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    reqHeaders[key.toLowerCase()] = value;
  }

  const req = {
    method: options.method,
    url: options.path,
    headers: reqHeaders,
  } as unknown as IncomingMessage;

  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return this;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    end(chunk?: string) {
      if (chunk !== undefined) {
        try {
          state.body = JSON.parse(chunk);
        } catch {
          state.body = chunk;
        }
      }
      state.status = (res as unknown as { statusCode: number }).statusCode;
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
      (res as unknown as { headersSent: boolean }).headersSent = true;
      return this;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res,
    url: new URL(`http://127.0.0.1${options.path}`),
    path: options.path.split("?")[0],
    method: options.method,
    auth: { kind: "none" } as unknown as RouteContext["auth"],
    json: (targetRes, status, payload) => {
      targetRes.statusCode = status;
      state.status = status;
      state.body = payload;
      (targetRes as unknown as { writableEnded: boolean }).writableEnded = true;
      (targetRes as unknown as { headersSent: boolean }).headersSent = true;
    },
    readBody: async () => options.body ?? {},
  };

  const result = await handler(ctx);
  return { result, res: state };
}

describe("R15-F07 Per-Site ReBAC Action Policy Engine", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantAReadOnlyKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch2Db(":memory:");
    route = createPerSitePolicyRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
      breaker: new SlidingWindowCircuitBreaker(2, 30_000, 15_000),
      limiter: new TenantTokenBucketLimiter(50, 20),
    });

    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-a",
      actorId: "actor-a-admin",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    tenantAReadOnlyKey = provisionApiKey(db, {
      tenantId: "tenant-a",
      actorId: "actor-a-reader",
      roles: ["member"],
      permissions: ["r15:read"],
    }).rawKey;

    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-b",
      actorId: "actor-b-admin",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("supports full SQLite CRUD lifecycle with audit chain and CloudEvent envelope", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-crud-0001",
        siteOrigin: "https://app.example.com",
        action: "submit_form",
        principalRole: "operator",
        maxRetries: 3,
      },
    });

    expect(created.res.status).toBe(201);
    const record = created.res.body as PerSitePolicyRecord;
    expect(record.featureId).toBe(F07_FEATURE_ID);
    expect(record.policyEffect).toBe("allow");
    expect(record.status).toBe("active");
    expect(record.version).toBe(1);
    expect(record.prevChecksum).toBe(GENESIS_CHECKSUM);
    expect(record.auditChecksum).toMatch(/^[a-f0-9]{64}$/);
    expect(record.cloudEvent.type).toBe(F07_EVENT_TYPE);
    expect(record.cloudEvent.subject).toBe("tenant/tenant-a");

    const listed = await invokeRoute(route, {
      method: "GET",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listed.res.status).toBe(200);
    const listBody = listed.res.body as { items: PerSitePolicyRecord[] };
    expect(listBody.items).toHaveLength(1);
    expect(listBody.items[0]?.id).toBe(record.id);

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F07_API_BASE}/${record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(fetched.res.status).toBe(200);
    expect((fetched.res.body as PerSitePolicyRecord).id).toBe(record.id);

    const updated = await invokeRoute(route, {
      method: "PATCH",
      path: `${F07_API_BASE}/${record.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        policyEffect: "require_hitl",
        status: "suspended",
      },
    });
    expect(updated.res.status).toBe(200);
    const updatedRecord = updated.res.body as PerSitePolicyRecord;
    expect(updatedRecord.version).toBe(2);
    expect(updatedRecord.policyEffect).toBe("require_hitl");
    expect(updatedRecord.status).toBe("suspended");
    expect(updatedRecord.prevChecksum).toBe(record.auditChecksum);
    expect(updatedRecord.auditChecksum).not.toBe(record.auditChecksum);

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F07_API_BASE}/${record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleted.res.status).toBe(200);
    expect(deleted.res.body).toEqual({ deleted: true, id: record.id });

    const missing = await invokeRoute(route, {
      method: "GET",
      path: `${F07_API_BASE}/${record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(missing.res.status).toBe(404);
  });

  it("enforces the ReBAC role-action decision matrix accurately", async () => {
    const cases: Array<{
      key: string;
      role: "viewer" | "operator" | "admin";
      action: "read" | "click" | "submit_form" | "download" | "delete" | "payment";
      expectedEffect: "allow" | "deny" | "require_hitl";
    }> = [
      { key: "matrix-01", role: "viewer", action: "read", expectedEffect: "allow" },
      { key: "matrix-02", role: "viewer", action: "click", expectedEffect: "deny" },
      { key: "matrix-03", role: "viewer", action: "delete", expectedEffect: "deny" },
      { key: "matrix-04", role: "operator", action: "download", expectedEffect: "allow" },
      { key: "matrix-05", role: "operator", action: "delete", expectedEffect: "require_hitl" },
      { key: "matrix-06", role: "operator", action: "payment", expectedEffect: "require_hitl" },
      { key: "matrix-07", role: "admin", action: "delete", expectedEffect: "allow" },
      { key: "matrix-08", role: "admin", action: "payment", expectedEffect: "require_hitl" },
    ];

    for (const tc of cases) {
      const resp = await invokeRoute(route, {
        method: "POST",
        path: F07_API_BASE,
        headers: { "x-api-key": tenantAKey },
        body: {
          schemaVersion: "internal.core.v1",
          idempotencyKey: tc.key,
          siteOrigin: "https://portal.example.com",
          action: tc.action,
          principalRole: tc.role,
        },
      });
      expect(resp.res.status).toBe(201);
      expect((resp.res.body as PerSitePolicyRecord).policyEffect).toBe(tc.expectedEffect);
    }
  });

  it("signs durable webhook deliveries with HMAC-SHA256 and computes exponential jitter backoff", async () => {
    const resp = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-webhook-0001",
        siteOrigin: "https://billing.example.com",
        action: "payment",
        principalRole: "admin",
        webhookTargetUrl: "https://hooks.example.com/rebac-events",
        maxRetries: 4,
      },
    });

    expect(resp.res.status).toBe(201);
    const record = resp.res.body as PerSitePolicyRecord;
    expect(record.deliveries).toHaveLength(1);
    expect(record.backoffScheduleMs).toHaveLength(4);
    expect(record.backoffScheduleMs[0]).toBeGreaterThanOrEqual(250);
    expect(record.backoffScheduleMs[3]).toBeGreaterThan(record.backoffScheduleMs[0] ?? 0);

    const delivery = record.deliveries[0];
    expect(delivery).toBeDefined();
    expect(record.signingPayload).toBeDefined();
    if (delivery && record.signingPayload) {
      expect(delivery.targetUrl).toBe("https://hooks.example.com/rebac-events");
      expect(
        verifyHmacSha256Hex(VALID_SIGNING_SECRET, record.signingPayload, delivery.signatureHex),
      ).toBe(true);
      expect(
        verifyHmacSha256Hex("wrong_secret_value_0123456789abcdef", record.signingPayload, delivery.signatureHex),
      ).toBe(false);
    }
  });

  it("cascades DELETE to advance_grok_f07_deliveries while preserving immutable usage ledger", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-cascade-0001",
        siteOrigin: "https://admin.example.com",
        action: "delete",
        principalRole: "admin",
        webhookTargetUrl: "https://hooks.example.com/cascade",
      },
    });

    expect(created.res.status).toBe(201);
    const policyId = (created.res.body as PerSitePolicyRecord).id;

    const beforeDeliveries = db
      .prepare("SELECT COUNT(*) AS cnt FROM advance_grok_f07_deliveries WHERE policy_id = ?")
      .get(policyId) as { cnt: number };
    expect(beforeDeliveries.cnt).toBe(1);
    expect(getTenantUsageTotal(db, "tenant-a", F07_FEATURE_ID)).toBe(2);

    const delResp = await invokeRoute(route, {
      method: "DELETE",
      path: `${F07_API_BASE}/${policyId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(delResp.res.status).toBe(200);

    const afterDeliveries = db
      .prepare("SELECT COUNT(*) AS cnt FROM advance_grok_f07_deliveries WHERE policy_id = ?")
      .get(policyId) as { cnt: number };
    expect(afterDeliveries.cnt).toBe(0);
    expect(getTenantUsageTotal(db, "tenant-a", F07_FEATURE_ID)).toBe(3);
  });

  it("replays identical idempotency key with 200 and rejects divergent payload with 409", async () => {
    const first = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-idem-0001",
        siteOrigin: "https://shop.example.com",
        action: "click",
        principalRole: "operator",
      },
    });
    expect(first.res.status).toBe(201);
    const firstRecord = first.res.body as PerSitePolicyRecord;

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-idem-0001",
        siteOrigin: "https://shop.example.com",
        action: "click",
        principalRole: "operator",
      },
    });
    expect(replay.res.status).toBe(200);
    const replayRecord = replay.res.body as PerSitePolicyRecord;
    expect(replayRecord.id).toBe(firstRecord.id);
    expect(replayRecord.idempotentReplay).toBe(true);

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-idem-0001",
        siteOrigin: "https://shop.example.com",
        action: "delete",
        principalRole: "operator",
      },
    });
    expect(conflict.res.status).toBe(409);
    expect((conflict.res.body as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("rejects stale expectedVersion with 409 optimistic locking conflict", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-lock-0001",
        siteOrigin: "https://docs.example.com",
        action: "read",
        principalRole: "viewer",
      },
    });
    const policyId = (created.res.body as PerSitePolicyRecord).id;

    const firstPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F07_API_BASE}/${policyId}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "suspended" },
    });
    expect(firstPatch.res.status).toBe(200);

    const stalePatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F07_API_BASE}/${policyId}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "active" },
    });
    expect(stalePatch.res.status).toBe(409);
    expect((stalePatch.res.body as { code: string }).code).toBe("VERSION_CONFLICT");
  });

  it("blocks cross-tenant IDOR access with 404 across GET, PATCH, DELETE, and list", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-idor-0001",
        siteOrigin: "https://private.example.com",
        action: "read",
        principalRole: "admin",
      },
    });
    const policyId = (created.res.body as PerSitePolicyRecord).id;

    const crossGet = await invokeRoute(route, {
      method: "GET",
      path: `${F07_API_BASE}/${policyId}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(crossGet.res.status).toBe(404);

    const crossPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F07_API_BASE}/${policyId}`,
      headers: { "x-api-key": tenantBKey },
      body: { expectedVersion: 1, status: "suspended" },
    });
    expect(crossPatch.res.status).toBe(404);

    const crossDelete = await invokeRoute(route, {
      method: "DELETE",
      path: `${F07_API_BASE}/${policyId}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(crossDelete.res.status).toBe(404);

    const tenantBList = await invokeRoute(route, {
      method: "GET",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantBKey },
    });
    expect(tenantBList.res.status).toBe(200);
    expect((tenantBList.res.body as { items: PerSitePolicyRecord[] }).items).toHaveLength(0);
  });

  it("rejects spoofed identity headers with 403 and unauthenticated calls with 401", async () => {
    const spoofed = await invokeRoute(route, {
      method: "GET",
      path: F07_API_BASE,
      headers: {
        "x-api-key": tenantAKey,
        "x-tenant-id": "tenant-b",
      },
    });
    expect(spoofed.res.status).toBe(403);
    expect((spoofed.res.body as { code: string }).code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");

    const unauth = await invokeRoute(route, {
      method: "GET",
      path: F07_API_BASE,
    });
    expect(unauth.res.status).toBe(401);
    expect((unauth.res.body as { code: string }).code).toBe("UNAUTHENTICATED");

    const forbiddenWrite = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAReadOnlyKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-readonly-0001",
        siteOrigin: "https://readonly.example.com",
        action: "read",
        principalRole: "viewer",
      },
    });
    expect(forbiddenWrite.res.status).toBe(403);
    expect((forbiddenWrite.res.body as { code: string }).code).toBe("FORBIDDEN_PERMISSION");
  });

  it("enforces tenant rate limiting with 429 and Retry-After header", async () => {
    const tightRoute = createPerSitePolicyRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
      limiter: new TenantTokenBucketLimiter(1, 0.001),
    });

    const first = await invokeRoute(tightRoute, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-rate-0001",
        siteOrigin: "https://rate.example.com",
        action: "read",
        principalRole: "viewer",
      },
    });
    expect(first.res.status).toBe(201);

    const second = await invokeRoute(tightRoute, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-rate-0002",
        siteOrigin: "https://rate.example.com",
        action: "read",
        principalRole: "viewer",
      },
    });
    expect(second.res.status).toBe(429);
    expect((second.res.body as { code: string }).code).toBe("RATE_LIMITED");
    expect(Number(second.res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("activates circuit breaker degraded fallback and escalates mutating actions", async () => {
    const firstDegraded = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-cb-0001",
        siteOrigin: "https://cb.example.com",
        action: "click",
        principalRole: "operator",
        simulatePoolDegraded: true,
      },
    });
    expect(firstDegraded.res.status).toBe(201);
    const rec1 = firstDegraded.res.body as PerSitePolicyRecord;
    expect(rec1.status).toBe("degraded_fallback");
    expect(rec1.degradedFallbackUsed).toBe(true);
    expect(rec1.policyEffect).toBe("require_hitl");

    const secondDegraded = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-cb-0002",
        siteOrigin: "https://cb.example.com",
        action: "submit_form",
        principalRole: "admin",
        simulatePoolDegraded: true,
      },
    });
    expect(secondDegraded.res.status).toBe(201);

    const health = await invokeRoute(route, {
      method: "GET",
      path: `${F07_API_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(health.res.status).toBe(200);
    expect((health.res.body as { circuitState: string }).circuitState).toBe("open");

    const openCircuitCall = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-cb-0003",
        siteOrigin: "https://cb.example.com",
        action: "download",
        principalRole: "admin",
      },
    });
    expect(openCircuitCall.res.status).toBe(201);
    const rec3 = openCircuitCall.res.body as PerSitePolicyRecord;
    expect(rec3.status).toBe("degraded_fallback");
    expect(rec3.degradedFallbackUsed).toBe(true);
    expect(rec3.policyEffect).toBe("require_hitl");
  });

  it("supports /api/v2/r15-f07 alias and returns PASS for unmatched paths or methods", async () => {
    const aliasHealth = await invokeRoute(route, {
      method: "GET",
      path: `${F07_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(aliasHealth.res.status).toBe(200);
    expect((aliasHealth.res.body as { featureId: string }).featureId).toBe(F07_FEATURE_ID);

    const aliasCreate = await invokeRoute(route, {
      method: "POST",
      path: F07_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-alias-0001",
        siteOrigin: "https://alias.example.com",
        action: "read",
        principalRole: "viewer",
      },
    });
    expect(aliasCreate.res.status).toBe(201);
    const aliasId = (aliasCreate.res.body as PerSitePolicyRecord).id;

    const aliasGet = await invokeRoute(route, {
      method: "GET",
      path: `${F07_ALIAS_BASE}/${aliasId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(aliasGet.res.status).toBe(200);

    const unmatchedPath = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated-endpoint",
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedPath.result).toBe(PASS);

    const unmatchedMethod = await invokeRoute(route, {
      method: "PUT",
      path: `${F07_ALIAS_BASE}/${aliasId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedMethod.result).toBe(PASS);
  });

  it("applies per-site wildcard and subdomain SQLite rules by priority before default ReBAC matrix", async () => {
    expect(matchSitePattern("https://billing.corp.example.com", "https://*.corp.example.com")).toBe(
      true,
    );
    expect(matchSitePattern("https://evilcorp.example.com", "https://*.corp.example.com")).toBe(
      false,
    );
    expect(matchSitePattern("https://any.domain.org", "*")).toBe(true);

    const lowRule = await invokeRoute(route, {
      method: "POST",
      path: `${F07_API_BASE}/rules`,
      headers: { "x-api-key": tenantAKey },
      body: {
        sitePattern: "*",
        principalRole: "operator",
        action: "click",
        effect: "require_hitl",
        priority: 100,
      },
    });
    expect(lowRule.res.status).toBe(201);

    const highRule = await invokeRoute(route, {
      method: "POST",
      path: `${F07_API_BASE}/rules`,
      headers: { "x-api-key": tenantAKey },
      body: {
        sitePattern: "https://*.corp.example.com",
        principalRole: "operator",
        action: "click",
        effect: "deny",
        priority: 500,
      },
    });
    expect(highRule.res.status).toBe(201);
    const highRuleBody = highRule.res.body as PerSiteRuleRecord;

    const listedRules = await invokeRoute(route, {
      method: "GET",
      path: `${F07_ALIAS_BASE}/rules`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listedRules.res.status).toBe(200);
    expect((listedRules.res.body as { items: PerSiteRuleRecord[] }).items).toHaveLength(2);

    const evaluatedSubdomain = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-rule-sub-0001",
        siteOrigin: "https://treasury.corp.example.com",
        action: "click",
        principalRole: "operator",
      },
    });
    expect(evaluatedSubdomain.res.status).toBe(201);
    const subRec = evaluatedSubdomain.res.body as PerSitePolicyRecord;
    expect(subRec.policyEffect).toBe("deny");
    expect(subRec.matchedRuleId).toBe(highRuleBody.ruleId);
    expect(subRec.matchedSitePattern).toBe("https://*.corp.example.com");

    const delRule = await invokeRoute(route, {
      method: "DELETE",
      path: `${F07_API_BASE}/rules/${highRuleBody.ruleId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(delRule.res.status).toBe(200);
    expect(delRule.res.body).toEqual({ deleted: true, ruleId: highRuleBody.ruleId });
  });

  it("isolates per-downstream-target circuit breakers (Target A trips after 5 failures while Target B stays closed)", async () => {
    const policyAResp = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-iso-target-a",
        siteOrigin: "https://app-a.example.com",
        action: "click",
        principalRole: "operator",
        webhookTargetUrl: "https://hooks-a.example.com/events",
      },
    });
    const policyAId = (policyAResp.res.body as PerSitePolicyRecord).id;

    const policyBResp = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-iso-target-b",
        siteOrigin: "https://app-b.example.com",
        action: "click",
        principalRole: "operator",
        webhookTargetUrl: "https://hooks-b.example.com/events",
      },
    });
    const policyBId = (policyBResp.res.body as PerSitePolicyRecord).id;

    for (let attempt = 2; attempt <= 6; attempt += 1) {
      const failResp = await invokeRoute(route, {
        method: "POST",
        path: `${F07_API_BASE}/${policyAId}/dispatch`,
        headers: { "x-api-key": tenantAKey },
        body: { attemptNumber: attempt, simulateTargetFailure: true },
      });
      expect(failResp.res.status).toBe(503);
      const envBody = failResp.res.body as Ses2ErrorEnvelope;
      expect(envBody.code).toBe("OWN19_PROVIDER_UNAVAILABLE");
      expect(envBody.retryable).toBe(true);
    }

    // 6th call (attempt 7) on Target A should be short-circuited by open breaker even without simulateTargetFailure
    const openResp = await invokeRoute(route, {
      method: "POST",
      path: `${F07_API_BASE}/${policyAId}/dispatch`,
      headers: { "x-api-key": tenantAKey },
      body: { attemptNumber: 7 },
    });
    expect(openResp.res.status).toBe(503);
    const openEnv = openResp.res.body as Ses2ErrorEnvelope;
    expect(openEnv.code).toBe("OWN19_PROVIDER_UNAVAILABLE");
    expect(openEnv.degraded_fallback_used).toBe(true);

    // Target B remains closed and dispatches cleanly
    const targetBDispatch = await invokeRoute(route, {
      method: "POST",
      path: `${F07_ALIAS_BASE}/${policyBId}/dispatch`,
      headers: { "x-api-key": tenantAKey },
      body: { attemptNumber: 2 },
    });
    expect(targetBDispatch.res.status).toBe(201);
    const bResult = targetBDispatch.res.body as DispatchDeliveryResult;
    expect(bResult.circuitState).toBe("closed");
    expect(bResult.targetOrigin).toBe("https://hooks-b.example.com");
    expect(bResult.idempotentReplay).toBe(false);
  });

  it("enforces durable webhook dispatch idempotency with 0 duplicate side effects on attempt retries", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-dispatch-idem-0001",
        siteOrigin: "https://checkout.example.com",
        action: "payment",
        principalRole: "admin",
        webhookTargetUrl: "https://hooks-idem.example.com/notify",
      },
    });
    const policyId = (created.res.body as PerSitePolicyRecord).id;

    const firstDispatch = await invokeRoute(route, {
      method: "POST",
      path: `${F07_API_BASE}/${policyId}/dispatch`,
      headers: { "x-api-key": tenantAKey },
      body: { attemptNumber: 2 },
    });
    expect(firstDispatch.res.status).toBe(201);
    const firstBody = firstDispatch.res.body as DispatchDeliveryResult;
    expect(firstBody.idempotentReplay).toBe(false);
    expect(
      verifyHmacSha256Hex(
        VALID_SIGNING_SECRET,
        firstBody.signingPayload,
        firstBody.delivery.signatureHex,
      ),
    ).toBe(true);

    const retryDispatch = await invokeRoute(route, {
      method: "POST",
      path: `${F07_API_BASE}/${policyId}/dispatch`,
      headers: { "x-api-key": tenantAKey },
      body: { attemptNumber: 2 },
    });
    expect(retryDispatch.res.status).toBe(200);
    const retryBody = retryDispatch.res.body as DispatchDeliveryResult;
    expect(retryBody.idempotentReplay).toBe(true);
    expect(retryBody.delivery.deliveryId).toBe(firstBody.delivery.deliveryId);

    const rowCount = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM advance_grok_f07_deliveries WHERE policy_id = ? AND attempt_number = 2",
      )
      .get(policyId) as { cnt: number };
    expect(rowCount.cnt).toBe(1);
  });

  it("verifies tamper-evident SHA-256 audit chain via GET /audit/verify and detects direct SQLite tampering", async () => {
    const first = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-audit-0001",
        siteOrigin: "https://audit1.example.com",
        action: "read",
        principalRole: "viewer",
      },
    });
    expect(first.res.status).toBe(201);
    const firstId = (first.res.body as PerSitePolicyRecord).id;

    const second = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-audit-0002",
        siteOrigin: "https://audit2.example.com",
        action: "click",
        principalRole: "operator",
      },
    });
    expect(second.res.status).toBe(201);

    const cleanVerify = await invokeRoute(route, {
      method: "GET",
      path: `${F07_API_BASE}/audit/verify`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(cleanVerify.res.status).toBe(200);
    expect(cleanVerify.res.body as AuditChainVerificationResult).toEqual({
      valid: true,
      checkedCount: 2,
      brokenRecordId: null,
    });

    // Directly tamper with SQLite row without recomputing checksum chain
    db.prepare("UPDATE advance_grok_core_f07_state_f07 SET status = 'tampered' WHERE id = ?").run(
      firstId,
    );

    const tamperedVerify = await invokeRoute(route, {
      method: "GET",
      path: `${F07_ALIAS_BASE}/audit/verify`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(tamperedVerify.res.status).toBe(200);
    const tamperedBody = tamperedVerify.res.body as AuditChainVerificationResult;
    expect(tamperedBody.valid).toBe(false);
    expect(tamperedBody.brokenRecordId).toBe(firstId);
  });

  it("streams FR02 SSE CloudEvents progress frames via GET /:id/stream and serves /healthz", async () => {
    const healthz = await invokeRoute(route, {
      method: "GET",
      path: `${F07_ALIAS_BASE}/healthz`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(healthz.res.status).toBe(200);
    expect((healthz.res.body as { ok: boolean; featureId: string }).ok).toBe(true);
    expect((healthz.res.body as { featureId: string }).featureId).toBe(F07_FEATURE_ID);

    const created = await invokeRoute(route, {
      method: "POST",
      path: F07_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "f07-sse-0001",
        siteOrigin: "https://stream.example.com",
        action: "read",
        principalRole: "viewer",
        webhookTargetUrl: "https://hooks-sse.example.com/events",
      },
    });
    const policyId = (created.res.body as PerSitePolicyRecord).id;

    const sseResp = await invokeRoute(route, {
      method: "GET",
      path: `${F07_API_BASE}/${policyId}/stream`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(sseResp.res.status).toBe(200);
    expect(sseResp.res.headers["content-type"]).toContain("text/event-stream");
    expect(typeof sseResp.res.body).toBe("string");
    const sseText = sseResp.res.body as string;
    expect(sseText).toContain("event: policy.evaluated");
    expect(sseText).toContain(`event: ${F07_EVENT_TYPE}`);
    expect(sseText).toContain("event: delivery.status");
    expect(sseText).toContain("event: stream.complete");
  });

  it("meets sustained trigger throughput SLA (>= 167 ops/sec) and < 500ms degraded fallback latency", () => {
    const perfService = new PerSitePolicyService(db, {
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
      limiter: new TenantTokenBucketLimiter(10_000, 10_000),
    });

    const totalOps = 200;
    const startMs = performance.now();
    for (let i = 0; i < totalOps; i += 1) {
      const res = perfService.createPolicy("tenant-perf", {
        schemaVersion: "internal.core.v1",
        idempotencyKey: `perf-op-${i}`,
        siteOrigin: "https://sla.example.com",
        action: "read",
        principalRole: "viewer",
        maxRetries: 1,
      });
      expect(res.ok).toBe(true);
    }
    const elapsedSec = Math.max((performance.now() - startMs) / 1000, 0.001);
    const opsPerSec = totalOps / elapsedSec;
    expect(opsPerSec).toBeGreaterThanOrEqual(167);

    const fallbackStartMs = performance.now();
    const fallbackRes = perfService.createPolicy("tenant-perf", {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "perf-degraded-fallback",
      siteOrigin: "https://sla.example.com",
      action: "click",
      principalRole: "operator",
      maxRetries: 1,
      simulatePoolDegraded: true,
    });
    const fallbackElapsedMs = performance.now() - fallbackStartMs;
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackElapsedMs).toBeLessThan(500);
    expect(perfService.getRecentSpans(50).length).toBeGreaterThan(0);
  });
});
