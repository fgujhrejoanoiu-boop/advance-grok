import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { json, readBody } from "../../server/harness/http.ts";
import {
  canonicalJson,
  getTenantUsageTotal,
  openBatch1Db,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
} from "../../server/prod/batch1-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createSelfHealingSelectorRoute } from "../../server/routes/self-healing-selector-recorder.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F05_ALIAS_BASE,
  F05_API_BASE,
  F05_EVENT_TYPE,
  F05_FEATURE_ID,
} from "./self_healing_selector_recorder_schema.ts";

const VALID_SIGNING_SECRET = "prod_r15_f05_hmac_signing_key_9f8e7d6c5b4a3210fedcba9876543210";

interface MockResponseResult {
  passed: boolean;
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function invokeRoute(
  handler: RouteHandler,
  input: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<MockResponseResult> {
  const payload = input.body !== undefined ? JSON.stringify(input.body) : "";
  const stream = Readable.from(payload.length > 0 ? [Buffer.from(payload, "utf8")] : []);
  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v;
  }

  const req = Object.assign(stream, {
    method: input.method,
    url: input.path,
    headers: normalizedHeaders,
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;

  const responseHeaders: Record<string, string> = {};
  let statusCode = 200;
  let rawBody = "";
  let headersSent = false;
  let writableEnded = false;

  const res = {
    get statusCode(): number {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get headersSent(): boolean {
      return headersSent;
    },
    get writableEnded(): boolean {
      return writableEnded;
    },
    setHeader(name: string, value: string | number | readonly string[]): void {
      responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    getHeader(name: string): string | undefined {
      return responseHeaders[name.toLowerCase()];
    },
    writeHead(code: number, headers?: Record<string, string>): void {
      statusCode = code;
      headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          responseHeaders[k.toLowerCase()] = v;
        }
      }
    },
    end(chunk?: string | Buffer): void {
      if (chunk !== undefined) {
        rawBody += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      headersSent = true;
      writableEnded = true;
    },
  } as unknown as ServerResponse;

  const url = new URL(`http://127.0.0.1:3000${input.path}`);
  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: input.method,
    auth: { kind: "loopback", scopes: ["client"], trust: "service" },
    json,
    readBody,
  };

  const out = await handler(ctx);
  const parsedBody: Record<string, unknown> =
    rawBody.trim().length > 0 ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

  return {
    passed: out === PASS && !writableEnded,
    status: statusCode,
    headers: responseHeaders,
    body: parsedBody,
  };
}

function makeValidPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey: "idem-f05-0001",
    domain: "checkout.example.com",
    primarySelector: "[data-testid='pay-submit']",
    fallbackSelectors: ["button.checkout-pay", "#submit-payment"],
    rules: [
      { id: "r1", action: "allow", pattern: "button" },
      { id: "r2", action: "heal", pattern: "checkout" },
    ],
    edges: [{ from: "r1", to: "r2" }],
    ...overrides,
  };
}

describe("R15-F05 Self-Healing Selector Recorder", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;
  let tenantAReadOnlyKey: string;

  beforeEach(() => {
    db = openBatch1Db(":memory:");
    route = createSelfHealingSelectorRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
    });

    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-alpha",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "actor-beta",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    tenantAReadOnlyKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-reader",
      roles: ["member"],
      permissions: ["r15:read"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("executes full live SQLite CRUD lifecycle and emits CloudEvent", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload(),
    });
    expect(created.status).toBe(201);
    expect(created.body.featureId).toBe(F05_FEATURE_ID);
    expect(created.body.idempotentReplay).toBe(false);

    const record = created.body.record as Record<string, unknown>;
    const event = created.body.event as Record<string, unknown>;
    const id = String(record.id);
    expect(id.startsWith("shs_")).toBe(true);
    expect(record.version).toBe(1);
    expect(record.status).toBe("healed");
    expect(event.type).toBe(F05_EVENT_TYPE);
    expect(event.specversion).toBe("1.0");

    const listed = await invokeRoute(route, {
      method: "GET",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listed.status).toBe(200);
    expect(listed.body.count).toBe(1);

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(fetched.status).toBe(200);
    expect((fetched.body.record as Record<string, unknown>).id).toBe(id);

    const updated = await invokeRoute(route, {
      method: "PATCH",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        primarySelector: "[data-testid='pay-submit-v2']",
        status: "active",
      },
    });
    expect(updated.status).toBe(200);
    const updatedRecord = updated.body.record as Record<string, unknown>;
    expect(updatedRecord.version).toBe(2);
    expect(updatedRecord.status).toBe("active");

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);

