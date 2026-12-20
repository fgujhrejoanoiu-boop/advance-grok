import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openBatch9Db } from "../../server/prod/batch9-runtime.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { createSelectorAutoRepairRoute } from "../../server/routes/self-healing-semantic-selector-auto-repair.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F43_ALIAS_BASE,
  F43_API_BASE,
  F43_CONTRACT,
  F43_FEATURE_ID,
} from "./self_healing_semantic_selector_auto_repair_schema.ts";

const SIGNING_SECRET = "kestrel-f43-selector-hmac-key-0123456789abcdef";

const F43_PERMISSIONS = ["selector:repair:read", "selector:repair:write"] as const;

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
  handler: ReturnType<typeof createSelectorAutoRepairRoute>;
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
  const db = openBatch9Db(":memory:");
  const keyA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-alpha",
    roles: ["admin"],
    permissions: [...F43_PERMISSIONS],
  }).rawKey;
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-beta",
    roles: ["admin"],
    permissions: [...F43_PERMISSIONS],
  }).rawKey;

  const handler = createSelectorAutoRepairRoute({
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
      method: params.method,
      path: url.pathname,
      url,
    auth: { mode: "none" } as unknown as RouteContext["auth"],
      json: (res, statusCode, payload) => {
        res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
      },
      readBody: async () => params.body ?? {},
    };
    const result = await handler(ctx);
    return { res: mockRes, result };
  };

  return { db, handler, keyA, keyB, invoke };
}

function validRepairPayload(idempotencyKey = "idem-f43-001"): Record<string, unknown> {
  return {
    idempotencyKey,
    brokenSelector: "#submit-order-btn-old",
    expectedAxRole: "button",
    expectedAccessibleName: "Submit Order",
    previousBbox: { x: 100, y: 200, w: 120, h: 40 },
    minConfidence: 0.94,
    candidates: [
      {
        selector: "a.cancel-link",
        axRole: "link",
        accessibleName: "Cancel",
        bbox: { x: 300, y: 200, w: 80, h: 30 },
        tagMatches: false,
      },
      {
        selector: "button[data-testid='submit-order-v2']",
        axRole: "button",
        accessibleName: "Submit Order",
        bbox: { x: 102, y: 200, w: 120, h: 40 },
        tagMatches: true,
      },
    ],
  };
}

