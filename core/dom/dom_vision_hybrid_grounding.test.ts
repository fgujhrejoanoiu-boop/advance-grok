import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch1Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch1-runtime.ts";
import { createDomVisionHybridGroundingRoute } from "../../server/routes/dom-vision-hybrid-grounding.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F02_ALIAS_BASE,
  F02_API_BASE,
  F02_EVENT_TYPE,
  F02_FEATURE_ID,
} from "./dom_vision_hybrid_grounding_schema.ts";

interface MockResponseState {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  ended: boolean;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; res: MockResponseState }> {
  const payloadText = options.body === undefined ? "" : JSON.stringify(options.body);
  const reqStream = Readable.from(payloadText ? [Buffer.from(payloadText, "utf8")] : []);
  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v;
  }
  const req = Object.assign(reqStream, {
    method: options.method,
    url: options.path,
    headers: normalizedHeaders,
  }) as unknown as IncomingMessage;

  const state: MockResponseState = {
    status: 0,
    headers: {},
    body: undefined,
    ended: false,
  };

  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      state.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return res;
    },
    writeHead(status: number, hdrs?: Record<string, string>) {
      state.status = status;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          state.headers[k.toLowerCase()] = v;
        }
      }
      (res as unknown as { headersSent: boolean }).headersSent = true;
      return res;
    },
    end(chunk?: string) {
      if (chunk !== undefined) {
        try {
          state.body = JSON.parse(chunk);
        } catch {
          state.body = chunk;
        }
      }
      state.ended = true;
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
    json(targetRes, status, body) {
      state.status = status;
      state.body = body;
      targetRes.writeHead(status, { "content-type": "application/json" });
      targetRes.end(JSON.stringify(body));
    },
    async readBody() {
      return options.body ?? {};
    },
  };

  const out = await handler(ctx);
  return { passed: out === PASS, res: state };
}

function makeSamplePayload(idempotencyKey = "idem_f02_0001", overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey,
    pageUrl: "https://app.example.com/checkout",
    query: "submit order button",
    domNodes: [
      {
        nodeId: "btn_cancel",
        role: "button",
        label: "Cancel",
        bbox: { x: 10, y: 10, w: 100, h: 40 },
      },
      {
        nodeId: "btn_submit",
        role: "button",
        label: "Submit Order",
        bbox: { x: 200, y: 300, w: 140, h: 44 },
      },
    ],
    visionBoxes: [
      {
        boxId: "vbox_1",
        confidence: 0.94,
        bbox: { x: 202, y: 301, w: 136, h: 42 },
      },
      {
        boxId: "vbox_2",
        confidence: 0.85,
        bbox: { x: 10, y: 10, w: 100, h: 40 },
      },
    ],
    ...overrides,
  };
}

