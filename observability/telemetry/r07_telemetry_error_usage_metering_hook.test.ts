import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch3Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch3-runtime.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { createTelemetryMeteringHookRoute } from "../../server/routes/r07-telemetry-error-usage-metering-hook.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F11_ALIAS_BASE,
  F11_API_BASE,
  F11_FEATURE_ID,
} from "./r07_telemetry_error_usage_metering_hook_schema.ts";
import {
  computePercentile,
  TelemetryMeteringHookService,
} from "./r07_telemetry_error_usage_metering_hook_service.ts";

interface CapturedResponse {
  status: number;
  body: unknown;
  headers: Map<string, string>;
}

function makeCtx(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): { ctx: RouteContext; captured: CapturedResponse } {
  const captured: CapturedResponse = {
    status: 200,
    body: undefined,
    headers: new Map<string, string>(),
  };
  const req = { headers } as unknown as IncomingMessage;
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string) {
      captured.headers.set(name.toLowerCase(), value);
    },
    end() {
      captured.status = res.statusCode;
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res,
    url: new URL(`http://localhost${path}`),
    path,
    method,
    auth: { kind: "loopback", scopes: ["client"] },
    json(_r, status, payload) {
      captured.status = status;
      captured.body = payload;
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
    },
    async readBody() {
      return body;
    },
  };
  return { ctx, captured };
}

