import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  openBatch2Db,
  OtelSpanRingBuffer,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch2-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createUnifiedAiRouterRoute } from "../../server/routes/r38-unified-ai-router-dlp-guardrails.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F10_ALIAS_BASE,
  F10_API_BASE,
  F10_EVENT_TYPE,
  F10_FEATURE_ID,
  type AuditChainVerificationResult,
  type OpenAiChatCompletionResponse,
} from "./r38_unified_ai_router_dlp_guardrails_schema.ts";

interface MockResponseResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  passed: boolean;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<MockResponseResult> {
  const headersMap: Record<string, string> = {};
  let statusCode = 200;
  let capturedBody: unknown = undefined;

  const req = {
    headers: options.headers ?? {},
    method: options.method,
    url: options.path,
  } as unknown as IncomingMessage;

  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headersMap[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return this;
    },
    getHeader(name: string) {
      return headersMap[name.toLowerCase()];
    },
    writeHead(status: number) {
      statusCode = status;
      return this;
    },
    end() {
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
      return this;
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
    json(targetRes: ServerResponse, status: number, body: unknown) {
      statusCode = status;
      capturedBody = body;
      (targetRes as unknown as { headersSent: boolean }).headersSent = true;
      (targetRes as unknown as { writableEnded: boolean }).writableEnded = true;
    },
    async readBody() {
      return options.body ?? {};
    },
  };

  const out = await handler(ctx);
  return {
    status: statusCode,
    headers: headersMap,
    body: capturedBody,
    passed: out === PASS,
  };
}

