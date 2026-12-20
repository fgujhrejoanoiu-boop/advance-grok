import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  openBatch3Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch3-runtime.ts";
import { createAutomatedCiSuiteRoute } from "../../server/routes/automated-contract-load-regression-ci-suite.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F15_ALIAS_BASE,
  F15_API_BASE,
  F15_EVENT_TYPE,
  F15_FEATURE_ID,
  type CiSuiteRunRecord,
} from "./automated_contract_load_regression_ci_suite_schema.ts";
import {
  computeExactP95Ms,
  verifyCiEvidenceDigest,
} from "./automated_contract_load_regression_ci_suite_service.ts";

const TEST_SIGNING_SECRET = "kestrel-f15-ci-regression-signing-key-9f8e7d6c5b4a3210";

interface InvokeOptions {
  method: string;
  path: string;
  apiKey?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

interface InvokeResponse {
  passed: boolean;
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

async function invokeRoute(route: RouteHandler, options: InvokeOptions): Promise<InvokeResponse> {
  const reqHeaders: Record<string, string> = {};
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      reqHeaders[k.toLowerCase()] = v;
    }
  }
  if (options.apiKey) {
    reqHeaders["x-api-key"] = options.apiKey;
  }

  const resHeaders: Record<string, string> = {};
  let capturedStatus = 0;
  let capturedBody: unknown = undefined;

  const mockRes = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      resHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return mockRes;
    },
  } as unknown as ServerResponse;

  const mockReq = {
    headers: reqHeaders,
  } as unknown as IncomingMessage;

  const url = new URL(options.path, "http://127.0.0.1:4312");

  const ctx: RouteContext = {
    req: mockReq,
    res: mockRes,
    url,
    path: url.pathname,
    method: options.method,
    auth: { kind: "loopback", scopes: ["client"] },
    json(res: ServerResponse, status: number, body: unknown) {
      capturedStatus = status;
      capturedBody = body;
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
    },
    async readBody() {
      return options.body ?? {};
    },
  };

  const out = await route(ctx);
  return {
    passed: out === PASS,
    status: capturedStatus,
    body: (capturedBody ?? {}) as Record<string, unknown>,
    headers: resHeaders,
  };
}

function makeValidPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey: "ci-run-key-0001",
    suiteName: "core-contract-load-suite",
    targetRef: "refs/heads/prod/batch-3",
    contractChecks: [
      { name: "openapi-schema-v2", passed: true },
      { name: "auth-tenant-isolation", passed: true },
      { name: "sqlite-migration-idempotency", passed: true },
    ],
    latencySamplesMs: [
      12, 18, 22, 25, 30, 35, 40, 44, 51, 55, 60, 62, 68, 72, 75, 80, 90, 110, 140, 165,
    ],
    slaP95BudgetMs: 180,
    ...overrides,
  };
}