describe("Feature R15-F02: DOM + Vision Hybrid Grounding", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantAReadOnlyKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch1Db(":memory:");
    route = createDomVisionHybridGroundingRoute({ db });

    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-alpha-admin",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    tenantAReadOnlyKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-alpha-reader",
      roles: ["member"],
      permissions: ["r15:read"],
    }).rawKey;

    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "actor-beta-admin",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("rejects unauthenticated requests with 401", async () => {
    const { passed, res } = await invokeRoute(route, {
      method: "GET",
      path: `${F02_API_BASE}/health`,
    });
    expect(passed).toBe(false);
    expect(res.status).toBe(401);
    expect((res.body as { code: string }).code).toBe("UNAUTHENTICATED");
  });

  it("rejects spoofable identity headers with 403", async () => {
    const { res } = await invokeRoute(route, {
      method: "GET",
      path: `${F02_API_BASE}/health`,
      headers: {
        "x-api-key": tenantAKey,
        "x-tenant-id": "tenant-spoofed",
      },
    });
    expect(res.status).toBe(403);
    expect((res.body as { code: string }).code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("enforces required write permission with 403 for read-only key", async () => {
    const { res } = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAReadOnlyKey },
      body: makeSamplePayload("idem_readonly_01"),
    });
    expect(res.status).toBe(403);
    expect((res.body as { code: string }).code).toBe("FORBIDDEN_PERMISSION");
  });

  it("returns authenticated health status and feature metadata", async () => {
    const { res } = await invokeRoute(route, {
      method: "GET",
      path: `${F02_API_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(res.status).toBe(200);
    const body = res.body as { featureId: string; status: string; circuitState: string; totalUsageUnits: number };
    expect(body.featureId).toBe(F02_FEATURE_ID);
    expect(body.status).toBe("ok");
    expect(body.circuitState).toBe("closed");
    expect(body.totalUsageUnits).toBe(0);
  });

  it("executes full SQLite CRUD lifecycle with IoU + lexical fusion scoring", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_crud_0001"),
    });
    expect(created.res.status).toBe(201);
    const createdBody = created.res.body as {
      replayed: boolean;
      record: {
        id: string;
        version: number;
        status: string;
        result: {
          mode: string;
          cacheHit: boolean;
          latencyMs: number;
          topMatch: { nodeId: string; matchedVisionBoxId: string; iou: number; fusionScore: number };
        };
      };
      event: { type: string; subject: string };
    };
    expect(createdBody.replayed).toBe(false);
    expect(createdBody.record.version).toBe(1);
    expect(createdBody.record.status).toBe("grounded");
    expect(createdBody.record.result.mode).toBe("hybrid");
    expect(createdBody.record.result.cacheHit).toBe(false);
    expect(createdBody.record.result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(createdBody.record.result.topMatch.nodeId).toBe("btn_submit");
    expect(createdBody.record.result.topMatch.matchedVisionBoxId).toBe("vbox_1");
    expect(createdBody.record.result.topMatch.iou).toBeGreaterThan(0.8);
    expect(createdBody.event.type).toBe(F02_EVENT_TYPE);
    expect(createdBody.event.subject).toBe("tenant/tenant-alpha");

    const recordId = createdBody.record.id;

    const listed = await invokeRoute(route, {
      method: "GET",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listed.res.status).toBe(200);
    expect((listed.res.body as { count: number }).count).toBe(1);

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(fetched.res.status).toBe(200);
    expect((fetched.res.body as { record: { id: string } }).record.id).toBe(recordId);

    const patched = await invokeRoute(route, {
      method: "PATCH",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "verified", notes: "Verified bounding alignment." },
    });
    expect(patched.res.status).toBe(200);
    const patchedRecord = (patched.res.body as { record: { version: number; status: string; result: { notes?: string } } }).record;
    expect(patchedRecord.version).toBe(2);
    expect(patchedRecord.status).toBe("verified");
    expect(patchedRecord.result.notes).toBe("Verified bounding alignment.");

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleted.res.status).toBe(200);
    expect((deleted.res.body as { deleted: boolean }).deleted).toBe(true);

    const afterDelete = await invokeRoute(route, {
      method: "GET",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(afterDelete.res.status).toBe(404);
  });

  it("hits deterministic input_hash cache on identical inputs with new idempotencyKey", async () => {
    const first = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_cache_first"),
    });
    expect(first.res.status).toBe(201);
    const firstId = (first.res.body as { record: { id: string } }).record.id;

    const second = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_cache_second"),
    });
    expect(second.res.status).toBe(201);
    const secondBody = second.res.body as {
      record: {
        id: string;
        prevChecksum: string;
        result: { cacheHit: boolean; cachedFromId: string | null; topMatch: { nodeId: string } };
      };
    };
    expect(secondBody.record.id).not.toBe(firstId);
    expect(secondBody.record.result.cacheHit).toBe(true);
    expect(secondBody.record.result.cachedFromId).toBe(firstId);
    expect(secondBody.record.result.topMatch.nodeId).toBe("btn_submit");
  });

  it("replays identical idempotencyKey + payload with 200 and rejects mutated payload with 409", async () => {
    const first = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_replay_01"),
    });
    expect(first.res.status).toBe(201);
    const firstId = (first.res.body as { record: { id: string } }).record.id;

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_replay_01"),
    });
    expect(replay.res.status).toBe(200);
    expect((replay.res.body as { replayed: boolean; record: { id: string } }).replayed).toBe(true);
    expect((replay.res.body as { record: { id: string } }).record.id).toBe(firstId);

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_replay_01", { query: "cancel button instead" }),
    });
    expect(conflict.res.status).toBe(409);
    expect((conflict.res.body as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("returns 409 VERSION_CONFLICT on stale expectedVersion during PATCH", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_optlock_01"),
    });
    const recordId = (created.res.body as { record: { id: string } }).record.id;

    const firstPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "verified" },
    });
    expect(firstPatch.res.status).toBe(200);

    const stalePatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stalePatch.res.status).toBe(409);
    expect((stalePatch.res.body as { code: string; currentVersion: number }).code).toBe("VERSION_CONFLICT");
    expect((stalePatch.res.body as { currentVersion: number }).currentVersion).toBe(2);
  });

  it("prevents cross-tenant IDOR across GET, PATCH, and DELETE with 404", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_idor_01"),
    });
    const recordId = (created.res.body as { record: { id: string } }).record.id;

    const getOther = await invokeRoute(route, {
      method: "GET",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(getOther.res.status).toBe(404);

    const patchOther = await invokeRoute(route, {
      method: "PATCH",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantBKey },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(patchOther.res.status).toBe(404);

    const deleteOther = await invokeRoute(route, {
      method: "DELETE",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(deleteOther.res.status).toBe(404);
  });

  it("returns 400 VALIDATION_ERROR on invalid Zod payload", async () => {
    const { res } = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "bad",
        pageUrl: "not-a-valid-url",
        domNodes: [],
        query: "",
      },
    });
    expect(res.status).toBe(400);
    expect((res.body as { code: string }).code).toBe("VALIDATION_ERROR");
  });

  it("enforces per-tenant rate limiting with 429 and Retry-After header", async () => {
    const tightRoute = createDomVisionHybridGroundingRoute({
      db,
      rateLimiter: new TenantTokenBucketLimiter(1, 0.1),
    });

    const first = await invokeRoute(tightRoute, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_rl_01"),
    });
    expect(first.res.status).toBe(201);

    const second = await invokeRoute(tightRoute, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_rl_02"),
    });
    expect(second.res.status).toBe(429);
    expect((second.res.body as { code: string }).code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(second.res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("activates deterministic DOM-only fallback when pool degrades and circuit opens", async () => {
    const cbRoute = createDomVisionHybridGroundingRoute({
      db,
      circuitBreaker: new SlidingWindowCircuitBreaker(2, 30_000, 60_000),
    });

    const deg1 = await invokeRoute(cbRoute, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_cb_01", { simulatePoolDegraded: true }),
    });
    expect(deg1.res.status).toBe(201);
    expect((deg1.res.body as { record: { degradedFallbackUsed: boolean } }).record.degradedFallbackUsed).toBe(true);

    const deg2 = await invokeRoute(cbRoute, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_cb_02", { simulatePoolDegraded: true }),
    });
    expect(deg2.res.status).toBe(201);

    const health = await invokeRoute(cbRoute, {
      method: "GET",
      path: `${F02_API_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect((health.res.body as { status: string; circuitState: string }).status).toBe("degraded");
    expect((health.res.body as { circuitState: string }).circuitState).toBe("open");

    const autoFallback = await invokeRoute(cbRoute, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_cb_03"),
    });
    expect(autoFallback.res.status).toBe(201);
    const fbRecord = (
      autoFallback.res.body as {
        record: {
          degradedFallbackUsed: boolean;
          result: { mode: string; topMatch: { nodeId: string; matchedVisionBoxId: string | null } };
        };
      }
    ).record;
    expect(fbRecord.degradedFallbackUsed).toBe(true);
    expect(fbRecord.result.mode).toBe("dom-only-fallback");
    expect(fbRecord.result.topMatch.nodeId).toBe("btn_submit");
    expect(fbRecord.result.topMatch.matchedVisionBoxId).toBeNull();
  });

  it("keeps advance_grok_usage_ledger immutable after DELETE", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F02_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_ledger_01"),
    });
    const recordId = (created.res.body as { record: { id: string } }).record.id;
    const usageBeforeDelete = getTenantUsageTotal(db, "tenant-alpha", F02_FEATURE_ID);
    expect(usageBeforeDelete).toBeGreaterThan(0);

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F02_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleted.res.status).toBe(200);

    const usageAfterDelete = getTenantUsageTotal(db, "tenant-alpha", F02_FEATURE_ID);
    expect(usageAfterDelete).toBe(usageBeforeDelete);
  });

  it("supports roadmap alias /api/v2/r15-f02 and returns PASS for unmatched paths", async () => {
    const health = await invokeRoute(route, {
      method: "GET",
      path: `${F02_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(health.passed).toBe(false);
    expect(health.res.status).toBe(200);

    const created = await invokeRoute(route, {
      method: "POST",
      path: F02_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
      body: makeSamplePayload("idem_alias_01"),
    });
    expect(created.res.status).toBe(201);
    const id = (created.res.body as { record: { id: string } }).record.id;

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F02_ALIAS_BASE}/${id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(fetched.res.status).toBe(200);

    const unmatched = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/r15-f99/health",
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatched.passed).toBe(true);
  });
});