describe("R15-F43 Self-Healing Semantic Selector Auto-Repair", () => {
  it("serves health metadata on /health and /healthz", async () => {
    const { invoke, keyA } = createTestHarness();
    const h1 = await invoke({ method: "GET", path: `${F43_API_BASE}/health`, apiKey: keyA });
    const h2 = await invoke({ method: "GET", path: `${F43_API_BASE}/healthz`, apiKey: keyA });
    expect(h1.res.getStatus()).toBe(200);
    expect(h1.res.getJson().featureId).toBe(F43_FEATURE_ID);
    expect(h1.res.getJson().contract).toBe(F43_CONTRACT);
    expect(h1.res.getJson().semanticSelectorAutoHealEnabled).toBe(true);
    expect(h2.res.getStatus()).toBe(200);
  });

  it("repairs broken selector via AX-role + accessible name + bbox IoU above 94% confidence", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-repair-ok"),
    });
    expect(created.res.getStatus()).toBe(201);
    const json = created.res.getJson();
    expect(json.replayed).toBe(false);
    const record = json.record as Record<string, unknown>;
    expect(record.brokenSelector).toBe("#submit-order-btn-old");
    expect(record.repairedSelector).toBe("button[data-testid='submit-order-v2']");
    expect(Number(record.confidenceScore)).toBeGreaterThanOrEqual(0.94);
    expect(record.preClickAssertPassed).toBe(true);
    expect(typeof record.repairReceiptHmac).toBe("string");
  });

  it("returns 400 PRE_CLICK_ASSERT_FAILED when no safe candidate meets threshold", async () => {
    const { invoke, keyA } = createTestHarness();
    const bad = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "idem-unsafe",
        brokenSelector: "#pay-now",
        expectedAxRole: "button",
        expectedAccessibleName: "Pay Now",
        previousBbox: { x: 10, y: 20, w: 100, h: 40 },
        minConfidence: 0.94,
        candidates: [
          {
            selector: "div.ad-banner",
            axRole: "link",
            accessibleName: "Close Ad",
            bbox: { x: 500, y: 600, w: 200, h: 50 },
            tagMatches: false,
          },
        ],
      },
    });
    expect(bad.res.getStatus()).toBe(400);
    expect(bad.res.getJson().code).toBe("PRE_CLICK_ASSERT_FAILED");
  });

  it("verifies HMAC-SHA256 repair receipt (200 valid, 401 tampered)", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-receipt"),
    });
    const record = created.res.getJson().record as Record<string, unknown>;

    const ok = await invoke({
      method: "POST",
      path: `${F43_API_BASE}/receipt/verify`,
      apiKey: keyA,
      body: {
        brokenSelector: record.brokenSelector,
        repairedSelector: record.repairedSelector,
        repairReceiptHmac: record.repairReceiptHmac,
      },
    });
    expect(ok.res.getStatus()).toBe(200);
    expect(ok.res.getJson().valid).toBe(true);

    const tampered = await invoke({
      method: "POST",
      path: `${F43_API_BASE}/receipt/verify`,
      apiKey: keyA,
      body: {
        brokenSelector: record.brokenSelector,
        repairedSelector: "button.evil-override",
        repairReceiptHmac: record.repairReceiptHmac,
      },
    });
    expect(tampered.res.getStatus()).toBe(401);
    expect(tampered.res.getJson().code).toBe("INVALID_REPAIR_RECEIPT");
  });

  it("replays identical idempotencyKey with 200 and rejects mismatched payload with 409", async () => {
    const { invoke, keyA } = createTestHarness();
    const first = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-dup"),
    });
    expect(first.res.getStatus()).toBe(201);

    const replay = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-dup"),
    });
    expect(replay.res.getStatus()).toBe(200);
    expect(replay.res.getJson().replayed).toBe(true);

    const conflictBody = validRepairPayload("idem-dup");
    conflictBody.brokenSelector = "#different-selector";
    const conflict = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: conflictBody,
    });
    expect(conflict.res.getStatus()).toBe(409);
    expect(conflict.res.getJson().code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("supports PATCH with optimistic locking and returns 409 on stale expectedVersion", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-patch"),
    });
    const id = String((created.res.getJson().record as Record<string, unknown>).id);

    const updated = await invoke({
      method: "PATCH",
      path: `${F43_API_BASE}/${id}`,
      apiKey: keyA,
      body: { expectedVersion: 1, status: "manual_review" },
    });
    expect(updated.res.getStatus()).toBe(200);
    const updatedRec = updated.res.getJson().record as Record<string, unknown>;
    expect(updatedRec.status).toBe("manual_review");
    expect(updatedRec.version).toBe(2);

    const stale = await invoke({
      method: "PATCH",
      path: `${F43_API_BASE}/${id}`,
      apiKey: keyA,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stale.res.getStatus()).toBe(409);
    expect(stale.res.getJson().code).toBe("VERSION_CONFLICT");
  });

  it("prevents cross-tenant IDOR with 404 on GET, PATCH, and DELETE", async () => {
    const { invoke, keyA, keyB } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-idor"),
    });
    const id = String((created.res.getJson().record as Record<string, unknown>).id);

    const g = await invoke({ method: "GET", path: `${F43_API_BASE}/${id}`, apiKey: keyB });
    const p = await invoke({
      method: "PATCH",
      path: `${F43_API_BASE}/${id}`,
      apiKey: keyB,
      body: { expectedVersion: 1, status: "archived" },
    });
    const d = await invoke({ method: "DELETE", path: `${F43_API_BASE}/${id}`, apiKey: keyB });

    expect(g.res.getStatus()).toBe(404);
    expect(p.res.getStatus()).toBe(404);
    expect(d.res.getStatus()).toBe(404);
  });

  it("rejects spoofed x-tenant-id header with 403", async () => {
    const { invoke, keyA } = createTestHarness();
    const res = await invoke({
      method: "GET",
      path: F43_API_BASE,
      apiKey: keyA,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(res.res.getStatus()).toBe(403);
  });

  it("enforces tenant rate limiting with 429 and Retry-After header", async () => {
    const { invoke, keyA } = createTestHarness(1);
    const first = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-rate-1"),
    });
    expect(first.res.getStatus()).toBe(201);

    const second = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-rate-2"),
    });
    expect(second.res.getStatus()).toBe(429);
    expect(second.res.getHeaders().get("retry-after")).toBeDefined();
  });

  it("returns 503 SES-2 fallback envelope when relocator is degraded", async () => {
    const { invoke, keyA } = createTestHarness();
    const body = validRepairPayload("idem-degraded");
    body.simulateRelocatorDegraded = true;
    const res = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body,
    });
    expect(res.res.getStatus()).toBe(503);
    expect(res.res.getJson().degraded_fallback_used).toBe(true);
  });

  it("streams SSE progress frames from GET /:id/stream", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-sse"),
    });
    const id = String((created.res.getJson().record as Record<string, unknown>).id);
    const stream = await invoke({
      method: "GET",
      path: `${F43_API_BASE}/${id}/stream`,
      apiKey: keyA,
    });
    expect(stream.res.getStatus()).toBe(200);
    expect(stream.res.getHeaders().get("content-type")).toContain("text/event-stream");
    expect(stream.res.getBody()).toContain("event: repair.scored");
    expect(stream.res.getBody()).toContain("event: repair.completed");
  });

  it("maintains valid SHA-256 audit chain and preserves immutable usageTotal after DELETE", async () => {
    const { invoke, keyA } = createTestHarness();
    const c1 = await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-audit-1"),
    });
    await invoke({
      method: "POST",
      path: F43_API_BASE,
      apiKey: keyA,
      body: validRepairPayload("idem-audit-2"),
    });

    const audit = await invoke({
      method: "GET",
      path: `${F43_API_BASE}/audit/verify`,
      apiKey: keyA,
    });
    expect(audit.res.getStatus()).toBe(200);
    expect(audit.res.getJson().ok).toBe(true);
    expect(audit.res.getJson().entryCount).toBe(2);

    const id1 = String((c1.res.getJson().record as Record<string, unknown>).id);
    const del = await invoke({ method: "DELETE", path: `${F43_API_BASE}/${id1}`, apiKey: keyA });
    expect(del.res.getStatus()).toBe(200);
    expect(del.res.getJson().deleted).toBe(true);

    const list = await invoke({ method: "GET", path: F43_API_BASE, apiKey: keyA });
    expect(list.res.getStatus()).toBe(200);
    expect(list.res.getJson().count).toBe(1);
    expect(list.res.getJson().usageTotal).toBe(2);
  });

  it("supports /api/v2/r15-f43 alias base and returns PASS for unmatched routes", async () => {
    const { invoke, keyA } = createTestHarness();
    const aliasHealth = await invoke({
      method: "GET",
      path: `${F43_ALIAS_BASE}/health`,
      apiKey: keyA,
    });
    expect(aliasHealth.res.getStatus()).toBe(200);
    expect(aliasHealth.res.getJson().featureId).toBe(F43_FEATURE_ID);

    const unmatched = await invoke({
      method: "GET",
      path: "/api/v2/unrelated-route",
      apiKey: keyA,
    });
    expect(unmatched.result).toBe(PASS);
  });
});
