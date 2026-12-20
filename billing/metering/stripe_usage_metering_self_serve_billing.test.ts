import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { json, readBody } from "../../server/harness/http.ts";
import { getTenantUsageTotal, openBatch4Db } from "../../server/prod/batch4-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createBillingMeteringRoute } from "../../server/routes/stripe-usage-metering-self-serve-billing.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F20_ALIAS_BASE,
  F20_API_BASE,
  F20_FEATURE_ID,
  PLAN_TIER_QUOTAS,
} from "./stripe_usage_metering_self_serve_billing_schema.ts";
import {
  signStripeWebhookPayload,
  STRIPE_WEBHOOK_SECRET_ENV,
} from "./stripe_usage_metering_self_serve_billing_service.ts";

const TEST_STRIPE_WEBHOOK_SECRET =
  "9f4e2a7c1d8b6053e1a9f0c4b2d7e8a13c5f9b0d4e2a6c8f1b3d5e7a9c0f2b4d";

interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  rawBody: string;
  jsonBody: unknown;
  passed: boolean;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  },
): Promise<CapturedResponse> {
  const rawPayload =
    options.rawBody !== undefined
      ? options.rawBody
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : "";

  const reqStream = Readable.from(rawPayload.length > 0 ? [Buffer.from(rawPayload, "utf8")] : []);
  const normalizedHeaders: Record<string, string> = {};
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
  }
  const req = Object.assign(reqStream, {
    method: options.method,
    url: options.path,
    headers: normalizedHeaders,
  }) as unknown as IncomingMessage;

  let statusCode = 200;
  const responseHeaders: Record<string, string> = {};
  let endedBody = "";
  let headersSent = false;
  let writableEnded = false;

  const mockRes = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return writableEnded;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return mockRes;
    },
    getHeader(name: string) {
      return responseHeaders[name.toLowerCase()];
    },
    writeHead(code: number, headers?: Record<string, string | number | readonly string[]>) {
      statusCode = code;
      headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          responseHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
        }
      }
      return mockRes;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        endedBody += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      headersSent = true;
      writableEnded = true;
      return mockRes;
    },
  } as unknown as ServerResponse;

  const url = new URL(`http://127.0.0.1${options.path}`);
  const ctx: RouteContext = {
    req,
    res: mockRes,
    url,
    path: url.pathname,
    method: options.method,
    auth: { kind: "loopback", scopes: [] },
    json,
    readBody,
  };

  const result = await handler(ctx);
  let jsonBody: unknown = null;
  if (endedBody.length > 0) {
    try {
      jsonBody = JSON.parse(endedBody);
    } catch {
      jsonBody = null;
    }
  }

  return {
    status: statusCode,
    headers: responseHeaders,
    rawBody: endedBody,
    jsonBody,
    passed: result === PASS,
  };
}

