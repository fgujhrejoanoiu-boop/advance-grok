import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch11Db } from "../../server/prod/batch11-runtime.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { createShadowDomBridgeRoute } from "../../server/routes/shadow-dom-iframe-canvas-pdf-bridge.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F54_ALIAS_BASE,
  F54_API_BASE,
  F54_EVENT_TYPE,
  F54_FEATURE_ID,
} from "./shadow_dom_iframe_canvas_pdf_bridge_schema.ts";

const SIGNING_SECRET = "kestrel-batch11-f54-signing-secret-54c9";

interface MockResponse {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

function createHarness(rateLimitCapacity = 60) {
  const db = openBatch11Db(":memory:");
  const env: Record<string, string | undefined> = {
    ADVANCE_GROK_SIGNING_SECRET: SIGNING_SECRET,
  };
  const handler = createShadowDomBridgeRoute({ db, env, rateLimitCapacity });

  const keyTenantA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-alpha",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const keyTenantB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-beta",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });

  async function call(
    method: string,
    pathWithQuery: string,
    options?: {
      apiKey?: string;
      body?: unknown;
      headers?: Record<string, string>;
    },
  ): Promise<MockResponse> {
    const url = new URL(`http://localhost:3000${pathWithQuery}`);
    const reqHeaders: Record<string, string> = {};
    if (options?.apiKey) {
      reqHeaders.authorization = `Bearer ${options.apiKey}`;
    }
    if (options?.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        reqHeaders[k.toLowerCase()] = v;
      }
    }

    let statusCode = 200;
    let payload: Record<string, unknown> = {};
    let rawText = "";

    const req = {
      method,
      url: pathWithQuery,
      headers: reqHeaders,
    } as unknown as IncomingMessage;

    const res = {
      setHeader: () => {},
      writeHead: (code: number) => {
        statusCode = code;
      },
      write: (chunk: string) => {
        rawText += chunk;
        return true;
      },
      end: (chunk?: string) => {
        if (chunk) rawText += chunk;
      },
    } as unknown as ServerResponse;

    const ctx = {
      req,
      res,
      url,
      method,
      path: url.pathname,
      auth: null as unknown as RouteContext["auth"],
      json: (_r: ServerResponse, code: number, data: unknown) => {
        statusCode = code;
        payload = data as Record<string, unknown>;
        rawText = JSON.stringify(data);
      },
      readBody: async () => (options?.body !== undefined ? JSON.stringify(options.body) : ""),
    } as unknown as RouteContext;

    await handler(ctx);
    return { status: statusCode, body: payload, rawText };
  }

  return { db, call, keyA: keyTenantA.rawKey, keyB: keyTenantB.rawKey };
}

function buildValidPayload(idempotencyKey = "f54-idem-001") {
  return {
    idempotencyKey,
    erpOrigin: "https://erp.example.com",
    pierceDepth: 6,
    operationMode: "read" as const,
    trustedOrigins: ["https://widgets.trusted.example.com"],
    frames: [
      {
        frameId: "root-erp",
        origin: "https://erp.example.com",
        depth: 0,
        crossOrigin: false,
        sandboxed: false,
        trustedOrigin: true,
        shadowRootCount: 3,
        shadowModes: ["open", "open", "open"],
        requestedMode: "read" as const,
      },
      {
        frameId: "nested-shadow-iframe",
        origin: "https://widgets.trusted.example.com",
        depth: 2,
        crossOrigin: true,
        sandboxed: false,
        trustedOrigin: true,
        shadowRootCount: 2,
        shadowModes: ["open", "open"],
        requestedMode: "read" as const,
      },
    ],
    canvasPdfRegions: [
      {
        regionId: "invoice-pdf-crop-1",
        kind: "pdf" as const,
        frameId: "root-erp",
        x: 12,
        y: 24,
        width: 320,
        height: 180,
        vlmPrompt: "Extract invoice total",
        resolved: true,
      },
      {
        regionId: "chart-canvas-crop-2",
        kind: "canvas" as const,
        frameId: "nested-shadow-iframe",
        x: 0,
        y: 0,
        width: 400,
        height: 220,
        vlmPrompt: "Read KPI bar value",
        resolved: true,
      },
    ],
  };
}

