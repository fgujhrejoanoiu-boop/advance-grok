import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  openBatch12Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch12-runtime.ts";
import { createSovereignLocalVlmRoute } from "../../server/routes/sovereign-local-vlm-browser-appliance.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F59_ALIAS_BASE,
  F59_API_BASE,
  F59_EVENT_TYPE,
  F59_FEATURE_ID,
  F59_TABLE_NAME,
} from "./sovereign_local_vlm_browser_appliance_schema.ts";
import {
  SovereignVlmService,
  type SovereignVlmRecord,
} from "./sovereign_local_vlm_browser_appliance_service.ts";

const TEST_SIGNING_SECRET = "kestrel-batch12-f59-signing-secret-63a1";

interface MockResponseState {
  status: number;
  body: Record<string, unknown>;
}

async function invokeRoute(
  handler: ReturnType<typeof createSovereignLocalVlmRoute>,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<MockResponseState> {
  const state: MockResponseState = { status: 0, body: {} };
  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : "";
  const req = {
    method: options.method,
    url: options.path,
    headers: options.headers ?? {},
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader: () => {},
    writeHead: (code: number) => {
      state.status = code;
      return res;
    },
    write: () => true,
    end: () => {
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
      return res;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res,
    url: new URL(`http://127.0.0.1:8787${options.path}`),
    path: options.path.split("?")[0] ?? options.path,
    method: options.method,
    auth: { authenticated: false, mode: "none", principal: null } as unknown as RouteContext["auth"],
    json: (_r, status, payload) => {
      state.status = status;
      state.body = payload as Record<string, unknown>;
      (res as unknown as { headersSent: boolean }).headersSent = true;
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
    },
    readBody: async () => rawBody,
  };

  await handler(ctx);
  return state;
}

function setupFixture(options?: {
  rateLimiter?: TenantTokenBucketLimiter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
}) {
  const db = openBatch12Db(":memory:");
  const service = new SovereignVlmService({
    db,
    env: { ADVANCE_GROK_SIGNING_SECRET: TEST_SIGNING_SECRET },
    rateLimiter: options?.rateLimiter,
    circuitBreaker: options?.circuitBreaker,
  });
  const handler = createSovereignLocalVlmRoute(service);

  const keyA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });

  return { db, service, handler, keyA, keyB };
}

function makeValidPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  const base: Record<string, unknown> = {
    applianceId: "fc-appliance-01",
    inferenceEndpoint: "http://127.0.0.1:11434/v1/chat/completions",
    backend: "ollama",
    availableVramGb: 80,
    taskPrompt: "Navigate to internal billing portal and capture invoice summary",
    targetUrl: "https://billing.corp.internal/invoices",
  };
  if (overrides !== undefined) {
    for (const [k, v] of Object.entries(overrides)) {
      base[k] = v;
    }
  }
  return base;
}

