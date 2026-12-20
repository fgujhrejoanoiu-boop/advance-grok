import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, readBody } from "../../server/harness/http.ts";
import {
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  openBatch1Db,
  verifyHmacSha256Hex,
} from "../../server/prod/batch1-runtime.ts";
import { createHitlTakeoverRoute } from "../../server/routes/one-click-live-human-takeover-hitl.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F04_ALIAS_BASE,
  F04_API_BASE,
  F04_EVENT_TYPE,
  F04_FEATURE_ID,
  type HitlCloudEvent,
  type HitlSessionRecord,
} from "./one_click_live_human_takeover_hitl_schema.ts";

const VALID_SIGNING_SECRET = "kestrel_prod_hmac_signing_key_9f8e7d6c5b4a3210";

interface MockResponseResult {
  passed: boolean;
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: IncomingHttpHeaders;
    body?: unknown;
  },
): Promise<MockResponseResult> {
  const reqStream = new PassThrough();
  const req = Object.assign(reqStream, {
    method: options.method,
    url: options.path,
    headers: options.headers ?? {},
  }) as unknown as IncomingMessage;

  if (options.body !== undefined) {
    reqStream.end(typeof options.body === "string" ? options.body : JSON.stringify(options.body));
  } else {
    reqStream.end();
  }

  let status = 200;
  const headers: Record<string, string> = {};
  let rawBody = "";

  const mockRes = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return this;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    writeHead(code: number, extraHeaders?: Record<string, string | number | readonly string[]>) {
      status = code;
      this.headersSent = true;
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
        }
      }
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        rawBody += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
  };

  const url = new URL(`http://127.0.0.1:4199${options.path}`);
  const ctx: RouteContext = {
    req,
    res: mockRes as unknown as ServerResponse,
    url,
    path: url.pathname,
    method: options.method,
    auth: { kind: "loopback", scopes: ["client"], trust: "service" },
    json,
    readBody,
  };

  const out = await handler(ctx);
  const parsedBody = rawBody.length > 0 ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
  return {
    passed: out === PASS && !mockRes.writableEnded,
    status,
    headers,
    body: parsedBody,
  };
}

function makeValidPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey: `idem-${Math.random().toString(16).slice(2, 10)}`,
    runId: "run_checkout_9821",
    reason: "payment_approval",
    rawConfidence: 0.62,
    sourceSpans: [
      {
        selector: "#checkout-submit",
        text: "Confirm payment of $499.00",
        startOffset: 0,
        endOffset: 26,
      },
      {
        selector: ".order-summary-total",
        text: "$499.00 USD",
        startOffset: 0,
        endOffset: 11,
      },
    ],
    webhookUrl: "https://ops.kestrel.example/webhooks/hitl",
    ...overrides,
  };
}