describe("R15-F54 Shadow-DOM, Iframe & Canvas/PDF Bridge", () => {
  it("resolves nested shadow-DOM, cross-origin iframe target attach, and canvas/PDF crops with >=0.95 SLA", async () => {
    const { call, keyA } = createHarness();
    const res = await call("POST", `${F54_API_BASE}/`, {
      apiKey: keyA,
      body: buildValidPayload("f54-nested-001"),
    });

    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    expect(res.body.replayed).toBe(false);
    const data = res.body.data as Record<string, unknown>;
    expect(data.framesPierced).toBe(2);
    expect(data.canvasCropsCount).toBe(2);
    expect(data.resolveSuccessRate).toBeGreaterThanOrEqual(0.95);
    expect(data.status).toBe("resolved");
    const result = data.result as Record<string, unknown>;
    expect(result.cdpMethod).toBe("DOM.getDocument");
    expect(result.crossOriginTargetsAttached).toEqual(["nested-shadow-iframe"]);
    expect(result.shadowRootsTraversed).toBe(5);
    expect(Array.isArray(result.traversalPlan)).toBe(true);
    const event = res.body.event as Record<string, unknown>;
    expect(event.type).toBe(F54_EVENT_TYPE);
  });

  it("blocks write-mode on sandboxed or untrusted cross-origin frames with 403 SANDBOXED_FRAME_READ_ONLY", async () => {
    const { call, keyA } = createHarness();
    const payload = buildValidPayload("f54-sandbox-write-001");
    payload.operationMode = "write" as "read";
    payload.frames.push({
      frameId: "untrusted-payment-frame",
      origin: "https://untrusted.thirdparty.example.net",
      depth: 1,
      crossOrigin: true,
      sandboxed: true,
      trustedOrigin: false,
      shadowRootCount: 1,
      shadowModes: ["open"],
      requestedMode: "write" as "read",
    });

    const res = await call("POST", `${F54_API_BASE}/`, { apiKey: keyA, body: payload });
    expect(res.status).toBe(403);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe("SANDBOXED_FRAME_READ_ONLY");
    expect(res.body.blockedFrames).toEqual(["untrusted-payment-frame"]);
  });

  it("verifies HMAC-SHA256 bridge receipt with 200 valid and 401 invalid", async () => {
    const { call, keyA } = createHarness();
    const created = await call("POST", `${F54_API_BASE}/`, {
      apiKey: keyA,
      body: buildValidPayload("f54-receipt-001"),
    });
    const record = created.body.data as Record<string, unknown>;

    const okRes = await call("POST", `${F54_API_BASE}/receipt/verify`, {
      apiKey: keyA,
      body: {
        erpOrigin: record.erpOrigin,
        framesPierced: record.framesPierced,
        canvasCropsCount: record.canvasCropsCount,
        resolveSuccessRate: record.resolveSuccessRate,
        bridgeReceiptHmac: record.bridgeReceiptHmac,
      },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.valid).toBe(true);

    const badRes = await call("POST", `${F54_API_BASE}/receipt/verify`, {
      apiKey: keyA,
      body: {
        erpOrigin: record.erpOrigin,
        framesPierced: record.framesPierced,
        canvasCropsCount: record.canvasCropsCount,
        resolveSuccessRate: record.resolveSuccessRate,
        bridgeReceiptHmac: "0".repeat(64),
      },
    });
    expect(badRes.status).toBe(401);
    expect(badRes.body.valid).toBe(false);
  });

  it("enforces idempotency replay (200) and conflict (409) on changed payload", async () => {
    const { call, keyA } = createHarness();
    const body = buildValidPayload("f54-idem-replay-001");
    const first = await call("POST", `${F54_API_BASE}/`, { apiKey: keyA, body });
    expect(first.status).toBe(201);

    const replay = await call("POST", `${F54_API_BASE}/`, { apiKey: keyA, body });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const changed = { ...body, pierceDepth: 10 };
    const conflict = await call("POST", `${F54_API_BASE}/`, { apiKey: keyA, body: changed });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("isolates records across tenants with 404 on cross-tenant GET/PATCH/DELETE", async () => {
    const { call, keyA, keyB } = createHarness();
    const created = await call("POST", `${F54_API_BASE}/`, {
      apiKey: keyA,
      body: buildValidPayload("f54-iso-001"),
    });
    const id = (created.body.data as Record<string, unknown>).id as string;

    expect((await call("GET", `${F54_API_BASE}/${id}`, { apiKey: keyB })).status).toBe(404);
    expect(
      (
        await call("PATCH", `${F54_API_BASE}/${id}`, {
          apiKey: keyB,
          body: { expectedVersion: 1, status: "archived" },
        })
      ).status,
    ).toBe(404);
    expect((await call("DELETE", `${F54_API_BASE}/${id}`, { apiKey: keyB })).status).toBe(404);
  });

  it("rejects spoofed x-tenant-id header with 403", async () => {
    const { call, keyA } = createHarness();
    const res = await call("GET", `${F54_API_BASE}/health`, {
      apiKey: keyA,
      headers: { "x-tenant-id": "tenant-beta" },
    });
    expect(res.status).toBe(403);
  });

  it("enforces optimistic concurrency locking on PATCH with 409 VERSION_CONFLICT", async () => {
    const { call, keyA } = createHarness();
    const created = await call("POST", `${F54_API_BASE}/`, {
      apiKey: keyA,
      body: buildValidPayload("f54-lock-001"),
    });
    const id = (created.body.data as Record<string, unknown>).id as string;

    const ok = await call("PATCH", `${F54_API_BASE}/${id}`, {
      apiKey: keyA,
      body: { expectedVersion: 1, status: "quarantined", bridgeNotes: "manual review" },
    });
    expect(ok.status).toBe(200);
    expect((ok.body.data as Record<string, unknown>).version).toBe(2);

    const stale = await call("PATCH", `${F54_API_BASE}/${id}`, {
      apiKey: keyA,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("VERSION_CONFLICT");
  });

  it("verifies immutable audit chain and detects payload_hash tampering", async () => {
    const { db, call, keyA } = createHarness();
    await call("POST", `${F54_API_BASE}/`, {
      apiKey: keyA,
      body: buildValidPayload("f54-audit-001"),
    });
    const second = await call("POST", `${F54_API_BASE}/`, {
      apiKey: keyA,
      body: buildValidPayload("f54-audit-002"),
    });
    const secondId = (second.body.data as Record<string, unknown>).id as string;

    const validRes = await call("GET", `${F54_API_BASE}/audit/verify`, { apiKey: keyA });
    expect(validRes.status).toBe(200);
    const validData = validRes.body.data as Record<string, unknown>;
    expect(validData.valid).toBe(true);
    expect(validData.count).toBe(2);

    db.prepare(
      `UPDATE advance_grok_shadow_dom_bridges_f54 SET payload_hash = ? WHERE id = ?`,
    ).run("tampered-hash", secondId);

    const tamperRes = await call("GET", `${F54_API_BASE}/audit/verify`, { apiKey: keyA });
    expect(tamperRes.status).toBe(200);
    const tamperData = tamperRes.body.data as Record<string, unknown>;
    expect(tamperData.valid).toBe(false);
    expect(tamperData.brokenAtId).toBe(secondId);
  });

  it("enforces per-tenant token bucket rate limiting with 429", async () => {
    const { call, keyA } = createHarness(2);
    expect(
      (await call("POST", `${F54_API_BASE}/`, { apiKey: keyA, body: buildValidPayload("f54-rl-1") }))
        .status,
    ).toBe(201);
    expect(
      (await call("POST", `${F54_API_BASE}/`, { apiKey: keyA, body: buildValidPayload("f54-rl-2") }))
        .status,
    ).toBe(201);
    const limited = await call("POST", `${F54_API_BASE}/`, {
      apiKey: keyA,
      body: buildValidPayload("f54-rl-3"),
    });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("opens circuit breaker after repeated CDP failures and returns 503 SES2 envelope", async () => {
    const { call, keyA } = createHarness(20);
    for (let i = 1; i <= 5; i++) {
      const failBody = { ...buildValidPayload(`f54-cb-fail-${i}`), simulateFailure: true };
      const failRes = await call("POST", `${F54_API_BASE}/`, { apiKey: keyA, body: failBody });
      expect(failRes.status).toBe(503);
      expect(failRes.body.error).toBe("SHADOW_BRIDGE_CDP_FAILURE");
    }
    const openRes = await call("POST", `${F54_API_BASE}/`, {
      apiKey: keyA,
      body: buildValidPayload("f54-cb-after-open"),
    });
    expect(openRes.status).toBe(503);
    expect(openRes.body.error).toBe("SHADOW_BRIDGE_CIRCUIT_OPEN");
    expect(openRes.body.ses2).toBeDefined();
  });

  it("serves identical endpoints via alias /api/v2/r15-f54 and supports SSE stream + delete", async () => {
    const { call, keyA } = createHarness();
    const health = await call("GET", `${F54_ALIAS_BASE}/health`, { apiKey: keyA });
    expect(health.status).toBe(200);
    expect((health.body.data as Record<string, unknown>).featureId).toBe(F54_FEATURE_ID);

    const created = await call("POST", `${F54_ALIAS_BASE}/`, {
      apiKey: keyA,
      body: buildValidPayload("f54-alias-001"),
    });
    expect(created.status).toBe(201);
    const id = (created.body.data as Record<string, unknown>).id as string;

    const stream = await call("GET", `${F54_ALIAS_BASE}/${id}/stream`, { apiKey: keyA });
    expect(stream.status).toBe(200);
    expect(stream.rawText).toContain("shadow_dom_bridge.resolved");

    const del = await call("DELETE", `${F54_ALIAS_BASE}/${id}`, { apiKey: keyA });
    expect(del.status).toBe(200);
    expect(del.body.deletedId).toBe(id);
  });
});
