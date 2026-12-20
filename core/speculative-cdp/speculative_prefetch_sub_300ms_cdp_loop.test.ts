import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  openBatch12Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch12-runtime.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { createSpeculativeCdpLoopRoute } from "../../server/routes/speculative-prefetch-sub-300ms-cdp-loop.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import type { SpeculativeCdpExecutorAdapter } from "./speculative_prefetch_sub_300ms_cdp_loop_adapter.ts";
import {
  F57_ALIAS_BASE,
  F57_API_BASE,
  F57_TABLE_NAME,
} from "./speculative_prefetch_sub_300ms_cdp_loop_schema.ts";

const SIGNING_SECRET = "kestrel-batch12-f57-signing-secret-41e8";

interface MockResponse {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

async function invokeRoute(
  handler: ReturnType<typeof createSpeculativeCdpLoopRoute>,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<MockResponse> {
  const captured: MockResponse = { status: 0, body: null, headers: {} };
  const serializedBody = options.body !== undefined ? JSON.stringify(options.body) : "";
  const url = new URL(`http://127.0.0.1:8787${options.path}`);

  const req = {
    method: options.method,
    url: `${url.pathname}${url.search}`,
    headers: options.headers ?? {},
  } as unknown as IncomingMessage;

  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      captured.headers[name.toLowerCase()] = String(value);
    },
    writeHead(statusCode: number) {
      captured.status = statusCode;
      (this as unknown as { headersSent: boolean }).headersSent = true;
      return this;
    },
    write() {
      return true;
    },
    end() {
      (this as unknown as { writableEnded: boolean }).writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: options.method,
    auth: null as unknown as RouteContext["auth"],
    json(_res, statusCode, payload) {
      captured.status = statusCode;
      captured.body = payload;
      (res as unknown as { headersSent: boolean }).headersSent = true;
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
    },
    async readBody() {
      return serializedBody;
    },
  };

  await handler(ctx);
  return captured;
}

function setupHarness(overrides?: {
  adapter?: SpeculativeCdpExecutorAdapter;
  rateLimiter?: TenantTokenBucketLimiter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
}) {
  const db = openBatch12Db(":memory:");
  const keyA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-a",
    roles: ["operator"],
    permissions: ["r15:read", "r15:write"],
  });
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-b",
    roles: ["operator"],
    permissions: ["r15:read", "r15:write"],
  });

  const handler = createSpeculativeCdpLoopRoute({
    db,
    serviceOptions: {
      adapter: overrides?.adapter,
      rateLimiter: overrides?.rateLimiter,
      circuitBreaker: overrides?.circuitBreaker,
      env: { ADVANCE_GROK_SIGNING_SECRET: SIGNING_SECRET },
    },
  });

  return { db, keyA, keyB, handler };
}