describe("R15-F04 One-Click Live Human Takeover (HITL)", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;
  let readOnlyKey: string;

  beforeEach(() => {
    db = openBatch1Db(":memory:");
    route = createHitlTakeoverRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
      rateLimitCapacity: 20,
      rateLimitRefillPerSecond: 10,
      circuitFailureThreshold: 2,
      circuitCooldownMs: 60_000,
    });

    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "operator-alpha",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "operator-beta",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    readOnlyKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "viewer-alpha",
      roles: ["member"],
      permissions: ["r15:read"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("returns 200 on GET /health with feature metadata and circuit state", async () => {
    const res = await invokeRoute(route, {
      method: "GET",
      path: `${F04_API_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });

    expect(res.passed).toBe(false);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.body).toMatchObject({
      ok: true,
      featureId: F04_FEATURE_ID,
      status: "healthy",
      circuitState: "closed",
      tenantId: "tenant-alpha",
    });
  });

  it("persists full SQLite CRUD lifecycle in advance_grok_core_f04_state_f04", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-crud-001" }),
    });

    expect(createRes.status).toBe(201);
    expect(createRes.body?.idempotentReplay).toBe(false);
    const created = createRes.body?.session as HitlSessionRecord;
    const event = createRes.body?.event as HitlCloudEvent;
    expect(created.id).toMatch(/^hitl_/);
    expect(created.handoffStatus).toBe("awaiting_human");
    expect(created.version).toBe(1);
    expect(event.type).toBe(F04_EVENT_TYPE);

    const dbRow = db
      .prepare(`SELECT id, tenant_id, handoff_status, version FROM advance_grok_core_f04_state_f04 WHERE id = ?`)
      .get(created.id) as { id: string; tenant_id: string; handoff_status: string; version: number } | undefined;
    expect(dbRow).toEqual({
      id: created.id,
      tenant_id: "tenant-alpha",
      handoff_status: "awaiting_human",
      version: 1,
    });

    const listRes = await invokeRoute(route, {
      method: "GET",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listRes.status).toBe(200);
    expect(listRes.body?.count).toBe(1);

    const getRes = await invokeRoute(route, {
      method: "GET",
      path: `${F04_API_BASE}/${created.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(getRes.status).toBe(200);
    expect((getRes.body?.session as HitlSessionRecord | undefined)?.id).toBe(created.id);

    const patchRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F04_API_BASE}/${created.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        handoffStatus: "human_active",
        operatorNote: "Reviewing high-value payment step",
      },
    });
    expect(patchRes.status).toBe(200);
    const updated = patchRes.body?.session as HitlSessionRecord;
    expect(updated.handoffStatus).toBe("human_active");
    expect(updated.version).toBe(2);

    const delRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F04_API_BASE}/${created.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(delRes.status).toBe(200);
    expect(delRes.body?.deleted).toBe(true);

    const afterDeleteRes = await invokeRoute(route, {
      method: "GET",
      path: `${F04_API_BASE}/${created.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(afterDeleteRes.status).toBe(404);
  });

  it("calibrates confidence, verifies source spans, and signs webhook payload with HMAC-SHA256", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({
        idempotencyKey: "idem-hmac-001",
        rawConfidence: 0.7,
        reason: "destructive_action",
        sourceSpans: [
          {
            selector: "button.delete-db",
            text: "Delete Production Cluster",
            startOffset: 0,
            endOffset: 25,
          },
          {
            selector: "span.warning",
            text: "Irreversible",
            startOffset: 20,
            endOffset: 5, // inverted offset -> ungrounded
          },
        ],
      }),
    });

    expect(res.status).toBe(201);
    const session = res.body?.session as HitlSessionRecord;
    expect(session.result.grounding.totalSpanCount).toBe(2);
    expect(session.result.grounding.verifiedSpanCount).toBe(1);
    expect(session.result.grounding.groundingScore).toBe(0.5);
    expect(session.result.calibration.calibratedConfidence).toBeGreaterThanOrEqual(0);
    expect(session.result.calibration.calibratedConfidence).toBeLessThanOrEqual(1);
    expect(session.result.calibration.requiresImmediateEscalation).toBe(true);

    const dispatch = session.result.webhookDispatch;
    expect(dispatch.signatureAlgorithm).toBe("HMAC-SHA256");
    expect(dispatch.signatureHeader).toBe("X-Kestrel-Signature-256");
    expect(
      verifyHmacSha256Hex(VALID_SIGNING_SECRET, dispatch.canonicalPayload, dispatch.signatureHex),
    ).toBe(true);
    expect(
      verifyHmacSha256Hex(
        VALID_SIGNING_SECRET,
        `${dispatch.canonicalPayload}tampered`,
        dispatch.signatureHex,
      ),
    ).toBe(false);
  });

  it("chains audit checksums starting from GENESIS_CHECKSUM per tenant", async () => {
    const first = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-chain-1" }),
    });
    const second = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-chain-2" }),
    });

    const firstSession = first.body?.session as HitlSessionRecord;
    const secondSession = second.body?.session as HitlSessionRecord;

    expect(firstSession.prevChecksum).toBe(GENESIS_CHECKSUM);
    expect(secondSession.prevChecksum).toBe(firstSession.auditChecksum);
    expect(secondSession.auditChecksum).not.toBe(firstSession.auditChecksum);
  });

  it("enforces valid handoff state machine transitions and rejects invalid transitions with 409", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-fsm-001" }),
    });
    const session = createRes.body?.session as HitlSessionRecord;

    // Invalid jump: awaiting_human -> resumed_bot without human_active
    const invalidJump = await invokeRoute(route, {
      method: "PATCH",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, handoffStatus: "resumed_bot" },
    });
    expect(invalidJump.status).toBe(409);
    expect(invalidJump.body?.code).toBe("INVALID_HANDOFF_TRANSITION");

    // Valid: awaiting_human -> human_active
    const toHuman = await invokeRoute(route, {
      method: "PATCH",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, handoffStatus: "human_active", operatorNote: "Took control" },
    });
    expect(toHuman.status).toBe(200);
    expect((toHuman.body?.session as HitlSessionRecord | undefined)?.version).toBe(2);

    // Valid: human_active -> resumed_bot
    const toBot = await invokeRoute(route, {
      method: "PATCH",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 2, handoffStatus: "resumed_bot", operatorNote: "Approved" },
    });
    expect(toBot.status).toBe(200);
    expect((toBot.body?.session as HitlSessionRecord | undefined)?.handoffStatus).toBe("resumed_bot");
    expect((toBot.body?.session as HitlSessionRecord | undefined)?.version).toBe(3);

    // Invalid from terminal state: resumed_bot -> aborted
    const fromTerminal = await invokeRoute(route, {
      method: "PATCH",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 3, handoffStatus: "aborted" },
    });
    expect(fromTerminal.status).toBe(409);
    expect(fromTerminal.body?.code).toBe("INVALID_HANDOFF_TRANSITION");
  });

  it("enforces optimistic locking and returns 409 VERSION_CONFLICT on stale version", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-lock-001" }),
    });
    const session = createRes.body?.session as HitlSessionRecord;

    const firstPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, handoffStatus: "human_active" },
    });
    expect(firstPatch.status).toBe(200);

    const stalePatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, handoffStatus: "aborted" },
    });
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.body?.code).toBe("VERSION_CONFLICT");
  });

  it("supports idempotent replay (200) and rejects mismatched payload reuse with 409", async () => {
    const payload = makeValidPayload({ idempotencyKey: "idem-replay-001" });

    const first = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(first.status).toBe(201);
    expect(first.body?.idempotentReplay).toBe(false);

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body?.idempotentReplay).toBe(true);
    expect((replay.body?.session as HitlSessionRecord | undefined)?.id).toBe(
      (first.body?.session as HitlSessionRecord | undefined)?.id,
    );

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: { ...payload, runId: "run_different_payload_999" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body?.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("prevents cross-tenant IDOR on GET, PATCH, DELETE, and list endpoints", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-idor-001" }),
    });
    const session = createRes.body?.session as HitlSessionRecord;

    const getCross = await invokeRoute(route, {
      method: "GET",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(getCross.status).toBe(404);

    const patchCross = await invokeRoute(route, {
      method: "PATCH",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantBKey },
      body: { expectedVersion: 1, handoffStatus: "human_active" },
    });
    expect(patchCross.status).toBe(404);

    const deleteCross = await invokeRoute(route, {
      method: "DELETE",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(deleteCross.status).toBe(404);

    const listCross = await invokeRoute(route, {
      method: "GET",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantBKey },
    });
    expect(listCross.status).toBe(200);
    expect(listCross.body?.count).toBe(0);
  });

  it("rejects spoofed identity headers with 403, missing auth with 401, and missing write scope with 403", async () => {
    const spoofed = await invokeRoute(route, {
      method: "GET",
      path: `${F04_API_BASE}/health`,
      headers: {
        "x-api-key": tenantAKey,
        "x-tenant-id": "tenant-beta",
      },
    });
    expect(spoofed.status).toBe(403);
    expect(spoofed.body?.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");

    const unauth = await invokeRoute(route, {
      method: "GET",
      path: `${F04_API_BASE}/health`,
    });
    expect(unauth.status).toBe(401);

    const forbiddenWrite = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": readOnlyKey },
      body: makeValidPayload({ idempotencyKey: "idem-no-write" }),
    });
    expect(forbiddenWrite.status).toBe(403);
    expect(forbiddenWrite.body?.code).toBe("FORBIDDEN_PERMISSION");
  });

  it("enforces tenant token-bucket rate limiting with 429 and Retry-After header", async () => {
    const tightRoute = createHitlTakeoverRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
      rateLimitCapacity: 2,
      rateLimitRefillPerSecond: 0.01,
    });

    const r1 = await invokeRoute(tightRoute, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-rl-1" }),
    });
    const r2 = await invokeRoute(tightRoute, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-rl-2" }),
    });
    const r3 = await invokeRoute(tightRoute, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-rl-3" }),
    });

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(429);
    expect(r3.body?.code).toBe("RATE_LIMITED");
    expect(Number(r3.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("triggers circuit breaker degraded fallback when operator pool fails", async () => {
    const d1 = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-cb-1", simulatePoolDegraded: true }),
    });
    const d2 = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-cb-2", simulatePoolDegraded: true }),
    });

    expect(d1.status).toBe(201);
    expect((d1.body?.session as HitlSessionRecord | undefined)?.degradedFallbackUsed).toBe(true);
    expect((d2.body?.session as HitlSessionRecord | undefined)?.status).toBe("degraded_fallback");

    // Circuit is now open (threshold = 2): even a non-simulated request uses degraded fallback
    const healthRes = await invokeRoute(route, {
      method: "GET",
      path: `${F04_API_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(healthRes.body?.circuitState).toBe("open");

    const d3 = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-cb-3", simulatePoolDegraded: false }),
    });
    expect(d3.status).toBe(201);
    const s3 = d3.body?.session as HitlSessionRecord;
    expect(s3.degradedFallbackUsed).toBe(true);
    expect(s3.result.webhookDispatch.deliveryMode).toBe("degraded_local_queue");
  });

  it("keeps advance_grok_usage_ledger immutable after DELETE", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-usage-001" }),
    });
    const session = createRes.body?.session as HitlSessionRecord;

    const usageBeforeDelete = getTenantUsageTotal(db, "tenant-alpha", F04_FEATURE_ID);
    expect(usageBeforeDelete).toBeGreaterThanOrEqual(2);

    const delRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F04_API_BASE}/${session.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(delRes.status).toBe(200);

    const usageAfterDelete = getTenantUsageTotal(db, "tenant-alpha", F04_FEATURE_ID);
    expect(usageAfterDelete).toBe(usageBeforeDelete + 1);
  });

  it("supports alias base /api/v2/r15-f04 and returns PASS for unmatched paths or methods", async () => {
    const healthRes = await invokeRoute(route, {
      method: "GET",
      path: `${F04_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.body?.featureId).toBe(F04_FEATURE_ID);

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F04_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-alias-001" }),
    });
    expect(createRes.status).toBe(201);
    const session = createRes.body?.session as HitlSessionRecord;

    const getRes = await invokeRoute(route, {
      method: "GET",
      path: `${F04_ALIAS_BASE}/${session.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(getRes.status).toBe(200);

    const unmatchedPath = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated-endpoint",
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedPath.passed).toBe(true);

    const unmatchedMethod = await invokeRoute(route, {
      method: "PUT",
      path: F04_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedMethod.passed).toBe(true);
  });

  it("returns 400 VALIDATION_ERROR for malformed creation or patch payloads", async () => {
    const badCreate = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v999",
        idempotencyKey: "ab",
        runId: "",
        reason: "unknown_reason",
        rawConfidence: 1.5,
        sourceSpans: [],
      },
    });
    expect(badCreate.status).toBe(400);
    expect(badCreate.body?.code).toBe("VALIDATION_ERROR");

    const badJson = await invokeRoute(route, {
      method: "POST",
      path: F04_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: "{not-valid-json",
    });
    expect(badJson.status).toBe(400);
    expect(badJson.body?.code).toBe("INVALID_BODY");
  });
});