describe("R15-F11 R07 Telemetry, Error & Usage Metering Hook (4-layer production)", () => {
  it("computes accurate latency percentiles", () => {
    expect(computePercentile([10, 20, 30, 40, 50, 100], 50)).toBe(30);
    expect(computePercentile([10, 20, 30, 40, 50, 100], 95)).toBe(100);
    expect(computePercentile([], 95)).toBe(0);
  });

  it("persists telemetry + child spans, supports cascading DELETE, optimistic locking, idempotency, alias, and immutable usage ledger", async () => {
    const db = openBatch3Db(":memory:");
    const keyA = provisionApiKey(db, {
      tenantId: "tenant_a",
      actorId: "op_a",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    });
    const keyB = provisionApiKey(db, {
      tenantId: "tenant_b",
      actorId: "op_b",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    });
    const env = { ADVANCE_GROK_SIGNING_SECRET: "9f4e2a8c7b1d6e0f3a5c8b2d4e6f1a9c0b3d5e7f8a1c2e4b6d8f0a2c4e6b8d0f" };
    const route = createTelemetryMeteringHookRoute({ db, env });
    const service = new TelemetryMeteringHookService(db, { env });

    const payload = {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "idem-f11-0001",
      eventCategory: "trace",
      spanName: "checkout.submit",
      errorCode: "E_TIMEOUT",
      usageUnits: 4,
      spans: [
        { operation: "dom.locate", durationMs: 12.5 },
        { operation: "network.post", durationMs: 85.2, errorMessage: "gateway timeout" },
      ],
    };

    const createCall = makeCtx("POST", F11_API_BASE, { authorization: `Bearer ${keyA.rawKey}` }, payload);
    await route(createCall.ctx);
    expect(createCall.captured.status).toBe(201);
    const created = createCall.captured.body as {
      id: string;
      version: number;
      p95Ms: number;
      errorRate: number;
      spanCount: number;
      exportSignature: string;
      status: string;
    };
    expect(created.status).toBe("ingested");
    expect(created.spanCount).toBe(2);
    expect(created.p95Ms).toBe(85.2);
    expect(created.errorRate).toBe(0.5);
    expect(created.exportSignature).toHaveLength(64);
    expect(service.countSpans("tenant_a", created.id)).toBe(2);
    expect(getTenantUsageTotal(db, "tenant_a", F11_FEATURE_ID)).toBe(4);

    // Idempotency replay via alias
    const replayCall = makeCtx("POST", F11_ALIAS_BASE, { "x-api-key": keyA.rawKey }, payload);
    await route(replayCall.ctx);
    expect(replayCall.captured.status).toBe(200);
    expect((replayCall.captured.body as { id: string }).id).toBe(created.id);

    // Idempotency conflict -> 409
    const conflictCall = makeCtx(
      "POST",
      F11_API_BASE,
      { "x-api-key": keyA.rawKey },
      { ...payload, spanName: "different.span" },
    );
    await route(conflictCall.ctx);
    expect(conflictCall.captured.status).toBe(409);

    // Cross-tenant IDOR -> 404
    const crossGet = makeCtx("GET", `${F11_API_BASE}/${created.id}`, { "x-api-key": keyB.rawKey });
    await route(crossGet.ctx);
    expect(crossGet.captured.status).toBe(404);

    // Optimistic locking PATCH
    const patchOk = makeCtx(
      "PATCH",
      `${F11_API_BASE}/${created.id}`,
      { "x-api-key": keyA.rawKey },
      { expectedVersion: 1, status: "exported", notes: "shipped to OTLP" },
    );
    await route(patchOk.ctx);
    expect(patchOk.captured.status).toBe(200);
    expect((patchOk.captured.body as { version: number; status: string }).version).toBe(2);

    const patchStale = makeCtx(
      "PATCH",
      `${F11_API_BASE}/${created.id}`,
      { "x-api-key": keyA.rawKey },
      { expectedVersion: 1, status: "resolved" },
    );
    await route(patchStale.ctx);
    expect(patchStale.captured.status).toBe(409);

    // List & Health
    const listCall = makeCtx("GET", F11_ALIAS_BASE, { "x-api-key": keyA.rawKey });
    await route(listCall.ctx);
    expect(listCall.captured.status).toBe(200);
    expect((listCall.captured.body as { items: unknown[] }).items).toHaveLength(1);

    const healthCall = makeCtx("GET", `${F11_API_BASE}/health`, { "x-api-key": keyA.rawKey });
    await route(healthCall.ctx);
    expect(healthCall.captured.status).toBe(200);
    expect((healthCall.captured.body as { featureId: string }).featureId).toBe(F11_FEATURE_ID);

    // Cascading DELETE removes child spans while usage ledger remains immutable
    const usageBeforeDelete = getTenantUsageTotal(db, "tenant_a", F11_FEATURE_ID);
    const deleteCall = makeCtx("DELETE", `${F11_API_BASE}/${created.id}`, { "x-api-key": keyA.rawKey });
    await route(deleteCall.ctx);
    expect(deleteCall.captured.status).toBe(200);
    expect(service.countSpans("tenant_a", created.id)).toBe(0);
    expect(getTenantUsageTotal(db, "tenant_a", F11_FEATURE_ID)).toBe(usageBeforeDelete);
  });

  it("rejects spoofed headers (403), missing auth (401), bad scope (403), and invalid payload (400)", async () => {
    const db = openBatch3Db(":memory:");
    const roKey = provisionApiKey(db, {
      tenantId: "tenant_ro",
      actorId: "viewer",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const rwKey = provisionApiKey(db, {
      tenantId: "tenant_rw",
      actorId: "op",
      roles: ["operator"],
      permissions: ["r15:write"],
    });
    const env = { ADVANCE_GROK_SIGNING_SECRET: "9f4e2a8c7b1d6e0f3a5c8b2d4e6f1a9c0b3d5e7f8a1c2e4b6d8f0a2c4e6b8d0f" };
    const route = createTelemetryMeteringHookRoute({ db, env });

    const spoofed = makeCtx("GET", F11_API_BASE, { "x-api-key": roKey.rawKey, "x-tenant-id": "evil" });
    await route(spoofed.ctx);
    expect(spoofed.captured.status).toBe(403);

    const unauth = makeCtx("GET", F11_API_BASE, {});
    await route(unauth.ctx);
    expect(unauth.captured.status).toBe(401);

    const forbidden = makeCtx("POST", F11_API_BASE, { "x-api-key": roKey.rawKey }, {});
    await route(forbidden.ctx);
    expect(forbidden.captured.status).toBe(403);

    const invalid = makeCtx("POST", F11_API_BASE, { "x-api-key": rwKey.rawKey }, { schemaVersion: "bad" });
    await route(invalid.ctx);
    expect(invalid.captured.status).toBe(400);
  });

  it("enforces rate limit (429), degraded fallback, and PASS for unmatched routes", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant_lim",
      actorId: "op",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    });
    const env = { ADVANCE_GROK_SIGNING_SECRET: "9f4e2a8c7b1d6e0f3a5c8b2d4e6f1a9c0b3d5e7f8a1c2e4b6d8f0a2c4e6b8d0f" };
    const route = createTelemetryMeteringHookRoute({
      db,
      env,
      limiter: new TenantTokenBucketLimiter(1, 0),
      breaker: new SlidingWindowCircuitBreaker(2, 30_000, 15_000),
    });

    const first = makeCtx("POST", F11_API_BASE, { "x-api-key": key.rawKey }, {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "lim-f11-01",
      eventCategory: "slo",
      spanName: "degraded.check",
      spans: [{ operation: "ping", durationMs: 5 }],
      simulatePoolDegraded: true,
    });
    await route(first.ctx);
    expect(first.captured.status).toBe(201);
    expect((first.captured.body as { degradedFallbackUsed: boolean }).degradedFallbackUsed).toBe(true);

    const second = makeCtx("POST", F11_API_BASE, { "x-api-key": key.rawKey }, {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "lim-f11-02",
      eventCategory: "slo",
      spanName: "limited",
      spans: [{ operation: "ping", durationMs: 5 }],
    });
    await route(second.ctx);
    expect(second.captured.status).toBe(429);
    expect(second.captured.headers.get("retry-after")).toBeTruthy();

    const unmatched = makeCtx("GET", "/api/v2/unrelated", {});
    expect(await route(unmatched.ctx)).toBe(PASS);
  });
});
