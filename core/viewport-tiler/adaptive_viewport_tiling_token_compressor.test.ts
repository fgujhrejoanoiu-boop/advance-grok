import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch15Db } from "../../server/prod/batch15-runtime.ts";
import { createViewportTilerRoute } from "../../server/routes/adaptive-viewport-tiling-token-compressor.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F75_ALIAS_BASE,
  F75_API_BASE,
  F75_FEATURE_ID,
} from "./adaptive_viewport_tiling_token_compressor_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f75-signing-secret-0123456789abcdef",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createViewportTilerRoute>,
  input: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<InvokeResult> {
  let status = 200;
  let body: Record<string, unknown> = {};
  let rawText = "";
  const req = {
    method: input.method,
    url: input.url,
    headers: input.headers ?? {},
  } as unknown as IncomingMessage;
  const res = {
    setHeader() {
      return this;
    },
    writeHead(code: number) {
      status = code;
      return this;
    },
    write(chunk: string | Buffer) {
      rawText += chunk.toString();
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) rawText += chunk.toString();
    },
  } as unknown as ServerResponse;

  const parsedUrl = new URL(`http://127.0.0.1${input.url}`);
  const ctx: RouteContext = {
    req,
    res,
    url: parsedUrl,
    path: parsedUrl.pathname,
    method: input.method,
    auth: null as unknown as RouteContext["auth"],
    json(_r, code, payload) {
      status = code;
      body = payload as Record<string, unknown>;
    },
    async readBody() {
      return input.body === undefined ? "" : JSON.stringify(input.body);
    },
  };

  await handler(ctx);
  return { status, body, rawText };
}