describe("R15-F15 Automated Contract, Load & Regression CI Suite", () => {
  let db: DatabaseSync;
  let tenantAKey: string;
  let tenantBKey: string;
  let route: RouteHandler;

  beforeEach(() => {
    db = openBatch3Db(":memory:");
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-bot-alpha",
      roles: ["operator"],
      permissions: ["ci:read", "ci:write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "ci-bot-beta",
      roles: ["operator"],
      permissions: ["ci:read", "ci:write"],
    }).rawKey;

    route = createAutomatedCiSuiteRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: TEST_SIGNING_SECRET },
      breaker: new SlidingWindowCircuitBreaker(2, 30_000, 15_000),
      limiter: new TenantTokenBucketLimiter(50, 20),
    });
  });

  afterEach(() => {
    db.close();
  });

  it("executes full live SQLite CRUD lifecycle and health check", async () => {
    const healthRes = await invokeRoute(route, {
      method: "GET",
      path: `${F15_API_BASE}/health`,
    });
    expect(healthRes.passed).toBe(false);
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.ok).toBe(true);
    expect(healthRes.body.featureId).toBe(F15_FEATURE_ID);
    expect(healthRes.body.table).toBe("advance_grok_ci_regression_runs_f15");

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload(),
    });
    expect(createRes.status).toBe(201);
    expect(createRes.body.replayed).toBe(false);
    const created = createRes.body.record as CiSuiteRunRecord;
    expect(created.id).toMatch(/^cirun_/);
    expect(created.status).toBe("passed");
    expect(created.version).toBe(1);
    expect(created.prevChecksum).toBe(GENESIS_CHECKSUM);

    const event = createRes.body.event as { type: string; subject: string };
    expect(event.type).toBe(F15_EVENT_TYPE);
    expect(event.subject).toBe("tenant/tenant-alpha");

    const listRes = await invokeRoute(route, {
      method: "GET",
      path: `${F15_API_BASE}?suiteName=core-contract-load-suite`,
      apiKey: tenantAKey,
    });
    expect(listRes.status).toBe(200);
    expect(listRes.body.total).toBe(1);

    const getRes = await invokeRoute(route, {
      method: "GET",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantAKey,
    });
    expect(getRes.status).toBe(200);
    expect((getRes.body.record as CiSuiteRunRecord).id).toBe(created.id);

    const patchRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantAKey,
      body: {
        expectedVersion: 1,
        status: "archived",
        notes: "Release promoted to production.",
      },
    });
    expect(patchRes.status).toBe(200);
    const updated = patchRes.body.record as CiSuiteRunRecord;
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("archived");
    expect(updated.result.notes).toBe("Release promoted to production.");
    expect(updated.prevChecksum).toBe(created.auditChecksum);

    const deleteRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantAKey,
    });
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.deleted).toBe(true);

    const afterDeleteRes = await invokeRoute(route, {
      method: "GET",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantAKey,
    });
    expect(afterDeleteRes.status).toBe(404);
  });

  it("computes exact P95 latency and evaluates SLA gate pass and fail states", async () => {
    const samples = [
      10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 250,
    ];
    expect(computeExactP95Ms(samples)).toBe(190);

    // Fails when P95 exceeds budget (190 > 180)
    const latencyFailRes = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({
        idempotencyKey: "ci-run-p95-fail",
        latencySamplesMs: samples,
        slaP95BudgetMs: 180,
      }),
    });
    expect(latencyFailRes.status).toBe(201);
    const latencyFailRecord = latencyFailRes.body.record as CiSuiteRunRecord;
    expect(latencyFailRecord.p95Ms).toBe(190);
    expect(latencyFailRecord.passRate).toBe(1);
    expect(latencyFailRecord.status).toBe("failed");
    expect(latencyFailRecord.result.latencyWithinBudget).toBe(false);
    expect(latencyFailRecord.result.contractsPassed).toBe(true);

    // Fails when any contract check fails even if P95 is within budget
    const contractFailRes = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({
        idempotencyKey: "ci-run-contract-fail",
        contractChecks: [
          { name: "check-a", passed: true },
          { name: "check-b", passed: false },
        ],
        latencySamplesMs: [20, 30, 40],
        slaP95BudgetMs: 180,
      }),
    });
    expect(contractFailRes.status).toBe(201);
    const contractFailRecord = contractFailRes.body.record as CiSuiteRunRecord;
    expect(contractFailRecord.passRate).toBe(0.5);
    expect(contractFailRecord.status).toBe("failed");
    expect(contractFailRecord.result.failedChecks).toEqual(["check-b"]);
    expect(contractFailRecord.result.contractsPassed).toBe(false);
    expect(contractFailRecord.result.latencyWithinBudget).toBe(true);
  });

  it("signs and verifies HMAC-SHA256 evidence digest", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "ci-run-hmac-verify" }),
    });
    expect(res.status).toBe(201);
    const record = res.body.record as CiSuiteRunRecord;
    expect(record.result.evidenceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyCiEvidenceDigest(TEST_SIGNING_SECRET, record)).toBe(true);
    expect(verifyCiEvidenceDigest("wrong-secret-value-that-does-not-match-0000", record)).toBe(
      false,
    );
  });

  it("replays identical idempotency key with 200 and rejects mismatched payload with 409", async () => {
    const payload = makeValidPayload({ idempotencyKey: "ci-run-idem-001" });

    const first = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(first.status).toBe(201);
    const firstRecord = first.body.record as CiSuiteRunRecord;

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect((replay.body.record as CiSuiteRunRecord).id).toBe(firstRecord.id);

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({
        idempotencyKey: "ci-run-idem-001",
        targetRef: "refs/heads/different-branch",
      }),
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces optimistic locking with 409 on stale expectedVersion", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "ci-run-opt-lock" }),
    });
    const created = createRes.body.record as CiSuiteRunRecord;

    const firstPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, status: "waived", notes: "Temporary waiver" },
    });
    expect(firstPatch.status).toBe(200);

    const stalePatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.body.code).toBe("VERSION_CONFLICT");
  });

  it("blocks cross-tenant IDOR access with 404 on GET, PATCH, and DELETE", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "ci-run-tenant-a-only" }),
    });
    const created = createRes.body.record as CiSuiteRunRecord;

    const getCrossTenant = await invokeRoute(route, {
      method: "GET",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantBKey,
    });
    expect(getCrossTenant.status).toBe(404);

    const patchCrossTenant = await invokeRoute(route, {
      method: "PATCH",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantBKey,
      body: { expectedVersion: 1, status: "waived" },
    });
    expect(patchCrossTenant.status).toBe(404);

    const deleteCrossTenant = await invokeRoute(route, {
      method: "DELETE",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantBKey,
    });
    expect(deleteCrossTenant.status).toBe(404);
  });

  it("rejects spoofed identity headers with 403 and unauthenticated requests with 401", async () => {
    const spoofed = await invokeRoute(route, {
      method: "GET",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      headers: { "x-tenant-id": "tenant-beta" },
    });
    expect(spoofed.status).toBe(403);
    expect(spoofed.body.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");

    const unauth = await invokeRoute(route, {
      method: "GET",
      path: F15_API_BASE,
    });
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe("UNAUTHENTICATED");
  });

  it("enforces per-tenant token-bucket rate limiting with 429 and Retry-After", async () => {
    const tightRoute = createAutomatedCiSuiteRoute({
      db,
      env: { ADVANCE_GROK_SIGNING_SECRET: TEST_SIGNING_SECRET },
      limiter: new TenantTokenBucketLimiter(1, 0.1),
    });

    const first = await invokeRoute(tightRoute, {
      method: "GET",
      path: F15_API_BASE,
      apiKey: tenantAKey,
    });
    expect(first.status).toBe(200);

    const second = await invokeRoute(tightRoute, {
      method: "GET",
      path: F15_API_BASE,
      apiKey: tenantAKey,
    });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(second.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("activates circuit breaker degraded fallback when worker pool degrades", async () => {
    const fail1 = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({
        idempotencyKey: "ci-run-degraded-1",
        simulatePoolDegraded: true,
      }),
    });
    expect(fail1.status).toBe(201);
    expect((fail1.body.record as CiSuiteRunRecord).status).toBe("degraded_fallback");
    expect((fail1.body.record as CiSuiteRunRecord).degradedFallbackUsed).toBe(true);

    const fail2 = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({
        idempotencyKey: "ci-run-degraded-2",
        simulatePoolDegraded: true,
      }),
    });
    expect(fail2.status).toBe(201);

    // Breaker is now open (threshold=2); a normal request automatically degrades
    const fallbackRes = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({
        idempotencyKey: "ci-run-circuit-open",
      }),
    });
    expect(fallbackRes.status).toBe(201);
    const fallbackRecord = fallbackRes.body.record as CiSuiteRunRecord;
    expect(fallbackRecord.status).toBe("degraded_fallback");
    expect(fallbackRecord.degradedFallbackUsed).toBe(true);

    const healthRes = await invokeRoute(route, {
      method: "GET",
      path: `${F15_API_BASE}/health`,
    });
    expect(healthRes.body.status).toBe("degraded");
    expect(healthRes.body.circuitState).toBe("open");
  });

  it("preserves immutable usage ledger entries after DELETE", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "ci-run-ledger-test" }),
    });
    const created = createRes.body.record as CiSuiteRunRecord;

    const usageBeforeDelete = getTenantUsageTotal(db, "tenant-alpha", F15_FEATURE_ID);
    expect(usageBeforeDelete).toBe(3); // 3 contractChecks units

    const delRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F15_API_BASE}/${created.id}`,
      apiKey: tenantAKey,
    });
    expect(delRes.status).toBe(200);

    const usageAfterDelete = getTenantUsageTotal(db, "tenant-alpha", F15_FEATURE_ID);
    expect(usageAfterDelete).toBe(4); // 3 create + 1 delete preserved immutably
  });

  it("supports /api/v2/r15-f15 alias route and returns PASS for unmatched paths", async () => {
    const aliasHealth = await invokeRoute(route, {
      method: "GET",
      path: `${F15_ALIAS_BASE}/health`,
    });
    expect(aliasHealth.status).toBe(200);
    expect(aliasHealth.body.featureId).toBe(F15_FEATURE_ID);

    const aliasCreate = await invokeRoute(route, {
      method: "POST",
      path: F15_ALIAS_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "ci-run-alias-001" }),
    });
    expect(aliasCreate.status).toBe(201);
    const created = aliasCreate.body.record as CiSuiteRunRecord;

    const aliasGet = await invokeRoute(route, {
      method: "GET",
      path: `${F15_ALIAS_BASE}/${created.id}`,
      apiKey: tenantAKey,
    });
    expect(aliasGet.status).toBe(200);
    expect((aliasGet.body.record as CiSuiteRunRecord).id).toBe(created.id);

    const unmatchedPath = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/r15-f150/health",
      apiKey: tenantAKey,
    });
    expect(unmatchedPath.passed).toBe(true);

    const unmatchedMethod = await invokeRoute(route, {
      method: "PUT",
      path: F15_ALIAS_BASE,
      apiKey: tenantAKey,
    });
    expect(unmatchedMethod.passed).toBe(true);
  });

  it("returns 400 validation error on invalid schema payload", async () => {
    const invalidRes = await invokeRoute(route, {
      method: "POST",
      path: F15_API_BASE,
      apiKey: tenantAKey,
      body: {
        schemaVersion: "wrong.version",
        idempotencyKey: "ab",
        suiteName: "x",
        targetRef: "y",
        contractChecks: [],
        latencySamplesMs: [],
      },
    });
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.code).toBe("VALIDATION_ERROR");
  });
});