function setupFixture(overrides?: {
  rateLimiterCapacity?: number;
  rateLimiterRefillPerSec?: number;
  env?: Record<string, string | undefined>;
}) {
  const db = openBatch4Db(":memory:");
  const tenantAKey = provisionApiKey(db, {
    tenantId: "tenant_alpha",
    actorId: "actor_alpha",
    roles: ["member"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantBKey = provisionApiKey(db, {
    tenantId: "tenant_beta",
    actorId: "actor_beta",
    roles: ["member"],
    permissions: ["r15:read", "r15:write"],
  });
  const readOnlyKey = provisionApiKey(db, {
    tenantId: "tenant_alpha",
    actorId: "actor_readonly",
    roles: ["viewer"],
    permissions: ["r15:read"],
  });

  const env: Record<string, string | undefined> = overrides?.env ?? {
    [STRIPE_WEBHOOK_SECRET_ENV]: TEST_STRIPE_WEBHOOK_SECRET,
  };

  const route = createBillingMeteringRoute({
    db,
    env,
    rateLimiterCapacity: overrides?.rateLimiterCapacity,
    rateLimiterRefillPerSec: overrides?.rateLimiterRefillPerSec,
  });

  return { db, route, tenantAKey, tenantBKey, readOnlyKey };
}

describe("R15-F20 Stripe/Usage Metering & Self-Serve Billing", () => {
  it("1. executes full SQLite CRUD lifecycle with cursor pagination", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const create1 = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        idempotencyKey: "idem-crud-0001",
        planTier: "free",
        billingWindow: "2026-12",
      },
    });
    expect(create1.status).toBe(201);
    const created1 = (create1.jsonBody as { data: { id: string; quotaLimit: number; version: number } }).data;
    expect(created1.quotaLimit).toBe(PLAN_TIER_QUOTAS.free);
    expect(created1.version).toBe(1);

    const create2 = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        idempotencyKey: "idem-crud-0002",
        planTier: "pro",
        billingWindow: "2026-12",
      },
    });
    expect(create2.status).toBe(201);

    const page1 = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}?limit=1`,
      headers,
    });
    expect(page1.status).toBe(200);
    const page1Body = page1.jsonBody as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(page1Body.items).toHaveLength(1);
    expect(page1Body.nextCursor).toBeTruthy();

    const page2 = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}?limit=1&cursor=${encodeURIComponent(page1Body.nextCursor!)}`,
      headers,
    });
    expect(page2.status).toBe(200);
    const page2Body = page2.jsonBody as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(page2Body.items).toHaveLength(1);
    expect(page2Body.items[0]!.id).not.toBe(page1Body.items[0]!.id);

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}/${created1.id}`,
      headers,
    });
    expect(fetched.status).toBe(200);

    const upgraded = await invokeRoute(route, {
      method: "PATCH",
      path: `${F20_API_BASE}/${created1.id}`,
      headers,
      body: { expectedVersion: 1, planTier: "team" },
    });
    expect(upgraded.status).toBe(200);
    const upgradedData = (upgraded.jsonBody as { data: { planTier: string; quotaLimit: number; version: number } }).data;
    expect(upgradedData.planTier).toBe("team");
    expect(upgradedData.quotaLimit).toBe(PLAN_TIER_QUOTAS.team);
    expect(upgradedData.version).toBe(2);

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F20_API_BASE}/${created1.id}`,
      headers,
    });
    expect(deleted.status).toBe(200);

    const afterDelete = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}/${created1.id}`,
      headers,
    });
    expect(afterDelete.status).toBe(404);
  });

  it("2. aggregates windowed usage in SQLite and enforces plan quotas", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        idempotencyKey: "idem-usage-0001",
        planTier: "free",
        billingWindow: "2026-12",
      },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    const w1 = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/usage`,
      headers,
      body: {
        entitlementId,
        windowStart: "2026-12-01T00:00:00Z",
        windowEnd: "2026-12-01T01:00:00Z",
        metricName: "api.requests",
        units: 600,
      },
    });
    expect(w1.status).toBe(201);
    expect((w1.jsonBody as { totalWindowUnits: number }).totalWindowUnits).toBe(600);

    const w2 = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/usage`,
      headers,
      body: {
        entitlementId,
        windowStart: "2026-12-01T01:00:00Z",
        windowEnd: "2026-12-01T02:00:00Z",
        metricName: "api.requests",
        units: 350,
      },
    });
    expect(w2.status).toBe(201);
    expect((w2.jsonBody as { totalWindowUnits: number }).totalWindowUnits).toBe(950);

    // Exceeds free tier 1,000 limit
    const exceeded = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/usage`,
      headers,
      body: {
        entitlementId,
        windowStart: "2026-12-01T02:00:00Z",
        windowEnd: "2026-12-01T03:00:00Z",
        metricName: "api.requests",
        units: 100,
      },
    });
    expect(exceeded.status).toBe(402);
    expect((exceeded.jsonBody as { code: string }).code).toBe("QUOTA_EXCEEDED");
  });

  it("3. serves cached entitlement checks under 10ms SLA and invalidates cache on usage write", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        idempotencyKey: "idem-cache-0001",
        planTier: "free",
        billingWindow: "2026-12",
      },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    // First check populates cache
    const first = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/entitlements/check`,
      headers,
      body: { entitlementId, requestedUnits: 250 },
    });
    expect(first.status).toBe(200);
    const firstBody = first.jsonBody as {
      allowed: boolean;
      remainingUnits: number;
      cacheHit: boolean;
      latencyMs: number;
    };
    expect(firstBody.allowed).toBe(true);
    expect(firstBody.remainingUnits).toBe(1_000);
    expect(firstBody.cacheHit).toBe(false);

    // Second check hits cache with < 10ms SLA
    const second = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/entitlements/check`,
      headers,
      body: { entitlementId, requestedUnits: 250 },
    });
    expect(second.status).toBe(200);
    const secondBody = second.jsonBody as {
      allowed: boolean;
      remainingUnits: number;
      cacheHit: boolean;
      latencyMs: number;
    };
    expect(secondBody.allowed).toBe(true);
    expect(secondBody.cacheHit).toBe(true);
    expect(secondBody.latencyMs).toBeLessThan(10);

    // Record usage invalidates cache immediately
    await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/usage`,
      headers,
      body: {
        entitlementId,
        windowStart: "2026-12-01T00:00:00Z",
        windowEnd: "2026-12-01T01:00:00Z",
        metricName: "tokens.billable",
        units: 900,
      },
    });

    const third = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/entitlements/check`,
      headers,
      body: { entitlementId, requestedUnits: 250 },
    });
    expect(third.status).toBe(200);
    const thirdBody = third.jsonBody as {
      allowed: boolean;
      remainingUnits: number;
      cacheHit: boolean;
    };
    expect(thirdBody.cacheHit).toBe(false);
    expect(thirdBody.remainingUnits).toBe(100);
    expect(thirdBody.allowed).toBe(false);
  });

  it("4. verifies real Stripe-Signature HMAC-SHA256 webhook and upgrades plan tier", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        idempotencyKey: "idem-stripe-0001",
        planTier: "free",
        billingWindow: "2026-12",
      },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    const webhookPayload = JSON.stringify({
      eventId: "evt_stripe_9001",
      type: "customer.subscription.updated",
      entitlementId,
      newPlanTier: "enterprise",
    });
    const sigHeader = signStripeWebhookPayload(TEST_STRIPE_WEBHOOK_SECRET, webhookPayload);

    const hookRes = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/webhooks/stripe`,
      headers: {
        ...headers,
        "stripe-signature": sigHeader,
      },
      rawBody: webhookPayload,
    });
    expect(hookRes.status).toBe(200);
    const hookBody = hookRes.jsonBody as {
      verified: boolean;
      data: { planTier: string; quotaLimit: number; stripeEventId: string };
    };
    expect(hookBody.verified).toBe(true);
    expect(hookBody.data.planTier).toBe("enterprise");
    expect(hookBody.data.quotaLimit).toBe(PLAN_TIER_QUOTAS.enterprise);
    expect(hookBody.data.stripeEventId).toBe("evt_stripe_9001");
  });

  it("5. handles Stripe subscription deletion and invoice.paid reactivation", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        idempotencyKey: "idem-stripe-0002",
        planTier: "pro",
        billingWindow: "2026-12",
      },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    const deletePayload = JSON.stringify({
      eventId: "evt_stripe_del_01",
      type: "customer.subscription.deleted",
      entitlementId,
    });
    const delRes = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/webhooks/stripe`,
      headers: {
        ...headers,
        "stripe-signature": signStripeWebhookPayload(TEST_STRIPE_WEBHOOK_SECRET, deletePayload),
      },
      rawBody: deletePayload,
    });
    expect(delRes.status).toBe(200);
    expect((delRes.jsonBody as { data: { status: string } }).data.status).toBe("canceled");

    const paidPayload = JSON.stringify({
      eventId: "evt_stripe_paid_02",
      type: "invoice.paid",
      entitlementId,
    });
    const paidRes = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/webhooks/stripe`,
      headers: {
        ...headers,
        "stripe-signature": signStripeWebhookPayload(TEST_STRIPE_WEBHOOK_SECRET, paidPayload),
      },
      rawBody: paidPayload,
    });
    expect(paidRes.status).toBe(200);
    expect((paidRes.jsonBody as { data: { status: string } }).data.status).toBe("active");
  });

  it("6. rejects tampered Stripe-Signature with 401", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        idempotencyKey: "idem-stripe-tamper",
        planTier: "free",
        billingWindow: "2026-12",
      },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    const webhookPayload = JSON.stringify({
      eventId: "evt_tampered_01",
      type: "customer.subscription.updated",
      entitlementId,
      newPlanTier: "enterprise",
    });
    const wrongSecret =
      "aa11bb22cc33dd44ee55ff6600112233445566778899aabbccddeeff00112233";
    const badSig = signStripeWebhookPayload(wrongSecret, webhookPayload);

    const res = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/webhooks/stripe`,
      headers: {
        ...headers,
        "stripe-signature": badSig,
      },
      rawBody: webhookPayload,
    });
    expect(res.status).toBe(401);
    expect((res.jsonBody as { code: string }).code).toBe("INVALID_STRIPE_SIGNATURE");
  });

  it("7. rejects expired Stripe-Signature outside 300s replay window with 401", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        idempotencyKey: "idem-stripe-expired",
        planTier: "free",
        billingWindow: "2026-12",
      },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    const webhookPayload = JSON.stringify({
      eventId: "evt_expired_01",
      type: "invoice.paid",
      entitlementId,
    });
    const staleTimestamp = Math.floor(Date.now() / 1000) - 600;
    const expiredSig = signStripeWebhookPayload(
      TEST_STRIPE_WEBHOOK_SECRET,
      webhookPayload,
      staleTimestamp,
    );

    const res = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/webhooks/stripe`,
      headers: {
        ...headers,
        "stripe-signature": expiredSig,
      },
      rawBody: webhookPayload,
    });
    expect(res.status).toBe(401);
    expect((res.jsonBody as { code: string }).code).toBe("STRIPE_SIGNATURE_EXPIRED");
  });

  it("8. enforces optimistic locking and returns 409 on stale expectedVersion", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        idempotencyKey: "idem-lock-0001",
        planTier: "free",
        billingWindow: "2026-12",
      },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    const firstPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F20_API_BASE}/${entitlementId}`,
      headers,
      body: { expectedVersion: 1, planTier: "pro" },
    });
    expect(firstPatch.status).toBe(200);

    const stalePatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F20_API_BASE}/${entitlementId}`,
      headers,
      body: { expectedVersion: 1, planTier: "enterprise" },
    });
    expect(stalePatch.status).toBe(409);
    expect((stalePatch.jsonBody as { code: string }).code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("9. supports idempotency replay (200) and detects payload conflict (409)", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const payload = {
      idempotencyKey: "idem-replay-0001",
      planTier: "pro",
      billingWindow: "2026-12",
    };

    const first = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: payload,
    });
    expect(first.status).toBe(201);
    const firstId = (first.jsonBody as { data: { id: string } }).data.id;

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect((replay.jsonBody as { replayed: boolean; data: { id: string } }).replayed).toBe(true);
    expect((replay.jsonBody as { data: { id: string } }).data.id).toBe(firstId);

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: {
        ...payload,
        planTier: "enterprise",
      },
    });
    expect(conflict.status).toBe(409);
    expect((conflict.jsonBody as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("10. prevents cross-tenant IDOR with 404 across GET, PATCH, DELETE, and entitlement check", async () => {
    const { route, tenantAKey, tenantBKey } = setupFixture();

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers: { "x-api-key": tenantAKey.rawKey },
      body: {
        idempotencyKey: "idem-idor-0001",
        planTier: "team",
        billingWindow: "2026-12",
      },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    const bHeaders = { "x-api-key": tenantBKey.rawKey };
    const getB = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}/${entitlementId}`,
      headers: bHeaders,
    });
    expect(getB.status).toBe(404);

    const patchB = await invokeRoute(route, {
      method: "PATCH",
      path: `${F20_API_BASE}/${entitlementId}`,
      headers: bHeaders,
      body: { expectedVersion: 1, planTier: "enterprise" },
    });
    expect(patchB.status).toBe(404);

    const checkB = await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/entitlements/check`,
      headers: bHeaders,
      body: { entitlementId, requestedUnits: 1 },
    });
    expect(checkB.status).toBe(404);

    const delB = await invokeRoute(route, {
      method: "DELETE",
      path: `${F20_API_BASE}/${entitlementId}`,
      headers: bHeaders,
    });
    expect(delB.status).toBe(404);
  });

  it("11. rejects spoofed identity headers with 403", async () => {
    const { route, tenantAKey } = setupFixture();

    const res = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}/health`,
      headers: {
        "x-api-key": tenantAKey.rawKey,
        "x-tenant-id": "tenant_forged",
      },
    });
    expect(res.status).toBe(403);
    expect((res.jsonBody as { code: string }).code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("12. enforces authentication (401) and RBAC permissions (403)", async () => {
    const { route, readOnlyKey } = setupFixture();

    const unauth = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}/health`,
    });
    expect(unauth.status).toBe(401);

    const forbidden = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers: { "x-api-key": readOnlyKey.rawKey },
      body: {
        idempotencyKey: "idem-rbac-0001",
        planTier: "free",
        billingWindow: "2026-12",
      },
    });
    expect(forbidden.status).toBe(403);
    expect((forbidden.jsonBody as { code: string }).code).toBe("FORBIDDEN_PERMISSION");
  });

  it("13. enforces per-tenant token bucket rate limiting with 429 and Retry-After", async () => {
    const { route, tenantAKey } = setupFixture({
      rateLimiterCapacity: 2,
      rateLimiterRefillPerSec: 0.01,
    });
    const headers = { "x-api-key": tenantAKey.rawKey };

    const r1 = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: { idempotencyKey: "idem-rl-0001", planTier: "free", billingWindow: "2026-12" },
    });
    expect(r1.status).toBe(201);

    const r2 = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: { idempotencyKey: "idem-rl-0002", planTier: "free", billingWindow: "2026-12" },
    });
    expect(r2.status).toBe(201);

    const r3 = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: { idempotencyKey: "idem-rl-0003", planTier: "free", billingWindow: "2026-12" },
    });
    expect(r3.status).toBe(429);
    expect(r3.headers["retry-after"]).toBeTruthy();
  });

  it("14. triggers [SES-2] OWN14_PROVIDER_UNAVAILABLE degraded fallback and opens circuit breaker after 5 failures", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    for (let i = 1; i <= 5; i += 1) {
      const res = await invokeRoute(route, {
        method: "POST",
        path: F20_API_BASE,
        headers,
        body: {
          idempotencyKey: `idem-degraded-000${i}`,
          planTier: "pro",
          billingWindow: "2026-12",
          simulateStripeDegraded: true,
        },
      });
      expect(res.status).toBe(201);
      const body = res.jsonBody as {
        degradedFallbackUsed: boolean;
        ses2Error: { code: string; degraded_fallback_used: boolean };
      };
      expect(body.degradedFallbackUsed).toBe(true);
      expect(body.ses2Error.code).toBe("OWN14_PROVIDER_UNAVAILABLE");
      expect(body.ses2Error.degraded_fallback_used).toBe(true);
    }

    const health = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}/health`,
      headers,
    });
    expect(health.status).toBe(200);
    const healthBody = health.jsonBody as {
      status: string;
      circuitBreakerState: string;
      spanCount: number;
    };
    expect(healthBody.status).toBe("degraded");
    expect(healthBody.circuitBreakerState).toBe("open");
    expect(healthBody.spanCount).toBeGreaterThanOrEqual(5);
  });

  it("15. verifies SHA-256 audit chain and detects direct SQLite tampering", async () => {
    const { db, route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const c1 = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: { idempotencyKey: "idem-audit-0001", planTier: "free", billingWindow: "2026-11" },
    });
    const c2 = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: { idempotencyKey: "idem-audit-0002", planTier: "pro", billingWindow: "2026-12" },
    });
    expect(c1.status).toBe(201);
    expect(c2.status).toBe(201);
    const id2 = (c2.jsonBody as { data: { id: string } }).data.id;

    const validRes = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}/audit/verify`,
      headers,
    });
    expect(validRes.status).toBe(200);
    expect((validRes.jsonBody as { valid: boolean; checkedCount: number }).valid).toBe(true);
    expect((validRes.jsonBody as { checkedCount: number }).checkedCount).toBe(2);

    // Tamper with audit_checksum directly in SQLite
    db.prepare(
      `UPDATE advance_grok_billing_entitlements_f20 SET audit_checksum = ? WHERE id = ?`,
    ).run("f".repeat(64), id2);

    const tamperedRes = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}/audit/verify`,
      headers,
    });
    expect(tamperedRes.status).toBe(200);
    expect((tamperedRes.jsonBody as { valid: boolean; brokenAtId: string | null }).valid).toBe(false);
    expect((tamperedRes.jsonBody as { brokenAtId: string | null }).brokenAtId).toBe(id2);
  });

  it("16. streams SSE frames on GET /:id/stream", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: { idempotencyKey: "idem-sse-0001", planTier: "pro", billingWindow: "2026-12" },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    const streamRes = await invokeRoute(route, {
      method: "GET",
      path: `${F20_API_BASE}/${entitlementId}/stream`,
      headers,
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers["content-type"]).toContain("text/event-stream");
    expect(streamRes.rawBody).toContain("entitlement.snapshot");
    expect(streamRes.rawBody).toContain("usage.aggregated");
    expect(streamRes.rawBody).toContain("event: complete");
  });

  it("17. cascades usage window deletes while preserving immutable usage ledger", async () => {
    const { db, route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F20_API_BASE,
      headers,
      body: { idempotencyKey: "idem-cascade-0001", planTier: "pro", billingWindow: "2026-12" },
    });
    const entitlementId = (createRes.jsonBody as { data: { id: string } }).data.id;

    await invokeRoute(route, {
      method: "POST",
      path: `${F20_API_BASE}/usage`,
      headers,
      body: {
        entitlementId,
        windowStart: "2026-12-01T00:00:00Z",
        windowEnd: "2026-12-01T01:00:00Z",
        metricName: "compute.seconds",
        units: 420,
      },
    });

    const beforeWindows = db
      .prepare(`SELECT COUNT(*) AS cnt FROM advance_grok_f20_usage_windows WHERE entitlement_id = ?`)
      .get(entitlementId) as unknown as { cnt: number };
    expect(Number(beforeWindows.cnt)).toBe(1);

    const ledgerBeforeDelete = getTenantUsageTotal(db, "tenant_alpha", F20_FEATURE_ID);
    expect(ledgerBeforeDelete).toBe(421); // 1 create + 420 usage window

    const delRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F20_API_BASE}/${entitlementId}`,
      headers,
    });
    expect(delRes.status).toBe(200);

    const afterWindows = db
      .prepare(`SELECT COUNT(*) AS cnt FROM advance_grok_f20_usage_windows WHERE entitlement_id = ?`)
      .get(entitlementId) as unknown as { cnt: number };
    expect(Number(afterWindows.cnt)).toBe(0);

    // Immutable usage ledger retains history and records delete operation
    const ledgerAfterDelete = getTenantUsageTotal(db, "tenant_alpha", F20_FEATURE_ID);
    expect(ledgerAfterDelete).toBe(422);
  });

  it("18. supports /api/v2/r15-f20 alias and returns PASS for unmatched routes", async () => {
    const { route, tenantAKey } = setupFixture();
    const headers = { "x-api-key": tenantAKey.rawKey };

    const healthz = await invokeRoute(route, {
      method: "GET",
      path: `${F20_ALIAS_BASE}/healthz`,
      headers,
    });
    expect(healthz.status).toBe(200);
    expect((healthz.jsonBody as { featureId: string }).featureId).toBe(F20_FEATURE_ID);

    const created = await invokeRoute(route, {
      method: "POST",
      path: F20_ALIAS_BASE,
      headers,
      body: { idempotencyKey: "idem-alias-0001", planTier: "team", billingWindow: "2026-12" },
    });
    expect(created.status).toBe(201);
    const id = (created.jsonBody as { data: { id: string } }).data.id;

    const check = await invokeRoute(route, {
      method: "POST",
      path: `${F20_ALIAS_BASE}/entitlements/check`,
      headers,
      body: { entitlementId: id, requestedUnits: 100 },
    });
    expect(check.status).toBe(200);
    expect((check.jsonBody as { allowed: boolean }).allowed).toBe(true);

    const unmatched = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated-route",
      headers,
    });
    expect(unmatched.passed).toBe(true);
  });
});