describe("R15-F75 Adaptive Viewport Tiling & Token Compressor", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch15Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f75-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f75-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f75-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createViewportTilerRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { db, handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("achieves >= 60% image token savings with ROI-crop, WebP diff, and AXTree overlay", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-compress-001",
        viewportLabel: "checkout-4k-desktop",
        widthPx: 3840,
        heightPx: 2160,
        originalTokens: 2400,
        webpDiffEnabled: true,
        axTreeOverlayEnabled: true,
        roiBoxes: [
          { label: "order-summary", x: 100, y: 120, width: 640, height: 480 },
          { label: "pay-button", x: 200, y: 650, width: 240, height: 64 },
        ],
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(Number(data.tokenSavingsPct)).toBeGreaterThanOrEqual(60);
    expect(Number(data.compressedTokens)).toBeLessThanOrEqual(2400 * 0.4);
    expect(result.meets60PctSavingsTarget).toBe(true);
    expect(data.degradedFallbackUsed).toBe(false);
    expect(data.zoomPassTriggered).toBe(false);
  });

  it("masks PII regions before crop and reports piiMaskedCount", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-pii-001",
        viewportLabel: "billing-profile",
        roiBoxes: [
          { label: "card-number", x: 40, y: 80, width: 300, height: 48, containsPii: true },
          { label: "ssn-field", x: 40, y: 150, width: 200, height: 40, containsPii: true },
          { label: "submit-btn", x: 40, y: 220, width: 160, height: 44 },
        ],
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    const tiles = result.tiles as Array<Record<string, unknown>>;
    expect(data.piiMaskedCount).toBe(2);
    expect(result.piiMaskedBeforeCrop).toBe(true);
    expect(tiles[0].maskedBeforeCrop).toBe(true);
    expect(tiles[0].redactionMode).toBe("pre_crop_solid_mask");
    expect(typeof tiles[0].piiMaskHash).toBe("string");
    expect(tiles[2].maskedBeforeCrop).toBe(false);
  });

  it("triggers automatic 2x ROI zoom pass for small icons (isSmallIcon or min side < 24)", async () => {
    const { handler, tenantA } = setup();
    const byFlag = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-zoom-flag-001",
        viewportLabel: "toolbar-icons",
        roiBoxes: [{ label: "close-x", x: 10, y: 10, width: 28, height: 28, isSmallIcon: true }],
      },
    });
    expect(byFlag.status).toBe(201);
    const d1 = byFlag.body.data as Record<string, unknown>;
    expect(d1.zoomPassTriggered).toBe(true);
    expect((d1.result as Record<string, unknown>).zoomScaleFactor).toBe(2);

    const byDim = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-zoom-dim-001",
        viewportLabel: "tiny-chevron",
        roiBoxes: [{ label: "chevron", x: 120, y: 40, width: 16, height: 18 }],
      },
    });
    expect(byDim.status).toBe(201);
    const d2 = byDim.body.data as Record<string, unknown>;
    expect(d2.zoomPassTriggered).toBe(true);
    const tiles = (d2.result as Record<string, unknown>).tiles as Array<Record<string, unknown>>;
    expect(tiles[0].zoomedDimensions).toEqual({ width: 32, height: 36 });
  });

  it("supports alias route /api/v2/r15-f75 and flags degraded fallback when WebP/AXTree disabled", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F75_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-alias-001",
        viewportLabel: "legacy-canvas",
        webpDiffEnabled: false,
        axTreeOverlayEnabled: false,
        roiBoxes: [{ label: "main-panel", x: 0, y: 0, width: 1280, height: 720 }],
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    expect(data.degradedFallbackUsed).toBe(true);
    expect(Number(data.tokenSavingsPct)).toBeGreaterThanOrEqual(60);
  });

  it("verifies HMAC-SHA256 tiler receipt (200) and rejects tampered signature (401)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-hmac-001",
        viewportLabel: "dashboard-main",
        roiBoxes: [{ label: "kpi-card", x: 24, y: 24, width: 400, height: 200 }],
      },
    });
    const record = created.body.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F75_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        viewportLabel: record.viewportLabel,
        compressedTokens: record.compressedTokens,
        tilerReceiptHmac: record.tilerReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F75_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        viewportLabel: record.viewportLabel,
        compressedTokens: record.compressedTokens,
        tilerReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
    expect(bad.body.valid).toBe(false);
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f75-idem-001",
      viewportLabel: "settings-page",
      roiBoxes: [{ label: "form", x: 10, y: 10, width: 500, height: 300 }],
    };

    const first = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, viewportLabel: "different-page" },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces optimistic locking on PATCH (200 -> 409)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-lock-001",
        viewportLabel: "report-view",
        roiBoxes: [{ label: "table", x: 0, y: 0, width: 800, height: 600 }],
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const updated = await invoke(handler, {
      method: "PATCH",
      url: `${F75_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "cached", notes: "Pinned in L2 tile cache" },
    });
    expect(updated.status).toBe(200);
    expect((updated.body.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F75_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stale.status).toBe(409);
  });

  it("enforces cross-tenant isolation (404) across GET, PATCH, DELETE", async () => {
    const { handler, tenantA, tenantB } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-iso-001",
        viewportLabel: "private-admin",
        roiBoxes: [{ label: "secret-box", x: 10, y: 20, width: 200, height: 100 }],
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const getOther = await invoke(handler, {
      method: "GET",
      url: `${F75_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(getOther.status).toBe(404);

    const patchOther = await invoke(handler, {
      method: "PATCH",
      url: `${F75_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
      body: { expectedVersion: 1, status: "invalidated" },
    });
    expect(patchOther.status).toBe(404);

    const delOther = await invoke(handler, {
      method: "DELETE",
      url: `${F75_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(delOther.status).toBe(404);
  });

  it("enforces RBAC (401 unauthenticated, 403 read-only)", async () => {
    const { handler, tenantAReadOnly } = setup();
    const unauth = await invoke(handler, { method: "GET", url: F75_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f75-ro-001",
        viewportLabel: "readonly-test",
        roiBoxes: [{ label: "box", x: 0, y: 0, width: 100, height: 100 }],
      },
    });
    expect(forbidden.status).toBe(403);
  });

  it("streams SSE event and verifies audit chain integrity", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-sse-001",
        viewportLabel: "stream-view",
        roiBoxes: [{ label: "chart", x: 50, y: 50, width: 600, height: 400 }],
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F75_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("viewport_tiler.compressed");
    expect(sse.rawText).toContain(F75_FEATURE_ID);

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F75_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);
    expect((audit.body.data as Record<string, unknown>).checkedCount).toBe(1);
  });

  it("supports health, list, delete, and rate limit 429", async () => {
    const { handler, tenantA } = setup(2);
    const health = await invoke(handler, {
      method: "GET",
      url: `${F75_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);
    expect((health.body.data as Record<string, unknown>).featureId).toBe(F75_FEATURE_ID);

    const first = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-rl-001",
        viewportLabel: "v1",
        roiBoxes: [{ label: "b1", x: 0, y: 0, width: 100, height: 100 }],
      },
    });
    expect(first.status).toBe(201);
    const id = String((first.body.data as Record<string, unknown>).id);

    const list = await invoke(handler, {
      method: "GET",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(list.status).toBe(200);
    expect((list.body.data as unknown[]).length).toBe(1);

    const second = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-rl-002",
        viewportLabel: "v2",
        roiBoxes: [{ label: "b2", x: 0, y: 0, width: 100, height: 100 }],
      },
    });
    expect(second.status).toBe(201);

    const limited = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-rl-003",
        viewportLabel: "v3",
        roiBoxes: [{ label: "b3", x: 0, y: 0, width: 100, height: 100 }],
      },
    });
    expect(limited.status).toBe(429);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F75_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
    expect(del.body.deletedId).toBe(id);
  });

  it("rejects empty roiBoxes with 400 validation error", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F75_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f75-bad-001",
        viewportLabel: "empty-roi",
        roiBoxes: [],
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("VALIDATION_ERROR");
  });
});
