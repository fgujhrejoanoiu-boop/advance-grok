import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch1Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch1-runtime.ts";
import { createRustCdpBidiMultiplexerV2Route } from "../../server/routes/rust-cdp-bidi-multiplexer-v2.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F01_ALIAS_BASE, F01_API_BASE, F01_FEATURE_ID } from "./rust_cdp_bidi_multiplexer_v2_schema.ts";
import { RustCdpBidiMultiplexerV2Service } from "./rust_cdp_bidi_multiplexer_v2_service.ts";

interface CapturedResponse {
  status: number;
  body: unknown;
  rawText: string;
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
    rawText: "",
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
    end(chunk?: string) {
      captured.status = res.statusCode;
      captured.rawText = chunk ?? "";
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

describe("R15-F01 Rust CDP/BiDi Multiplexer v2 (4-layer production)", () => {
  it("persists DAG job with checkpoints in SQLite, supports SSE stream, optimistic locking, and cascading delete while keeping usage ledger immutable", async () => {
    const db = openBatch1Db(":memory:");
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
    const route = createRustCdpBidiMultiplexerV2Route({ db });
    const service = new RustCdpBidiMultiplexerV2Service(db);

    const payload = {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "idem-f01-0001",
      protocol: "hybrid",
      nodes: [
        { id: "n1", command: "navigate", targetUrl: "https://example.com" },
        { id: "n2", command: "click", selector: "#submit" },
      ],
      edges: [{ from: "n1", to: "n2" }],
    };

    const createCall = makeCtx("POST", F01_API_BASE, { authorization: `Bearer ${keyA.rawKey}` }, payload);
    await route(createCall.ctx);
    expect(createCall.captured.status).toBe(201);
    const created = createCall.captured.body as {
      id: string;
      version: number;
      executionOrder: string[];
      checkpointsCount: number;
    };
    expect(created.executionOrder).toEqual(["n1", "n2"]);
    expect(created.checkpointsCount).toBe(2);
    expect(getTenantUsageTotal(db, "tenant_a", F01_FEATURE_ID)).toBe(2);

    // Idempotency replay returns 200 with same ID
    const replayCall = makeCtx("POST", F01_ALIAS_BASE, { "x-api-key": keyA.rawKey }, payload);
    await route(replayCall.ctx);
    expect(replayCall.captured.status).toBe(200);
    expect((replayCall.captured.body as { id: string }).id).toBe(created.id);

    // Idempotency conflict with different payload returns 409
    const conflictCall = makeCtx(
      "POST",
      F01_API_BASE,
      { "x-api-key": keyA.rawKey },
      { ...payload, protocol: "cdp" },
    );
    await route(conflictCall.ctx);
    expect(conflictCall.captured.status).toBe(409);

    // Cross-tenant IDOR attempt returns 404
    const idorCall = makeCtx("GET", `${F01_API_BASE}/${created.id}`, { "x-api-key": keyB.rawKey });
    await route(idorCall.ctx);
    expect(idorCall.captured.status).toBe(404);

    // SSE stream returns CloudEvents frames
    const sseCall = makeCtx("GET", `${F01_API_BASE}/${created.id}/stream`, { "x-api-key": keyA.rawKey });
    await route(sseCall.ctx);
    expect(sseCall.captured.status).toBe(200);
    expect(sseCall.captured.rawText).toContain("com.kestrel.r15.rust_cdp_bidi_multiplexer_v2.v1");

    // Optimistic locking: valid version succeeds, stale version returns 409
    const patchOk = makeCtx(
      "PATCH",
      `${F01_API_BASE}/${created.id}`,
      { "x-api-key": keyA.rawKey },
      { expectedVersion: 1, status: "completed", notes: "verified" },
    );
    await route(patchOk.ctx);
    expect(patchOk.captured.status).toBe(200);
    expect((patchOk.captured.body as { version: number }).version).toBe(2);

    const patchStale = makeCtx(
      "PATCH",
      `${F01_API_BASE}/${created.id}`,
      { "x-api-key": keyA.rawKey },
      { expectedVersion: 1, status: "cancelled" },
    );
    await route(patchStale.ctx);
    expect(patchStale.captured.status).toBe(409);

    // Delete cascades checkpoints, but usage ledger remains immutable (2 + 1 = 3)
    const delCall = makeCtx("DELETE", `${F01_API_BASE}/${created.id}`, { "x-api-key": keyA.rawKey });
    await route(delCall.ctx);
    expect(delCall.captured.status).toBe(200);
    expect(service.getCheckpointsCount("tenant_a", created.id)).toBe(0);
    expect(getTenantUsageTotal(db, "tenant_a", F01_FEATURE_ID)).toBe(3);
    db.close();
  });

  it("rejects DAG cycles (400), SSRF private URLs (400), spoofed headers (403), unauthenticated calls (401), and enforces 429 + circuit breaker fallback", async () => {
    const db = openBatch1Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant_sec",
      actorId: "op_sec",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    });
    const breaker = new SlidingWindowCircuitBreaker(2, 30_000, 15_000);
    const limiter = new TenantTokenBucketLimiter(4, 0);
    const route = createRustCdpBidiMultiplexerV2Route({ db, breaker, limiter });

    // Unauthenticated -> 401
    const unauth = makeCtx("GET", `${F01_API_BASE}/health`, {});
    await route(unauth.ctx);
    expect(unauth.captured.status).toBe(401);

    // Spoofed header -> 403
    const spoofed = makeCtx("GET", `${F01_API_BASE}/health`, {
      "x-api-key": key.rawKey,
      "x-tenant-id": "tenant_other",
    });
    await route(spoofed.ctx);
    expect(spoofed.captured.status).toBe(403);

    // SSRF blocked -> 400
    const ssrf = makeCtx(
      "POST",
      F01_API_BASE,
      { "x-api-key": key.rawKey },
      {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-ssrf-1",
        nodes: [{ id: "n1", command: "navigate", targetUrl: "http://169.254.169.254/latest/meta-data" }],
        edges: [],
      },
    );
    await route(ssrf.ctx);
    expect(ssrf.captured.status).toBe(400);

    // DAG cycle rejected via Kahn's algorithm -> 400
    const cyclic = makeCtx(
      "POST",
      F01_API_BASE,
      { "x-api-key": key.rawKey },
      {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-cycle-1",
        nodes: [
          { id: "a", command: "click" },
          { id: "b", command: "click" },
        ],
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "a" },
        ],
      },
    );
    await route(cyclic.ctx);
    expect(cyclic.captured.status).toBe(400);

    // Degraded pool triggers deterministic fallback & opens circuit breaker after 2 failures
    for (let i = 1; i <= 2; i += 1) {
      const degraded = makeCtx(
        "POST",
        F01_API_BASE,
        { "x-api-key": key.rawKey },
        {
          schemaVersion: "internal.core.v1",
          idempotencyKey: `idem-deg-${i}`,
          nodes: [{ id: "a", command: "click" }],
          edges: [],
          simulatePoolDegraded: true,
        },
      );
      await route(degraded.ctx);
      expect(degraded.captured.status).toBe(201);
      expect((degraded.captured.body as { degradedFallbackUsed: boolean }).degradedFallbackUsed).toBe(true);
    }
    expect(breaker.getState()).toBe("open");

    // Exhaust token bucket -> 429
    const ok3 = makeCtx(
      "POST",
      F01_API_BASE,
      { "x-api-key": key.rawKey },
      {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-deg-3",
        nodes: [{ id: "a", command: "click" }],
        edges: [],
      },
    );
    await route(ok3.ctx);
    expect(ok3.captured.status).toBe(201);

    const rateLimited = makeCtx(
      "POST",
      F01_API_BASE,
      { "x-api-key": key.rawKey },
      {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-deg-4",
        nodes: [{ id: "a", command: "click" }],
        edges: [],
      },
    );
    await route(rateLimited.ctx);
    expect(rateLimited.captured.status).toBe(429);

    // Unmatched route returns PASS
    const unmatched = makeCtx("GET", "/api/v2/other-route", { "x-api-key": key.rawKey });
    expect(await route(unmatched.ctx)).toBe(PASS);
    db.close();
  });
});
