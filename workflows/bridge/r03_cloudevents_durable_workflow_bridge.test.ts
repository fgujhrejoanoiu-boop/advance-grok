import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canonicalJson,
  getTenantUsageTotal,
  openBatch3Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
} from "../../server/prod/batch3-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createCloudEventsWorkflowBridgeRoute } from "../../server/routes/r03-cloudevents-durable-workflow-bridge.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { WorkflowBridgeRepository } from "./r03_cloudevents_durable_workflow_bridge_adapter.ts";
import {
  F13_ALIAS_BASE,
  F13_API_BASE,
  F13_EVENT_TYPE,
  F13_FEATURE_ID,
  type WorkflowBridgeWithSteps,
} from "./r03_cloudevents_durable_workflow_bridge_schema.ts";

const TEST_SIGNING_SECRET = "kestrel_r15_f13_hmac_signing_key_9f8e7d6c5b4a3210_v1";

interface InvokeResult {
  passed: boolean;
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

async function invokeRoute(
  route: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<InvokeResult> {
  const responseHeaders: Record<string, string> = {};
  let capturedStatus = 0;
  let capturedBody: Record<string, unknown> = {};

  const req = {
    method: options.method,
    url: options.path,
    headers: options.headers ?? {},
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
    writeHead(status: number) {
      capturedStatus = status;
      return this;
    },
    end() {
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  const url = new URL(options.path, "http://127.0.0.1:4321");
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

  const outcome = await route(ctx);
  return {
    passed: outcome === PASS,
    status: capturedStatus,
    body: capturedBody,
    headers: responseHeaders,
  };
}

describe("R15-F13: R03 CloudEvents & Durable Workflow Bridge", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;
  const env: Record<string, string | undefined> = {
    ADVANCE_GROK_SIGNING_SECRET: TEST_SIGNING_SECRET,
  };

  beforeEach(() => {
    db = openBatch3Db(":memory:");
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
    route = createCloudEventsWorkflowBridgeRoute({ db, env });
  });

  afterEach(() => {
    db.close();
  });

  it("executes live SQLite CRUD and cascades child steps on DELETE (ON DELETE CASCADE)", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-crud-0001",
        workflowId: "wf-order-fulfillment",
        eventType: "com.kestrel.orders.submitted",
        steps: ["validate_inventory", "reserve_stock", "emit_shipment"],
        payload: { orderId: "ord-101", priority: "high" },
      },
    });

    expect(createRes.passed).toBe(false);
    expect(createRes.status).toBe(201);
    expect(createRes.body.idempotentReplay).toBe(false);
    const created = createRes.body.item as WorkflowBridgeWithSteps;
    expect(created.record.workflowId).toBe("wf-order-fulfillment");
    expect(created.record.status).toBe("queued");
    expect(created.record.version).toBe(1);
    expect(created.steps).toHaveLength(3);
    expect(created.steps.map((s) => s.stepName)).toEqual([
      "validate_inventory",
      "reserve_stock",
      "emit_shipment",
    ]);

    const listRes = await invokeRoute(route, {
      method: "GET",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listRes.status).toBe(200);
    expect(listRes.body.count).toBe(1);

    const getRes = await invokeRoute(route, {
      method: "GET",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(getRes.status).toBe(200);
    const fetched = getRes.body.item as WorkflowBridgeWithSteps;
    expect(fetched.record.id).toBe(created.record.id);
    expect(fetched.steps).toHaveLength(3);

    const patchRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        status: "running",
        stepState: "reserve_stock",
      },
    });
    expect(patchRes.status).toBe(200);
    const updated = patchRes.body.item as WorkflowBridgeWithSteps;
    expect(updated.record.version).toBe(2);
    expect(updated.record.status).toBe("running");
    expect(updated.record.stepState).toBe("reserve_stock");
    expect(updated.record.prevChecksum).toBe(created.record.auditChecksum);
    expect(updated.record.auditChecksum).not.toBe(created.record.auditChecksum);

    const deleteRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.deleted).toBe(true);

    const repo = new WorkflowBridgeRepository(db);
    expect(repo.findById("tenant-alpha", created.record.id)).toBeNull();
    expect(repo.listSteps("tenant-alpha", created.record.id)).toHaveLength(0);

    const rawStepCount = db
      .prepare(`SELECT COUNT(*) AS cnt FROM advance_grok_workflow_steps_f13 WHERE bridge_id = ?`)
      .get(created.record.id) as { cnt: number };
    expect(Number(rawStepCount.cnt)).toBe(0);
  });

  it("signs CloudEvents v1.0 envelopes with HMAC-SHA256 and rejects tampered envelopes", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-hmac-0001",
        workflowId: "wf-billing-sync",
        eventType: "com.kestrel.billing.settled",
        steps: ["charge", "receipt"],
        payload: { invoiceId: "inv-77" },
      },
    });

    expect(res.status).toBe(201);
    const item = res.body.item as WorkflowBridgeWithSteps;
    expect(item.result.cloudEvent.specversion).toBe("1.0");
    expect(item.result.cloudEvent.type).toBe(F13_EVENT_TYPE);
    expect(item.result.signatureAlg).toBe("hmac-sha256");

    const valid = verifyHmacSha256Hex(
      TEST_SIGNING_SECRET,
      canonicalJson(item.result.cloudEvent),
      item.result.signature,
    );
    expect(valid).toBe(true);

    const tampered = {
      ...item.result.cloudEvent,
      subject: "tenant/tenant-beta",
    };
    const invalid = verifyHmacSha256Hex(
      TEST_SIGNING_SECRET,
      canonicalJson(tampered),
      item.result.signature,
    );
    expect(invalid).toBe(false);
  });

  it("replays identical idempotency key with 200 and rejects mismatched payload with 409", async () => {
    const payload = {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "idem-replay-0001",
      workflowId: "wf-notify",
      eventType: "com.kestrel.notify.dispatch",
      steps: ["render", "send"],
      payload: { channel: "email" },
    };

    const first = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(first.status).toBe(201);
    const firstItem = first.body.item as WorkflowBridgeWithSteps;

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    const replayItem = replay.body.item as WorkflowBridgeWithSteps;
    expect(replayItem.record.id).toBe(firstItem.record.id);

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        ...payload,
        payload: { channel: "sms" },
      },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces optimistic locking and returns 409 on stale expectedVersion", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-optlock-0001",
        workflowId: "wf-lock-check",
        eventType: "com.kestrel.lock.check",
        steps: ["step-a"],
        payload: {},
      },
    });
    const created = createRes.body.item as WorkflowBridgeWithSteps;

    const okUpdate = await invokeRoute(route, {
      method: "PATCH",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        status: "running",
      },
    });
    expect(okUpdate.status).toBe(200);

    const staleUpdate = await invokeRoute(route, {
      method: "PATCH",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        status: "completed",
      },
    });
    expect(staleUpdate.status).toBe(409);
    expect(staleUpdate.body.code).toBe("VERSION_CONFLICT");
  });

  it("rejects invalid workflow state transitions with 409", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-transition-0001",
        workflowId: "wf-state-machine",
        eventType: "com.kestrel.state.check",
        steps: ["step-1"],
        payload: {},
      },
    });
    const created = createRes.body.item as WorkflowBridgeWithSteps;

    const compRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        status: "compensated",
      },
    });
    expect(compRes.status).toBe(200);

    const illegalRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 2,
        status: "running",
      },
    });
    expect(illegalRes.status).toBe(409);
    expect(illegalRes.body.code).toBe("INVALID_STATE_TRANSITION");
  });

  it("prevents cross-tenant IDOR with 404 on GET, PATCH, and DELETE", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-idor-0001",
        workflowId: "wf-tenant-alpha-only",
        eventType: "com.kestrel.private.event",
        steps: ["secret-step"],
        payload: { secret: "alpha" },
      },
    });
    const created = createRes.body.item as WorkflowBridgeWithSteps;

    const getOther = await invokeRoute(route, {
      method: "GET",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(getOther.status).toBe(404);

    const patchOther = await invokeRoute(route, {
      method: "PATCH",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantBKey },
      body: { expectedVersion: 1, status: "failed" },
    });
    expect(patchOther.status).toBe(404);

    const deleteOther = await invokeRoute(route, {
      method: "DELETE",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(deleteOther.status).toBe(404);

    const listOther = await invokeRoute(route, {
      method: "GET",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantBKey },
    });
    expect(listOther.status).toBe(200);
    expect(listOther.body.count).toBe(0);
  });

  it("rejects spoofed identity headers with 403", async () => {
    const spoofed = await invokeRoute(route, {
      method: "GET",
      path: F13_API_BASE,
      headers: {
        "x-api-key": tenantAKey,
        "x-tenant-id": "tenant-beta",
      },
    });
    expect(spoofed.status).toBe(403);
    expect(spoofed.body.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("enforces tenant token bucket rate limit with 429 and Retry-After header", async () => {
    const tightRoute = createCloudEventsWorkflowBridgeRoute({
      db,
      env,
      limiter: new TenantTokenBucketLimiter(1, 0.001),
    });

    const first = await invokeRoute(tightRoute, {
      method: "GET",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(first.status).toBe(200);

    const second = await invokeRoute(tightRoute, {
      method: "GET",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe("RATE_LIMITED");
    expect(Number(second.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("activates circuit breaker degraded fallback on pool degradation and open circuit", async () => {
    const breaker = new SlidingWindowCircuitBreaker(2, 30_000, 60_000);
    const resilientRoute = createCloudEventsWorkflowBridgeRoute({ db, env, breaker });

    const firstFail = await invokeRoute(resilientRoute, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-cb-0001",
        workflowId: "wf-cb-test",
        eventType: "com.kestrel.cb.event",
        steps: ["enqueue"],
        payload: {},
        simulatePoolDegraded: true,
      },
    });
    expect(firstFail.status).toBe(201);
    const firstItem = firstFail.body.item as WorkflowBridgeWithSteps;
    expect(firstItem.record.status).toBe("degraded_fallback");
    expect(firstItem.record.degradedFallbackUsed).toBe(true);

    const secondFail = await invokeRoute(resilientRoute, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-cb-0002",
        workflowId: "wf-cb-test",
        eventType: "com.kestrel.cb.event",
        steps: ["enqueue"],
        payload: {},
        simulatePoolDegraded: true,
      },
    });
    expect(secondFail.status).toBe(201);
    expect(breaker.getState()).toBe("open");

    const openCircuitRes = await invokeRoute(resilientRoute, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-cb-0003",
        workflowId: "wf-cb-test",
        eventType: "com.kestrel.cb.event",
        steps: ["enqueue"],
        payload: {},
      },
    });
    expect(openCircuitRes.status).toBe(201);
    const openItem = openCircuitRes.body.item as WorkflowBridgeWithSteps;
    expect(openItem.record.status).toBe("degraded_fallback");
    expect(openItem.record.stepState).toBe("circuit_open_fallback");
    expect(openItem.result.circuitState).toBe("open");
  });

  it("retains immutable usage ledger records after DELETE", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-usage-0001",
        workflowId: "wf-usage-metering",
        eventType: "com.kestrel.usage.check",
        steps: ["s1", "s2"],
        payload: {},
      },
    });
    const created = createRes.body.item as WorkflowBridgeWithSteps;

    const usageBeforeDelete = getTenantUsageTotal(db, "tenant-alpha", F13_FEATURE_ID);
    expect(usageBeforeDelete).toBe(2);

    const deleteRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F13_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleteRes.status).toBe(200);

    const usageAfterDelete = getTenantUsageTotal(db, "tenant-alpha", F13_FEATURE_ID);
    expect(usageAfterDelete).toBe(3);
  });

  it("supports /api/v2/r15-f13 alias endpoints including health and CRUD", async () => {
    const healthRes = await invokeRoute(route, {
      method: "GET",
      path: `${F13_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe("ok");
    expect(healthRes.body.featureId).toBe(F13_FEATURE_ID);

    const createAliasRes = await invokeRoute(route, {
      method: "POST",
      path: F13_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-alias-0001",
        workflowId: "wf-alias-path",
        eventType: "com.kestrel.alias.created",
        steps: ["alpha"],
        payload: { via: "alias" },
      },
    });
    expect(createAliasRes.status).toBe(201);
    const created = createAliasRes.body.item as WorkflowBridgeWithSteps;

    const getAliasRes = await invokeRoute(route, {
      method: "GET",
      path: `${F13_ALIAS_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(getAliasRes.status).toBe(200);
    const fetched = getAliasRes.body.item as WorkflowBridgeWithSteps;
    expect(fetched.record.id).toBe(created.record.id);
  });

  it("returns PASS for unmatched paths/methods and 400 on schema validation failures", async () => {
    const unmatchedPath = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated-endpoint",
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedPath.passed).toBe(true);

    const unmatchedMethod = await invokeRoute(route, {
      method: "PUT",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedMethod.passed).toBe(true);

    const badPayload = await invokeRoute(route, {
      method: "POST",
      path: F13_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "wrong.v0",
        idempotencyKey: "ab",
        workflowId: "w",
        eventType: "x",
        steps: [],
      },
    });
    expect(badPayload.status).toBe(400);
    expect(badPayload.body.code).toBe("VALIDATION_ERROR");
  });
});