describe("R15-F57 Speculative Prefetch & Sub-300ms CDP Loop", () => {
  it("executes a pipelined CDP batch meeting the <300ms median SLA", async () => {
    const { handler, keyA } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-fast-1",
        idempotencyKey: "idem-fast-1",
        expectedDomHash: "dom_v1_abc",
        observedDomHash: "dom_v1_abc",
        prefetchUrls: ["https://example.com/checkout", "https://example.com/confirm"],
        steps: [
          { stepId: "s1", kind: "hover", target: "#menu", estimatedLatencyMs: 22 },
          { stepId: "s2", kind: "click", target: "#item", estimatedLatencyMs: 44 },
          { stepId: "s3", kind: "type", target: "#qty", value: "2", estimatedLatencyMs: 60 },
          { stepId: "s4", kind: "snapshot", target: "body", estimatedLatencyMs: 38 },
        ],
      },
    });

    expect(res.status).toBe(201);
    const data = res.body as {
      replayed: boolean;
      record: {
        id: string;
        status: string;
        medianStepMs: number;
        medianSlaMet: boolean;
        domMismatchRolledBack: boolean;
        degradedFallbackUsed: boolean;
        result: { executedCount: number; prefetchedCount: number };
      };
      event: { type: string };
    };
    expect(data.replayed).toBe(false);
    expect(data.record.status).toBe("completed");
    expect(data.record.medianStepMs).toBeLessThan(300);
    expect(data.record.medianSlaMet).toBe(true);
    expect(data.record.domMismatchRolledBack).toBe(false);
    expect(data.record.degradedFallbackUsed).toBe(false);
    expect(data.record.result.executedCount).toBe(4);
    expect(data.record.result.prefetchedCount).toBe(2);
    expect(data.event.type).toBe("com.advancegrok.r15.f57.speculative_cdp_loop");
  });

  it("aborts speculative tail and executes atomic rollback on early DOM shift", async () => {
    const { handler, keyA } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-shift-early",
        idempotencyKey: "idem-shift-early",
        expectedDomHash: "dom_expected_100",
        observedDomHash: "dom_mutated_999",
        steps: [
          { stepId: "s1", kind: "click", target: "#submit", estimatedLatencyMs: 40 },
          { stepId: "s2", kind: "click", target: "#confirm", estimatedLatencyMs: 45 },
          { stepId: "s3", kind: "snapshot", target: "body", estimatedLatencyMs: 30 },
        ],
      },
    });

    expect(res.status).toBe(201);
    const data = res.body as {
      record: {
        status: string;
        domMismatchRolledBack: boolean;
        degradedFallbackUsed: boolean;
        result: {
          executedCount: number;
          rolledBackCount: number;
          abortedCount: number;
          mismatchStepId: string;
        };
      };
    };
    expect(data.record.status).toBe("rolled_back");
    expect(data.record.domMismatchRolledBack).toBe(true);
    expect(data.record.degradedFallbackUsed).toBe(true);
    expect(data.record.result.executedCount).toBe(0);
    expect(data.record.result.rolledBackCount).toBe(1);
    expect(data.record.result.abortedCount).toBe(2);
    expect(data.record.result.mismatchStepId).toBe("s1");
  });

  it("rolls back previously executed steps when DOM shifts mid-batch", async () => {
    const { handler, keyA } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-shift-mid",
        idempotencyKey: "idem-shift-mid",
        expectedDomHash: "dom_ok",
        observedDomHash: "dom_ok",
        steps: [
          { stepId: "s1", kind: "hover", target: "#row-1", estimatedLatencyMs: 20 },
          {
            stepId: "s2",
            kind: "click",
            target: "#delete",
            expectedDomHash: "dom_ok",
            observedDomHash: "dom_stale",
            estimatedLatencyMs: 35,
          },
          { stepId: "s3", kind: "click", target: "#yes", estimatedLatencyMs: 30 },
        ],
      },
    });

    expect(res.status).toBe(201);
    const data = res.body as {
      record: {
        status: string;
        domMismatchRolledBack: boolean;
        result: {
          executedCount: number;
          rolledBackCount: number;
          abortedCount: number;
          mismatchStepId: string;
        };
      };
    };
    expect(data.record.status).toBe("rolled_back");
    expect(data.record.domMismatchRolledBack).toBe(true);
    expect(data.record.result.executedCount).toBe(0);
    expect(data.record.result.rolledBackCount).toBe(2);
    expect(data.record.result.abortedCount).toBe(1);
    expect(data.record.result.mismatchStepId).toBe("s2");
  });

  it("verifies HMAC-SHA256 receipt with 200 on valid signature and 401 on tampered signature", async () => {
    const { handler, keyA } = setupHarness();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-rcpt",
        idempotencyKey: "idem-rcpt",
        expectedDomHash: "dom_sig",
        steps: [{ stepId: "s1", kind: "click", target: "#go", estimatedLatencyMs: 25 }],
      },
    });

    const record = (
      created.body as {
        record: {
          id: string;
          sessionId: string;
          payloadHash: string;
          medianStepMs: number;
          domMismatchRolledBack: boolean;
          loopReceiptHmac: string;
        };
      }
    ).record;

    const okRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F57_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        loopId: record.id,
        sessionId: record.sessionId,
        payloadHash: record.payloadHash,
        medianStepMs: record.medianStepMs,
        domMismatchRolledBack: record.domMismatchRolledBack,
        receiptHmac: record.loopReceiptHmac,
      },
    });
    expect(okRes.status).toBe(200);
    expect((okRes.body as { valid: boolean }).valid).toBe(true);

    const badRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F57_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        loopId: record.id,
        sessionId: record.sessionId,
        payloadHash: record.payloadHash,
        medianStepMs: record.medianStepMs,
        domMismatchRolledBack: record.domMismatchRolledBack,
        receiptHmac: "deadbeef".repeat(8),
      },
    });
    expect(badRes.status).toBe(401);
    expect((badRes.body as { code: string }).code).toContain("INVALID_RECEIPT_HMAC");
  });

  it("replays identical idempotency key with 200 and rejects payload mismatch with 409", async () => {
    const { handler, keyA } = setupHarness();
    const payload = {
      sessionId: "sess-idem",
      idempotencyKey: "idem-dup-1",
      expectedDomHash: "dom_idem",
      steps: [{ stepId: "s1", kind: "scroll", target: "window", estimatedLatencyMs: 15 }],
    };

    const first = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect((replay.body as { replayed: boolean }).replayed).toBe(true);

    const conflict = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-idem-changed",
        idempotencyKey: "idem-dup-1",
        expectedDomHash: "dom_idem",
        steps: [{ stepId: "s1", kind: "scroll", target: "window", estimatedLatencyMs: 15 }],
      },
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body as { code: string }).code).toContain("IDEMPOTENCY_CONFLICT");
  });

  it("enforces cross-tenant isolation returning 404 to another tenant", async () => {
    const { handler, keyA, keyB } = setupHarness();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-tenant-a",
        idempotencyKey: "idem-tenant-a",
        expectedDomHash: "dom_a",
        steps: [{ stepId: "s1", kind: "hover", target: "#a" }],
      },
    });
    const loopId = (created.body as { record: { id: string } }).record.id;

    const getB = await invokeRoute(handler, {
      method: "GET",
      path: `${F57_API_BASE}/${loopId}`,
      headers: { authorization: `Bearer ${keyB.rawKey}` },
    });
    expect(getB.status).toBe(404);

    const patchB = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F57_API_BASE}/${loopId}`,
      headers: { authorization: `Bearer ${keyB.rawKey}` },
      body: { version: 1, notes: "unauthorized" },
    });
    expect(patchB.status).toBe(404);
  });

  it("rejects spoofed x-tenant-id header with 403", async () => {
    const { handler, keyA } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "GET",
      path: F57_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "x-tenant-id": "tenant-evil",
      },
    });
    expect(res.status).toBe(403);
    expect((res.body as { code: string }).code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("enforces optimistic locking with 409 on stale version", async () => {
    const { handler, keyA } = setupHarness();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-lock",
        idempotencyKey: "idem-lock",
        expectedDomHash: "dom_l",
        steps: [{ stepId: "s1", kind: "click", target: "#ok" }],
      },
    });
    const loopId = (created.body as { record: { id: string } }).record.id;

    const patchOk = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F57_API_BASE}/${loopId}`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: { version: 1, notes: "first update" },
    });
    expect(patchOk.status).toBe(200);
    expect((patchOk.body as { version: number }).version).toBe(2);

    const patchStale = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F57_API_BASE}/${loopId}`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: { version: 1, notes: "stale update" },
    });
    expect(patchStale.status).toBe(409);
    expect((patchStale.body as { code: string }).code).toContain("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("verifies audit chain integrity and detects payload_hash tampering", async () => {
    const { db, handler, keyA } = setupHarness();
    for (const idx of [1, 2]) {
      const created = await invokeRoute(handler, {
        method: "POST",
        path: F57_API_BASE,
        headers: { authorization: `Bearer ${keyA.rawKey}` },
        body: {
          sessionId: `sess-audit-${idx}`,
          idempotencyKey: `idem-audit-${idx}`,
          expectedDomHash: "dom_audit",
          steps: [{ stepId: "s1", kind: "snapshot", target: "body" }],
        },
      });
      expect(created.status).toBe(201);
    }

    const validReport = await invokeRoute(handler, {
      method: "GET",
      path: `${F57_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
    });
    expect(validReport.status).toBe(200);
    expect((validReport.body as { valid: boolean }).valid).toBe(true);
    expect((validReport.body as { checkedCount: number }).checkedCount).toBe(2);

    db.prepare(
      `UPDATE ${F57_TABLE_NAME} SET payload_hash = ? WHERE idempotency_key = ?`,
    ).run("tampered_hash_000000", "idem-audit-1");

    const tamperedReport = await invokeRoute(handler, {
      method: "GET",
      path: `${F57_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
    });
    expect(tamperedReport.status).toBe(409);
    expect((tamperedReport.body as { valid: boolean }).valid).toBe(false);
    expect((tamperedReport.body as { reason: string }).reason).toBe("AUDIT_CHECKSUM_TAMPERED");
  });

  it("returns 429 when tenant token bucket rate limit is exhausted", async () => {
    const limiter = new TenantTokenBucketLimiter(1, 0);
    const { handler, keyA } = setupHarness({ rateLimiter: limiter });

    const first = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-rl-1",
        idempotencyKey: "idem-rl-1",
        expectedDomHash: "dom_rl",
        steps: [{ stepId: "s1", kind: "hover", target: "#rl" }],
      },
    });
    expect(first.status).toBe(201);

    const second = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-rl-2",
        idempotencyKey: "idem-rl-2",
        expectedDomHash: "dom_rl",
        steps: [{ stepId: "s1", kind: "hover", target: "#rl" }],
      },
    });
    expect(second.status).toBe(429);
    expect((second.body as { code: string }).code).toContain("RATE_LIMIT_EXCEEDED");
  });

  it("returns 503 when circuit breaker opens after executor failures", async () => {
    const failingAdapter: SpeculativeCdpExecutorAdapter = {
      async executeBatch() {
        throw new Error("CDP target crashed");
      },
    };
    const breaker = new SlidingWindowCircuitBreaker(2, 60_000);
    const { handler, keyA } = setupHarness({ adapter: failingAdapter, circuitBreaker: breaker });

    for (const idx of [1, 2]) {
      const failRes = await invokeRoute(handler, {
        method: "POST",
        path: F57_API_BASE,
        headers: { authorization: `Bearer ${keyA.rawKey}` },
        body: {
          sessionId: `sess-cb-${idx}`,
          idempotencyKey: `idem-cb-${idx}`,
          expectedDomHash: "dom_cb",
          steps: [{ stepId: "s1", kind: "click", target: "#cb" }],
        },
      });
      expect(failRes.status).toBe(503);
      expect((failRes.body as { code: string }).code).toContain("EXECUTOR_UNAVAILABLE");
    }

    const openRes = await invokeRoute(handler, {
      method: "POST",
      path: F57_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-cb-3",
        idempotencyKey: "idem-cb-3",
        expectedDomHash: "dom_cb",
        steps: [{ stepId: "s1", kind: "click", target: "#cb" }],
      },
    });
    expect(openRes.status).toBe(503);
    expect((openRes.body as { code: string }).code).toContain("CIRCUIT_BREAKER_OPEN");
  });

  it("supports alias base path /api/v2/r15-f57 and exposes telemetry spans", async () => {
    const { handler, keyA } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F57_ALIAS_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        sessionId: "sess-alias",
        idempotencyKey: "idem-alias",
        expectedDomHash: "dom_alias",
        steps: [{ stepId: "s1", kind: "prefetch_route", target: "/dashboard", estimatedLatencyMs: 28 }],
      },
    });
    expect(createRes.status).toBe(201);

    const listRes = await invokeRoute(handler, {
      method: "GET",
      path: F57_ALIAS_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
    });
    expect(listRes.status).toBe(200);
    expect((listRes.body as { items: unknown[] }).items.length).toBe(1);

    const telemetryRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F57_ALIAS_BASE}/telemetry`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
    });
    expect(telemetryRes.status).toBe(200);
    expect((telemetryRes.body as { featureId: string }).featureId).toBe("R15-F57");
  });
});