describe("R15-F10: R38 Unified AI Router & DLP Guardrails", () => {
  let db: DatabaseSync;
  let tenantAKey: string;
  let tenantAR15Key: string;
  let tenantBKey: string;
  let handler: RouteHandler;

  beforeEach(() => {
    db = openBatch2Db(":memory:");
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-alpha",
      roles: ["operator"],
      permissions: ["ai_router:read", "ai_router:write"],
    }).rawKey;
    tenantAR15Key = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-alpha-r15",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "actor-beta",
      roles: ["operator"],
      permissions: ["ai_router:read", "ai_router:write"],
    }).rawKey;
    handler = createUnifiedAiRouterRoute({ db });
  });

  it("performs full live SQLite CRUD lifecycle with SHA-256 audit chain and CloudEvent", async () => {
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-crud-001",
        prompt: "Summarize quarterly revenue trends cleanly.",
        priority: "balanced",
      },
    });

    expect(createRes.passed).toBe(false);
    expect(createRes.status).toBe(201);
    const created = createRes.body as {
      replayed: boolean;
      trace: { id: string; version: number; status: string; prevChecksum: string; auditChecksum: string };
      event: { type: string; specversion: string };
    };
    expect(created.replayed).toBe(false);
    expect(created.trace.version).toBe(1);
    expect(created.trace.status).toBe("routed");
    expect(created.trace.prevChecksum).toBe(GENESIS_CHECKSUM);
    expect(created.trace.auditChecksum).toMatch(/^[0-9a-f]{64}$/);
    expect(created.event.type).toBe(F10_EVENT_TYPE);
    expect(created.event.specversion).toBe("1.0");

    const listRes = await invokeRoute(handler, {
      method: "GET",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listRes.status).toBe(200);
    const listed = listRes.body as { items: Array<{ id: string }>; count: number };
    expect(listed.count).toBe(1);
    expect(listed.items[0].id).toBe(created.trace.id);

    const getRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F10_API_BASE}/${created.trace.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(getRes.status).toBe(200);

    const patchRes = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F10_API_BASE}/${created.trace.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        status: "completed",
        notes: "Completed cleanly",
      },
    });
    expect(patchRes.status).toBe(200);
    const patched = patchRes.body as {
      trace: { version: number; status: string; prevChecksum: string; auditChecksum: string };
    };
    expect(patched.trace.version).toBe(2);
    expect(patched.trace.status).toBe("completed");
    expect(patched.trace.prevChecksum).toBe(created.trace.auditChecksum);
    expect(patched.trace.auditChecksum).not.toBe(created.trace.auditChecksum);

    const deleteRes = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F10_API_BASE}/${created.trace.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleteRes.status).toBe(200);

    const afterDeleteRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F10_API_BASE}/${created.trace.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(afterDeleteRes.status).toBe(404);
  });

  it("redacts emails, API keys, credit cards, and SSNs so ZERO raw secrets persist in SQLite", async () => {
    const rawEmail = "ceo.secret@acme-corp.io";
    const rawOpenAiKey = "sk-liveSecretToken1234567890";
    const rawAgkKey = "agk_99887766554433221100aabb";
    const rawAwsKey = "AKIAIOSFODNN7EXAMPLE";
    const rawSsn = "123-45-6789";
    const rawCard = "4111-2222-3333-4444";

    const res = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-dlp-001",
        prompt: `Contact ${rawEmail} with ${rawOpenAiKey}, ${rawAgkKey}, ${rawAwsKey}, SSN ${rawSsn}, card ${rawCard}.`,
        priority: "balanced",
        dlpRedact: true,
      },
    });

    expect(res.status).toBe(201);
    const body = res.body as {
      trace: {
        id: string;
        dlpRedactions: number;
        payload: { redactedPrompt: string };
      };
    };
    expect(body.trace.dlpRedactions).toBe(6);
    expect(body.trace.payload.redactedPrompt).toContain("[REDACTED_EMAIL]");
    expect(body.trace.payload.redactedPrompt).toContain("[REDACTED_API_KEY]");
    expect(body.trace.payload.redactedPrompt).toContain("[REDACTED_SSN]");
    expect(body.trace.payload.redactedPrompt).toContain("[REDACTED_CREDIT_CARD]");

    const row = db
      .prepare(
        `SELECT payload_json, result_json FROM advance_grok_ai_routing_traces_f10 WHERE id = ?`,
      )
      .get(body.trace.id) as { payload_json: string; result_json: string } | undefined;

    expect(row).toBeDefined();
    const combinedRawSql = `${row?.payload_json ?? ""} ${row?.result_json ?? ""}`;
    expect(combinedRawSql).not.toContain(rawEmail);
    expect(combinedRawSql).not.toContain(rawOpenAiKey);
    expect(combinedRawSql).not.toContain(rawAgkKey);
    expect(combinedRawSql).not.toContain(rawAwsKey);
    expect(combinedRawSql).not.toContain(rawSsn);
    expect(combinedRawSql).not.toContain(rawCard);
  });

  it("blocks routing with blocked_dlp when dlpRedact is false and sensitive data is present", async () => {
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-dlp-block-001",
        prompt: "Forward to leaked@example.com with key sk-topsecret12345678",
        dlpRedact: false,
      },
    });

    expect(res.status).toBe(201);
    const body = res.body as { trace: { id: string; status: string; dlpRedactions: number } };
    expect(body.trace.status).toBe("blocked_dlp");
    expect(body.trace.dlpRedactions).toBe(2);

    const row = db
      .prepare(`SELECT payload_json FROM advance_grok_ai_routing_traces_f10 WHERE id = ?`)
      .get(body.trace.id) as { payload_json: string } | undefined;
    expect(row?.payload_json ?? "").not.toContain("leaked@example.com");
    expect(row?.payload_json ?? "").not.toContain("sk-topsecret12345678");
  });

  it("selects Pareto-optimal model tiers across cost, latency, balanced, and quality priorities", async () => {
    const cases: Array<{ priority: "cost" | "latency" | "balanced" | "quality"; expected: string }> = [
      { priority: "cost", expected: "fast-mini" },
      { priority: "latency", expected: "fast-mini" },
      { priority: "balanced", expected: "balanced-pro" },
      { priority: "quality", expected: "deep-reasoning" },
    ];

    for (const testCase of cases) {
      const res = await invokeRoute(handler, {
        method: "POST",
        path: F10_API_BASE,
        headers: { "x-api-key": tenantAKey },
        body: {
          schemaVersion: "internal.core.v1",
          idempotencyKey: `idem-pareto-${testCase.priority}`,
          prompt: `Evaluate Pareto routing for ${testCase.priority}.`,
          priority: testCase.priority,
          maxLatencyMs: 5000,
        },
      });
      expect(res.status).toBe(201);
      const body = res.body as { trace: { selectedModel: string } };
      expect(body.trace.selectedModel).toBe(testCase.expected);
    }
  });

  it("replays identical idempotency key with 200 and rejects mismatched payload with 409", async () => {
    const first = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-replay-001",
        prompt: "Deterministic prompt",
        priority: "cost",
      },
    });
    expect(first.status).toBe(201);
    const firstId = (first.body as { trace: { id: string } }).trace.id;

    const replay = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-replay-001",
        prompt: "Deterministic prompt",
        priority: "cost",
      },
    });
    expect(replay.status).toBe(200);
    const replayBody = replay.body as { replayed: boolean; trace: { id: string } };
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.trace.id).toBe(firstId);

    const conflict = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-replay-001",
        prompt: "Mutated prompt with same idempotency key",
        priority: "quality",
      },
    });
    expect(conflict.status).toBe(409);
    expect((conflict.body as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces optimistic locking with 409 on stale expectedVersion", async () => {
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-lock-001",
        prompt: "Check optimistic lock",
      },
    });
    const traceId = (createRes.body as { trace: { id: string } }).trace.id;

    const firstPatch = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F10_API_BASE}/${traceId}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "completed" },
    });
    expect(firstPatch.status).toBe(200);

    const stalePatch = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F10_API_BASE}/${traceId}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "routed" },
    });
    expect(stalePatch.status).toBe(409);
    expect((stalePatch.body as { code: string }).code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("prevents cross-tenant IDOR reads, updates, and deletes with 404", async () => {
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-idor-001",
        prompt: "Tenant Alpha private prompt",
      },
    });
    const traceId = (createRes.body as { trace: { id: string } }).trace.id;

    const crossGet = await invokeRoute(handler, {
      method: "GET",
      path: `${F10_API_BASE}/${traceId}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(crossGet.status).toBe(404);

    const crossPatch = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F10_API_BASE}/${traceId}`,
      headers: { "x-api-key": tenantBKey },
      body: { expectedVersion: 1, status: "completed" },
    });
    expect(crossPatch.status).toBe(404);

    const crossDelete = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F10_API_BASE}/${traceId}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(crossDelete.status).toBe(404);

    const betaList = await invokeRoute(handler, {
      method: "GET",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantBKey },
    });
    expect(betaList.status).toBe(200);
    expect((betaList.body as { count: number }).count).toBe(0);
  });

  it("rejects spoofed identity headers with 403 and unauthenticated calls with 401", async () => {
    const spoofed = await invokeRoute(handler, {
      method: "GET",
      path: F10_API_BASE,
      headers: {
        "x-api-key": tenantAKey,
        "x-tenant-id": "tenant-beta",
      },
    });
    expect(spoofed.status).toBe(403);
    expect((spoofed.body as { code: string }).code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");

    const unauth = await invokeRoute(handler, {
      method: "GET",
      path: F10_API_BASE,
    });
    expect(unauth.status).toBe(401);
    expect((unauth.body as { code: string }).code).toBe("UNAUTHENTICATED");
  });

  it("enforces per-tenant token-bucket rate limiting with 429 and Retry-After", async () => {
    const tightRoute = createUnifiedAiRouterRoute({
      db,
      limiter: new TenantTokenBucketLimiter(1, 0.1),
    });

    const first = await invokeRoute(tightRoute, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-rate-001",
        prompt: "First allowed call",
      },
    });
    expect(first.status).toBe(201);

    const second = await invokeRoute(tightRoute, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-rate-002",
        prompt: "Second rate-limited call",
      },
    });
    expect(second.status).toBe(429);
    expect((second.body as { code: string }).code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(second.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("routes to local-fallback when pool is degraded and keeps fallback active while circuit is open", async () => {
    const breaker = new SlidingWindowCircuitBreaker(2, 30_000, 60_000);
    const breakerRoute = createUnifiedAiRouterRoute({ db, breaker });

    const degraded1 = await invokeRoute(breakerRoute, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-cb-001",
        prompt: "Degraded call 1",
        priority: "quality",
        simulatePoolDegraded: true,
      },
    });
    expect(degraded1.status).toBe(201);
    expect((degraded1.body as { trace: { selectedModel: string; status: string } }).trace).toMatchObject({
      selectedModel: "local-fallback",
      status: "degraded_fallback",
    });

    const degraded2 = await invokeRoute(breakerRoute, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-cb-002",
        prompt: "Degraded call 2 trips breaker",
        priority: "quality",
        simulatePoolDegraded: true,
      },
    });
    expect(degraded2.status).toBe(201);
    expect(breaker.getState()).toBe("open");

    const openFallback = await invokeRoute(breakerRoute, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-cb-003",
        prompt: "Normal call while circuit is open",
        priority: "quality",
      },
    });
    expect(openFallback.status).toBe(201);
    expect(
      (openFallback.body as { trace: { selectedModel: string; degradedFallbackUsed: boolean } }).trace,
    ).toMatchObject({
      selectedModel: "local-fallback",
      degradedFallbackUsed: true,
    });
  });

  it("retains immutable usage ledger entries after trace DELETE", async () => {
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-usage-001",
        prompt: "Track immutable usage units for billing audit.",
      },
    });
    const traceId = (createRes.body as { trace: { id: string } }).trace.id;
    const usageBeforeDelete = getTenantUsageTotal(db, "tenant-alpha", F10_FEATURE_ID);
    expect(usageBeforeDelete).toBeGreaterThan(0);

    const deleteRes = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F10_API_BASE}/${traceId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(deleteRes.status).toBe(200);

    const usageAfterDelete = getTenantUsageTotal(db, "tenant-alpha", F10_FEATURE_ID);
    expect(usageAfterDelete).toBeGreaterThan(usageBeforeDelete);
  });

  it("supports alias base /api/v2/r15-f10 and returns PASS for unmatched paths or methods", async () => {
    const healthRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F10_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(healthRes.passed).toBe(false);
    expect(healthRes.status).toBe(200);
    expect((healthRes.body as { featureId: string; status: string }).featureId).toBe(F10_FEATURE_ID);

    const createViaAlias = await invokeRoute(handler, {
      method: "POST",
      path: F10_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-alias-001",
        prompt: "Route via alias endpoint",
      },
    });
    expect(createViaAlias.status).toBe(201);
    const traceId = (createViaAlias.body as { trace: { id: string } }).trace.id;

    const getViaAlias = await invokeRoute(handler, {
      method: "GET",
      path: `${F10_ALIAS_BASE}/${traceId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(getViaAlias.status).toBe(200);

    const unmatchedPath = await invokeRoute(handler, {
      method: "GET",
      path: "/api/v2/unrelated-route",
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedPath.passed).toBe(true);

    const unmatchedMethod = await invokeRoute(handler, {
      method: "PUT",
      path: F10_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(unmatchedMethod.passed).toBe(true);
  });

  it("serves OWN-04 POST /v1/chat/completions with multi-turn DLP redaction (JWT, PEM, API key, email, SSN, Luhn card) and ZERO raw secrets in SQLite", async () => {
    const spanBuffer = new OtelSpanRingBuffer(1_000);
    const chatRoute = createUnifiedAiRouterRoute({ db, spanBuffer });

    const rawJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const rawPem =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7V5fakeKeyMaterialLine1234567890\n-----END RSA PRIVATE KEY-----";
    const rawApiKey = "sk-prodOpenAiSecret9876543210";
    const rawEmail = "ciso@enterprise.example";
    const rawSsn = "987-65-4321";
    const rawLuhnCard = "4532-0151-1283-0366";

    const res = await invokeRoute(chatRoute, {
      method: "POST",
      path: `${F10_API_BASE}/v1/chat/completions`,
      headers: { "x-api-key": tenantAR15Key },
      body: {
        model: "auto",
        priority: "balanced",
        idempotency_key: "idem-chat-dlp-001",
        messages: [
          {
            role: "system",
            content: `Use signing key:\n${rawPem}\nAnd bearer token ${rawJwt}`,
          },
          {
            role: "user",
            content: `Notify ${rawEmail} with ${rawApiKey}, SSN ${rawSsn}, and billing card ${rawLuhnCard}.`,
          },
        ],
      },
    });

    expect(res.passed).toBe(false);
    expect(res.status).toBe(200);
    const body = res.body as OpenAiChatCompletionResponse;
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe("balanced-pro");
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0].message.role).toBe("assistant");
    expect(body.choices[0].finish_reason).toBe("stop");
    expect(body.usage.total_tokens).toBe(body.usage.prompt_tokens + body.usage.completion_tokens);
    expect(body.x_r38.dlpRedactions).toBe(6);
    expect(body.x_r38.degradedFallbackUsed).toBe(false);
    expect(body.x_r38.auditChecksum).toMatch(/^[0-9a-f]{64}$/);
    expect(res.headers["x-r38-selected-model"]).toBe("balanced-pro");
    expect(res.headers["x-r38-dlp-redactions"]).toBe("6");
    expect(spanBuffer.size()).toBe(1);

    const row = db
      .prepare(
        `SELECT payload_json, result_json FROM advance_grok_ai_routing_traces_f10 WHERE id = ?`,
      )
      .get(body.x_r38.traceId) as { payload_json: string; result_json: string } | undefined;

    expect(row).toBeDefined();
    const combinedSql = `${row?.payload_json ?? ""} ${row?.result_json ?? ""}`;
    expect(combinedSql).toContain("[REDACTED_PRIVATE_KEY]");
    expect(combinedSql).toContain("[REDACTED_JWT]");
    expect(combinedSql).toContain("[REDACTED_API_KEY]");
    expect(combinedSql).toContain("[REDACTED_EMAIL]");
    expect(combinedSql).toContain("[REDACTED_SSN]");
    expect(combinedSql).toContain("[REDACTED_CREDIT_CARD]");
    expect(combinedSql).not.toContain(rawJwt);
    expect(combinedSql).not.toContain(rawPem);
    expect(combinedSql).not.toContain(rawApiKey);
    expect(combinedSql).not.toContain(rawEmail);
    expect(combinedSql).not.toContain(rawSsn);
    expect(combinedSql).not.toContain(rawLuhnCard);

    const aliasChatRes = await invokeRoute(chatRoute, {
      method: "POST",
      path: `${F10_ALIAS_BASE}/v1/chat/completions`,
      headers: { "x-api-key": tenantAR15Key },
      body: {
        model: "auto",
        messages: [{ role: "user", content: "Hello from alias endpoint" }],
      },
    });
    expect(aliasChatRes.status).toBe(200);
    expect(aliasChatRes.headers["x-r38-selected-model"]).toBe("balanced-pro");
    expect(aliasChatRes.headers["x-r38-dlp-redactions"]).toBe("0");
  });

  it("honors maxCostUsd Pareto budget filtering and byokProvider local_mcp routing", async () => {
    const budgetCapped = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAR15Key },
      body: {
        idempotencyKey: "idem-budget-cap-001",
        prompt: "High quality request capped at $0.005/1k tokens.",
        priority: "quality",
        maxLatencyMs: 5000,
        maxCostUsd: 0.005,
      },
    });
    expect(budgetCapped.status).toBe(201);
    expect((budgetCapped.body as { trace: { selectedModel: string } }).trace.selectedModel).toBe(
      "balanced-pro",
    );

    const ultraLowBudget = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAR15Key },
      body: {
        idempotencyKey: "idem-budget-cap-002",
        prompt: "High quality request capped at $0.001/1k tokens.",
        priority: "quality",
        maxLatencyMs: 5000,
        maxCostUsd: 0.001,
      },
    });
    expect(ultraLowBudget.status).toBe(201);
    expect((ultraLowBudget.body as { trace: { selectedModel: string } }).trace.selectedModel).toBe(
      "fast-mini",
    );

    const localMcpRes = await invokeRoute(handler, {
      method: "POST",
      path: F10_API_BASE,
      headers: { "x-api-key": tenantAR15Key },
      body: {
        idempotencyKey: "idem-byok-local-001",
        prompt: "Route explicitly to local_mcp BYOK provider.",
        priority: "quality",
        byokProvider: "local_mcp",
      },
    });
    expect(localMcpRes.status).toBe(201);
    expect((localMcpRes.body as { trace: { selectedModel: string } }).trace.selectedModel).toBe(
      "local-fallback",
    );
  });

  it("maintains router overhead under 10ms P99 across 50 routing calls", async () => {
    const benchRoute = createUnifiedAiRouterRoute({
      db,
      limiter: new TenantTokenBucketLimiter(100, 100),
    });

    const overheads: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const res = await invokeRoute(benchRoute, {
        method: "POST",
        path: `${F10_API_BASE}/v1/chat/completions`,
        headers: { "x-api-key": tenantAR15Key },
        body: {
          model: "auto",
          priority: "balanced",
          idempotency_key: `idem-bench-${i.toString().padStart(3, "0")}`,
          messages: [{ role: "user", content: `Benchmark message #${i} without secrets.` }],
        },
      });
      expect(res.status).toBe(200);
      const body = res.body as OpenAiChatCompletionResponse;
      overheads.push(body.x_r38.routerOverheadMs);
    }

    overheads.sort((a, b) => a - b);
    const p99Index = Math.min(overheads.length - 1, Math.ceil(overheads.length * 0.99) - 1);
    expect(overheads[p99Index]).toBeLessThan(10);
  });

  it("verifies SHA-256 audit chain via GET /audit/verify, exposes /healthz, and returns OWN04_PROVIDER_UNAVAILABLE fallback metadata", async () => {
    const healthzPrimary = await invokeRoute(handler, {
      method: "GET",
      path: `${F10_API_BASE}/healthz`,
      headers: { "x-api-key": tenantAR15Key },
    });
    expect(healthzPrimary.status).toBe(200);
    expect((healthzPrimary.body as { featureId: string; status: string }).featureId).toBe(
      F10_FEATURE_ID,
    );

    const healthzAlias = await invokeRoute(handler, {
      method: "GET",
      path: `${F10_ALIAS_BASE}/healthz`,
      headers: { "x-api-key": tenantAR15Key },
    });
    expect(healthzAlias.status).toBe(200);

    const degradedChat = await invokeRoute(handler, {
      method: "POST",
      path: `${F10_API_BASE}/v1/chat/completions`,
      headers: { "x-api-key": tenantAR15Key },
      body: {
        model: "auto",
        priority: "quality",
        idempotency_key: "idem-degraded-chat-001",
        simulate_pool_degraded: true,
        messages: [{ role: "user", content: "Trigger degraded fallback envelope." }],
      },
    });
    expect(degradedChat.status).toBe(200);
    const degradedBody = degradedChat.body as OpenAiChatCompletionResponse;
    expect(degradedBody.model).toBe("local-fallback");
    expect(degradedBody.x_r38.degradedFallbackUsed).toBe(true);
    expect(degradedBody.x_r38.providerError).toMatchObject({
      code: "OWN04_PROVIDER_UNAVAILABLE",
      retryable: true,
      degraded_fallback_used: true,
    });
    expect(degradedChat.headers["x-r38-selected-model"]).toBe("local-fallback");

    const secondChat = await invokeRoute(handler, {
      method: "POST",
      path: `${F10_ALIAS_BASE}/v1/chat/completions`,
      headers: { "x-api-key": tenantAR15Key },
      body: {
        model: "auto",
        idempotency_key: "idem-audit-chain-002",
        messages: [{ role: "user", content: "Second trace in chain." }],
      },
    });
    expect(secondChat.status).toBe(200);
    const secondTraceId = (secondChat.body as OpenAiChatCompletionResponse).x_r38.traceId;

    const verifyOk = await invokeRoute(handler, {
      method: "GET",
      path: `${F10_API_BASE}/audit/verify`,
      headers: { "x-api-key": tenantAR15Key },
    });
    expect(verifyOk.status).toBe(200);
    const verifyOkBody = verifyOk.body as AuditChainVerificationResult;
    expect(verifyOkBody.valid).toBe(true);
    expect(verifyOkBody.checkedCount).toBe(2);
    expect(verifyOkBody.brokenIds).toEqual([]);

    db.prepare(`UPDATE advance_grok_ai_routing_traces_f10 SET status = ? WHERE id = ?`).run(
      "completed",
      secondTraceId,
    );

    const verifyTampered = await invokeRoute(handler, {
      method: "GET",
      path: `${F10_ALIAS_BASE}/audit/verify`,
      headers: { "x-api-key": tenantAR15Key },
    });
    expect(verifyTampered.status).toBe(200);
    const verifyTamperedBody = verifyTampered.body as AuditChainVerificationResult;
    expect(verifyTamperedBody.valid).toBe(false);
    expect(verifyTamperedBody.brokenIds).toContain(secondTraceId);
  });
});