describe("R15-F59 Sovereign Local-VLM Browser Appliance", () => {
  it("runs air-gapped local VLM inference with SLA met and attestation digest", async () => {
    const { handler, keyA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-001",
      },
      body: makeValidPayload(),
    });

    expect(res.status).toBe(201);
    const data = res.body.data as SovereignVlmRecord;
    expect(data.tenantId).toBe("tenant-alpha");
    expect(data.airGappedVerified).toBe(true);
    expect(data.modelTier).toBe("qwen-vl-72b-fp8");
    expect(data.degradedFallbackUsed).toBe(false);
    expect(data.webArenaScore).toBeGreaterThanOrEqual(0.82);
    expect(data.webArenaSlaMet).toBe(true);
    expect(data.status).toBe("verified");
    expect(data.result.attestation.runtimeAttestationDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(data.event.type).toBe(F59_EVENT_TYPE);
    expect(data.spans.length).toBeGreaterThan(0);
    expect(data.spans[0]?.featureId).toBe(F59_FEATURE_ID);
  });

  it("blocks external cloud inference URL with 403 EGRESS_FORBIDDEN_AIRGAPPED", async () => {
    const { handler, keyA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-cloud",
      },
      body: makeValidPayload({
        inferenceEndpoint: "https://api.openai.com/v1/chat/completions",
      }),
    });

    expect(res.status).toBe(403);
    const err = res.body.error as { code: string };
    expect(err.code).toContain("EGRESS_FORBIDDEN_AIRGAPPED");
  });

  it("downgrades automatically to qwen-vl-7b-int4 when availableVramGb < 24", async () => {
    const { handler, keyA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-lowvram",
      },
      body: makeValidPayload({
        availableVramGb: 16,
        inferenceEndpoint: "unix:///run/ollama/ollama.sock",
      }),
    });

    expect(res.status).toBe(201);
    const data = res.body.data as SovereignVlmRecord;
    expect(data.modelTier).toBe("qwen-vl-7b-int4");
    expect(data.degradedFallbackUsed).toBe(true);
    expect(data.status).toBe("degraded");
    expect(data.webArenaSlaMet).toBe(true);
  });

  it("verifies HMAC-SHA256 receipt with 200 and rejects tampered HMAC with 401", async () => {
    const { handler, keyA } = setupFixture();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-receipt",
      },
      body: makeValidPayload(),
    });
    const record = created.body.data as SovereignVlmRecord;

    const validRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F59_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: { id: record.id, receiptHmac: record.vlmReceiptHmac },
    });
    expect(validRes.status).toBe(200);
    expect((validRes.body.data as { valid: boolean }).valid).toBe(true);

    const invalidRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F59_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: { id: record.id, receiptHmac: "0".repeat(64) },
    });
    expect(invalidRes.status).toBe(401);
    expect((invalidRes.body.data as { valid: boolean }).valid).toBe(false);
  });

  it("replays identical idempotent request with 200 and rejects conflicting payload with 409", async () => {
    const { handler, keyA } = setupFixture();
    const first = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-replay",
      },
      body: makeValidPayload(),
    });
    expect(first.status).toBe(201);
    const firstRecord = first.body.data as SovereignVlmRecord;

    const replay = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-replay",
      },
      body: makeValidPayload(),
    });
    expect(replay.status).toBe(200);
    const replayRecord = replay.body.data as SovereignVlmRecord;
    expect(replayRecord.id).toBe(firstRecord.id);
    expect(replayRecord.idempotentReplay).toBe(true);

    const conflict = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-replay",
      },
      body: makeValidPayload({ applianceId: "fc-appliance-different" }),
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body.error as { code: string }).code).toContain("IDEMPOTENCY_CONFLICT");
  });

  it("enforces cross-tenant isolation returning 404 for another tenant's record", async () => {
    const { handler, keyA, keyB } = setupFixture();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-tenant",
      },
      body: makeValidPayload(),
    });
    const record = created.body.data as SovereignVlmRecord;

    const crossRead = await invokeRoute(handler, {
      method: "GET",
      path: `${F59_API_BASE}/${record.id}`,
      headers: { authorization: `Bearer ${keyB.rawKey}` },
    });
    expect(crossRead.status).toBe(404);
  });

  it("rejects spoofed x-tenant-id identity header with 403", async () => {
    const { handler, keyA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "GET",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    expect(res.status).toBe(403);
  });

  it("supports optimistic locking updates and rejects stale version with 409", async () => {
    const { handler, keyA } = setupFixture();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-lock",
      },
      body: makeValidPayload(),
    });
    const record = created.body.data as SovereignVlmRecord;
    expect(record.version).toBe(1);

    const updated = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F59_API_BASE}/${record.id}`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: { expectedVersion: 1, status: "completed", webArenaScore: 0.91 },
    });
    expect(updated.status).toBe(200);
    const updatedRecord = updated.body.data as SovereignVlmRecord;
    expect(updatedRecord.version).toBe(2);
    expect(updatedRecord.webArenaScore).toBe(0.91);

    const stale = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F59_API_BASE}/${record.id}`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: { expectedVersion: 1, status: "superseded" },
    });
    expect(stale.status).toBe(409);
    expect((stale.body.error as { code: string }).code).toContain("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("verifies audit chain and detects payload_hash tampering", async () => {
    const { db, handler, keyA } = setupFixture();
    const r1 = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-audit-1",
      },
      body: makeValidPayload(),
    });
    await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-audit-2",
      },
      body: makeValidPayload({ applianceId: "fc-appliance-02" }),
    });

    const okAudit = await invokeRoute(handler, {
      method: "GET",
      path: `${F59_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
    });
    expect(okAudit.status).toBe(200);
    expect((okAudit.body.data as { valid: boolean }).valid).toBe(true);

    const firstId = (r1.body.data as SovereignVlmRecord).id;
    db.prepare(`UPDATE ${F59_TABLE_NAME} SET payload_hash = ? WHERE id = ?`).run(
      "f".repeat(64),
      firstId,
    );

    const tamperedAudit = await invokeRoute(handler, {
      method: "GET",
      path: `${F59_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
    });
    expect(tamperedAudit.status).toBe(409);
    const tamperedData = tamperedAudit.body.data as { valid: boolean; brokenAtId: string | null };
    expect(tamperedData.valid).toBe(false);
    expect(tamperedData.brokenAtId).toBe(firstId);
  });

  it("returns 429 when tenant rate limit is exhausted", async () => {
    const limiter = new TenantTokenBucketLimiter(1, 0);
    const { handler, keyA } = setupFixture({ rateLimiter: limiter });

    const first = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-rl-1",
      },
      body: makeValidPayload(),
    });
    expect(first.status).toBe(201);

    const second = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-rl-2",
      },
      body: makeValidPayload({ applianceId: "fc-appliance-rl" }),
    });
    expect(second.status).toBe(429);
    expect((second.body.error as { code: string }).code).toContain("RATE_LIMIT_EXCEEDED");
  });

  it("returns 503 when circuit breaker is open", async () => {
    const breaker = new SlidingWindowCircuitBreaker(1, 60_000);
    breaker.recordFailure();
    const { handler, keyA } = setupFixture({ circuitBreaker: breaker });

    const res = await invokeRoute(handler, {
      method: "POST",
      path: F59_API_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-cb",
      },
      body: makeValidPayload(),
    });
    expect(res.status).toBe(503);
    expect((res.body.error as { code: string }).code).toContain("CIRCUIT_BREAKER_OPEN");
  });

  it("serves identical functionality on alias route /api/v2/r15-f59", async () => {
    const { handler, keyA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F59_ALIAS_BASE,
      headers: {
        authorization: `Bearer ${keyA.rawKey}`,
        "idempotency-key": "idem-f59-alias",
      },
      body: makeValidPayload({ inferenceEndpoint: "http://vllm.cluster.local:8000/v1/chat/completions" }),
    });
    expect(res.status).toBe(201);
    const data = res.body.data as SovereignVlmRecord;
    expect(data.airGappedVerified).toBe(true);

    const health = await invokeRoute(handler, {
      method: "GET",
      path: `${F59_ALIAS_BASE}/health`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
    });
    expect(health.status).toBe(200);
  });
});