    const afterDelete = await invokeRoute(route, {
      method: "GET",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(afterDelete.status).toBe(404);
  });

  it("rejects cyclic rule DAG with 400 via Kahn topological sort", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({
        idempotencyKey: "idem-cycle-001",
        rules: [
          { id: "r1", action: "allow", pattern: "a" },
          { id: "r2", action: "heal", pattern: "b" },
          { id: "r3", action: "allow", pattern: "c" },
        ],
        edges: [
          { from: "r1", to: "r2" },
          { from: "r2", to: "r3" },
          { from: "r3", to: "r1" },
        ],
      }),
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_RULE_DAG");
  });

  it("computes and verifies HMAC-SHA256 selector_signature", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-hmac-001" }),
    });
    expect(res.status).toBe(201);

    const record = res.body.record as {
      tenantId: string;
      status: string;
      selectorSignature: string;
      payload: {
        domain: string;
        primarySelector: string;
        fallbackSelectors: string[];
      };
      result: {
        executionOrder: string[];
      };
    };

    const material = canonicalJson({
      tenantId: record.tenantId,
      domain: record.payload.domain,
      primarySelector: record.payload.primarySelector,
      fallbackSelectors: record.payload.fallbackSelectors,
      executionOrder: record.result.executionOrder,
      status: record.status,
    });

    expect(
      verifyHmacSha256Hex(VALID_SIGNING_SECRET, material, record.selectorSignature),
    ).toBe(true);
  });

  it("verifies intact audit chain and detects direct SQLite DB row tampering", async () => {
    const first = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-chain-001" }),
    });
    expect(first.status).toBe(201);

    const second = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({
        idempotencyKey: "idem-chain-002",
        domain: "billing.example.com",
      }),
    });
    expect(second.status).toBe(201);

    const verifiedOk = await invokeRoute(route, {
      method: "POST",
      path: `${F05_API_BASE}/verify-chain`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(verifiedOk.status).toBe(200);
    expect(verifiedOk.body.valid).toBe(true);
    expect(verifiedOk.body.checkedCount).toBe(2);
    expect(verifiedOk.body.failures).toEqual([]);

    const firstId = String((first.body.record as Record<string, unknown>).id);
    db.prepare(`UPDATE advance_grok_core_f05_state_f05 SET status = 'quarantined' WHERE id = ?`).run(
      firstId,
    );

    const verifiedTampered = await invokeRoute(route, {
      method: "POST",
      path: `${F05_API_BASE}/verify-chain`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(verifiedTampered.status).toBe(200);
    expect(verifiedTampered.body.valid).toBe(false);
    expect(Array.isArray(verifiedTampered.body.failures)).toBe(true);
    expect((verifiedTampered.body.failures as unknown[]).length).toBeGreaterThan(0);
  });

  it("returns 409 on stale optimistic locking expectedVersion", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-lock-001" }),
    });
    const id = String((created.body.record as Record<string, unknown>).id);

    const firstPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "active" },
    });
    expect(firstPatch.status).toBe(200);

    const stalePatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "quarantined" },
    });
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.body.code).toBe("VERSION_CONFLICT");
  });

  it("supports idempotent 200 replay and rejects mismatched payload with 409", async () => {
    const payload = makeValidPayload({ idempotencyKey: "idem-replay-001" });

    const first = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect((replay.body.record as Record<string, unknown>).id).toBe(
      (first.body.record as Record<string, unknown>).id,
    );

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({
        idempotencyKey: "idem-replay-001",
        primarySelector: "#different-selector",
      }),
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces cross-tenant IDOR isolation with 404 on GET, PATCH, and DELETE", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-idor-001" }),
    });
    const id = String((created.body.record as Record<string, unknown>).id);

    const getOther = await invokeRoute(route, {
      method: "GET",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(getOther.status).toBe(404);

    const patchOther = await invokeRoute(route, {
      method: "PATCH",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantBKey },
      body: { expectedVersion: 1, status: "quarantined" },
    });
    expect(patchOther.status).toBe(404);

    const deleteOther = await invokeRoute(route, {
      method: "DELETE",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(deleteOther.status).toBe(404);
  });

  it("rejects spoofed identity headers with 403", async () => {
    const res = await invokeRoute(route, {
      method: "GET",
      path: `${F05_API_BASE}/health`,
      headers: {
        "x-api-key": tenantAKey,
        "x-tenant-id": "tenant-spoofed",
      },
    });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("rejects unauthenticated requests with 401 and insufficient permissions with 403", async () => {
    const unauth = await invokeRoute(route, {
      method: "GET",
      path: F05_API_BASE,
    });
    expect(unauth.status).toBe(401);

    const forbidden = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAReadOnlyKey },
      body: makeValidPayload({ idempotencyKey: "idem-perm-001" }),
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe("FORBIDDEN_PERMISSION");
  });

  it("enforces tenant token bucket rate limit with 429 and Retry-After header", async () => {
    const tightRoute = createSelfHealingSelectorRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: VALID_SIGNING_SECRET },
      rateLimiter: new TenantTokenBucketLimiter(2, 0.01),
    });

    const r1 = await invokeRoute(tightRoute, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-rl-001" }),
    });
    const r2 = await invokeRoute(tightRoute, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-rl-002" }),
    });
    const r3 = await invokeRoute(tightRoute, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-rl-003" }),
    });

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(429);
    expect(r3.body.code).toBe("RATE_LIMITED");
    expect(Number(r3.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("preserves immutable usage ledger entries after DELETE", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-usage-001" }),
    });
    expect(created.status).toBe(201);
    const id = String((created.body.record as Record<string, unknown>).id);

    const beforeDeleteTotal = getTenantUsageTotal(db, "tenant-alpha", F05_FEATURE_ID);
    expect(beforeDeleteTotal).toBeGreaterThan(0);

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F05_API_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleted.status).toBe(200);

    const afterDeleteTotal = getTenantUsageTotal(db, "tenant-alpha", F05_FEATURE_ID);
    expect(afterDeleteTotal).toBeGreaterThanOrEqual(beforeDeleteTotal);
  });

  it("supports degraded fallback mode when simulatePoolDegraded is true", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: F05_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({
        idempotencyKey: "idem-degraded-001",
        rules: [{ id: "r1", action: "allow", pattern: "button" }],
        edges: [],
        simulatePoolDegraded: true,
      }),
    });
    expect(res.status).toBe(201);
    const record = res.body.record as {
      degradedFallbackUsed: boolean;
      status: string;
      result: { activeSelector: string };
    };
    expect(record.degradedFallbackUsed).toBe(true);
    expect(record.status).toBe("healed");
    expect(record.result.activeSelector).toBe("button.checkout-pay");
  });

  it("serves alias route /api/v2/r15-f05 and returns PASS for unmatched paths", async () => {
    const health = await invokeRoute(route, {
      method: "GET",
      path: `${F05_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(health.status).toBe(200);
    expect(health.body.featureId).toBe(F05_FEATURE_ID);

    const created = await invokeRoute(route, {
      method: "POST",
      path: F05_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeValidPayload({ idempotencyKey: "idem-alias-001" }),
    });
    expect(created.status).toBe(201);

    const verify = await invokeRoute(route, {
      method: "POST",
      path: `${F05_ALIAS_BASE}/verify-chain`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(verify.status).toBe(200);
    expect(verify.body.valid).toBe(true);

    const unmatched = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated-endpoint",
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatched.passed).toBe(true);
  });
});
