import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  openBatch4Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch4-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createOnboardingImporterRoute } from "../../server/routes/zero-friction-importer-interactive-templates.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F19_ALIAS_BASE,
  F19_API_BASE,
  F19_EVENT_TYPE,
  F19_FEATURE_ID,
  type OnboardingProgressRecord,
} from "./zero_friction_importer_interactive_templates_schema.ts";
import { parseImportPayload } from "./zero_friction_importer_interactive_templates_service.ts";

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
  rawText: string;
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
  let capturedRawText = "";

  const mockRes = {
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      resHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return mockRes;
    },
    end(chunk?: string) {
      if (typeof chunk === "string") {
        capturedRawText += chunk;
      }
      if (capturedStatus === 0 && mockRes.statusCode > 0) {
        capturedStatus = mockRes.statusCode;
      }
      (mockRes as { writableEnded: boolean }).writableEnded = true;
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
    rawText: capturedRawText,
    headers: resHeaders,
  };
}

function makeValidPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey: "onb-session-key-0001",
    templateId: "saas-browser-bot",
    sourceFormat: "json",
    lcpMs: 420,
    ...overrides,
  };
}

describe("R15-F19 Zero-Friction Importer & Interactive Templates", () => {
  let db: DatabaseSync;
  let tenantAKey: string;
  let tenantBKey: string;
  let route: RouteHandler;

  beforeEach(() => {
    db = openBatch4Db(":memory:");
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-alpha-1",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "actor-beta-1",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    route = createOnboardingImporterRoute({ db });
  });

  afterEach(() => {
    db.close();
  });

  it("1. serves health and healthz endpoints with r15:read auth and telemetry", async () => {
    const res1 = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/health`,
      apiKey: tenantAKey,
    });
    expect(res1.passed).toBe(false);
    expect(res1.status).toBe(200);
    expect(res1.body.ok).toBe(true);
    expect(res1.body.featureId).toBe(F19_FEATURE_ID);
    expect(res1.body.lcpBudgetMs).toBe(1200);
    expect(res1.body.otelSpanCapacity).toBe(1000);

    const res2 = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/healthz`,
      apiKey: tenantAKey,
    });
    expect(res2.status).toBe(200);
    expect(res2.body.status).toBe("healthy");
  });

  it("2. returns 5 interactive starter templates all under 2 minutes setup time", async () => {
    const res = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/templates`,
      apiKey: tenantAKey,
    });

    expect(res.status).toBe(200);
    expect(res.body.count).toBe(5);
    const templates = res.body.templates as Array<{
      templateId: string;
      estimatedSetupSeconds: number;
      defaultSteps: unknown[];
      schema: Record<string, unknown>;
    }>;
    expect(templates).toHaveLength(5);
    for (const tpl of templates) {
      expect(tpl.estimatedSetupSeconds).toBeLessThan(120);
      expect(tpl.defaultSteps.length).toBeGreaterThan(0);
      expect(typeof tpl.schema).toBe("object");
    }
  });

  it("3. parses JSON import payload via dry-run preview with deterministic SHA-256 digest", async () => {
    const rawPayload = JSON.stringify({
      steps: [
        { id: "s1", name: "Fetch Orders", action: "http.get", target: "https://api.example.com/orders" },
        { id: "s2", name: "Sync CRM", action: "http.post", target: "https://crm.example.com/sync" },
      ],
    });

    const res = await invokeRoute(route, {
      method: "POST",
      path: `${F19_API_BASE}/import/preview`,
      apiKey: tenantAKey,
      body: { sourceFormat: "json", rawPayload },
    });

    expect(res.status).toBe(200);
    expect(res.body.sourceFormat).toBe("json");
    expect(res.body.stepCount).toBe(2);
    expect(String(res.body.importDigest)).toHaveLength(64);
    expect(res.body.importDigest).toBe(parseImportPayload("json", rawPayload).importDigest);
  });

  it("4. parses CSV import payload including quoted fields with commas", async () => {
    const csv = [
      "id,name,action,target",
      'row-1,"Import Leads, EMEA",csv.ingest,https://crm.example.com/emea',
      'row-2,"Notify ""Ops"" Team",slack.post,#ops-alerts',
    ].join("\n");

    const res = await invokeRoute(route, {
      method: "POST",
      path: `${F19_API_BASE}/import/preview`,
      apiKey: tenantAKey,
      body: { sourceFormat: "csv", rawPayload: csv },
    });

    expect(res.status).toBe(200);
    expect(res.body.stepCount).toBe(2);
    const steps = res.body.steps as Array<{ name: string; action: string; target: string }>;
    expect(steps[0]?.name).toBe("Import Leads, EMEA");
    expect(steps[1]?.name).toBe('Notify "Ops" Team');
  });

  it("5. parses HAR log.entries into normalized HTTP workflow steps", async () => {
    const har = JSON.stringify({
      log: {
        version: "1.2",
        entries: [
          {
            request: {
              method: "POST",
              url: "https://portal.example.com/api/login",
              headers: [{ name: "content-type", value: "application/json" }],
            },
          },
          {
            request: {
              method: "GET",
              url: "https://portal.example.com/api/invoices",
              headers: [],
            },
          },
        ],
      },
    });

    const res = await invokeRoute(route, {
      method: "POST",
      path: `${F19_API_BASE}/import/preview`,
      apiKey: tenantAKey,
      body: { sourceFormat: "har", rawPayload: har },
    });

    expect(res.status).toBe(200);
    expect(res.body.sourceFormat).toBe("har");
    expect(res.body.stepCount).toBe(2);
    const steps = res.body.steps as Array<{ action: string; target: string }>;
    expect(steps[0]?.action).toBe("http.post");
    expect(steps[0]?.target).toBe("https://portal.example.com/api/login");
    expect(steps[1]?.action).toBe("http.get");
  });

  it("6. parses OpenAPI paths and operations into deterministic workflow steps", async () => {
    const openapi = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Billing API", version: "1.0.0" },
      paths: {
        "/v1/customers": {
          get: { operationId: "listCustomers", summary: "List Customers" },
          post: { operationId: "createCustomer", summary: "Create Customer" },
        },
        "/v1/invoices": {
          get: { operationId: "listInvoices", summary: "List Invoices" },
        },
      },
    });

    const res = await invokeRoute(route, {
      method: "POST",
      path: `${F19_API_BASE}/import/preview`,
      apiKey: tenantAKey,
      body: { sourceFormat: "openapi", rawPayload: openapi },
    });

    expect(res.status).toBe(200);
    expect(res.body.sourceFormat).toBe("openapi");
    expect(res.body.stepCount).toBe(3);
    const steps = res.body.steps as Array<{ name: string; target: string }>;
    expect(steps[0]?.name).toBe("List Customers");
    expect(steps[2]?.target).toBe("/v1/invoices");
  });

  it("7. rejects malformed dry-run import payload with 400", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: `${F19_API_BASE}/import/preview`,
      apiKey: tenantAKey,
      body: { sourceFormat: "har", rawPayload: "{not-valid-json" },
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("IMPORT_PARSE_ERROR");
  });

  it("8. supports SQLite CRUD lifecycle, cursor pagination, and immutable usage ledger on delete", async () => {
    const created1 = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "crud-key-001" }),
    });
    expect(created1.status).toBe(201);
    const rec1 = created1.body.record as OnboardingProgressRecord;
    expect(rec1.id.startsWith("onb_")).toBe(true);
    expect(rec1.currentStage).toBe("discover");
    expect(rec1.completionPct).toBe(20);
    expect((created1.body.cloudEvent as { type: string }).type).toBe(F19_EVENT_TYPE);

    const created2 = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "crud-key-002", templateId: "invoice-ocr-pipeline" }),
    });
    expect(created2.status).toBe(201);

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/${rec1.id}`,
      apiKey: tenantAKey,
    });
    expect(fetched.status).toBe(200);
    expect((fetched.body.record as OnboardingProgressRecord).id).toBe(rec1.id);

    const page1 = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}?limit=1`,
      apiKey: tenantAKey,
    });
    expect(page1.status).toBe(200);
    expect((page1.body.items as OnboardingProgressRecord[])).toHaveLength(1);
    expect(typeof page1.body.nextCursor).toBe("string");

    const page2 = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}?limit=1&cursor=${encodeURIComponent(String(page1.body.nextCursor))}`,
      apiKey: tenantAKey,
    });
    expect(page2.status).toBe(200);
    expect((page2.body.items as OnboardingProgressRecord[])).toHaveLength(1);
    expect(page2.body.nextCursor).toBeNull();

    const usageBeforeDelete = getTenantUsageTotal(db, "tenant-alpha", F19_FEATURE_ID);
    expect(usageBeforeDelete).toBeGreaterThan(0);

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F19_API_BASE}/${rec1.id}`,
      apiKey: tenantAKey,
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.deleted).toBe(true);
    expect(deleted.body.usageLedgerImmutable).toBe(true);

    const afterDelete = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/${rec1.id}`,
      apiKey: tenantAKey,
    });
    expect(afterDelete.status).toBe(404);
    expect(getTenantUsageTotal(db, "tenant-alpha", F19_FEATURE_ID)).toBe(usageBeforeDelete);
  });

  it("9. enforces monotonic progressive disclosure state machine from discover to live", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "fsm-walk-001" }),
    });
    const rec = created.body.record as OnboardingProgressRecord;

    const transitions: Array<{ stage: string; pct: number; expectedVersion: number }> = [
      { stage: "import", pct: 40, expectedVersion: 1 },
      { stage: "configure", pct: 60, expectedVersion: 2 },
      { stage: "verify", pct: 80, expectedVersion: 3 },
      { stage: "live", pct: 100, expectedVersion: 4 },
    ];

    for (const step of transitions) {
      const res = await invokeRoute(route, {
        method: "PATCH",
        path: `${F19_API_BASE}/${rec.id}`,
        apiKey: tenantAKey,
        body: {
          expectedVersion: step.expectedVersion,
          targetStage: step.stage,
          completedChecklistItems: [`done-${step.stage}`],
        },
      });
      expect(res.status).toBe(200);
      const updated = res.body.record as OnboardingProgressRecord;
      expect(updated.currentStage).toBe(step.stage);
      expect(updated.completionPct).toBe(step.pct);
      expect(updated.version).toBe(step.expectedVersion + 1);
    }
  });

  it("10. rejects invalid stage jump and backward stage transition with 409", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "fsm-invalid-001" }),
    });
    const rec = created.body.record as OnboardingProgressRecord;

    const jumpRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F19_API_BASE}/${rec.id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, targetStage: "verify" },
    });
    expect(jumpRes.status).toBe(409);
    expect(jumpRes.body.code).toBe("INVALID_STAGE_TRANSITION");

    const okAdvance = await invokeRoute(route, {
      method: "PATCH",
      path: `${F19_API_BASE}/${rec.id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, targetStage: "import" },
    });
    expect(okAdvance.status).toBe(200);

    const backwardRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F19_API_BASE}/${rec.id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 2, targetStage: "discover" },
    });
    expect(backwardRes.status).toBe(409);
    expect(backwardRes.body.code).toBe("INVALID_STAGE_TRANSITION");
  });

  it("11. rejects stale expectedVersion on PATCH with 409 optimistic lock conflict", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "opt-lock-001" }),
    });
    const rec = created.body.record as OnboardingProgressRecord;

    const first = await invokeRoute(route, {
      method: "PATCH",
      path: `${F19_API_BASE}/${rec.id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, targetStage: "import" },
    });
    expect(first.status).toBe(200);

    const stale = await invokeRoute(route, {
      method: "PATCH",
      path: `${F19_API_BASE}/${rec.id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, targetStage: "configure" },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("12. enforces LCP < 1200ms SLA telemetry guard", async () => {
    const fast = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "lcp-fast-001", lcpMs: 420 }),
    });
    expect(fast.status).toBe(201);
    expect((fast.body.record as OnboardingProgressRecord).result.lcpWithinSla).toBe(true);

    const slow = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "lcp-slow-002", lcpMs: 1450 }),
    });
    expect(slow.status).toBe(201);
    expect((slow.body.record as OnboardingProgressRecord).result.lcpWithinSla).toBe(false);
  });

  it("13. replays idempotent POST with 200 and rejects mismatched payload with 409", async () => {
    const payload = makeValidPayload({ idempotencyKey: "idem-key-001" });

    const first = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(first.status).toBe(201);
    expect(first.body.replayed).toBe(false);

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect((replay.body.record as OnboardingProgressRecord).id).toBe(
      (first.body.record as OnboardingProgressRecord).id,
    );

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({
        idempotencyKey: "idem-key-001",
        templateId: "support-triage-agent",
      }),
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("14. enforces cross-tenant IDOR isolation with 404 across GET, PATCH, DELETE, and SSE stream", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "idor-key-001" }),
    });
    const rec = created.body.record as OnboardingProgressRecord;

    const getRes = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/${rec.id}`,
      apiKey: tenantBKey,
    });
    expect(getRes.status).toBe(404);

    const patchRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F19_API_BASE}/${rec.id}`,
      apiKey: tenantBKey,
      body: { expectedVersion: 1, targetStage: "import" },
    });
    expect(patchRes.status).toBe(404);

    const deleteRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F19_API_BASE}/${rec.id}`,
      apiKey: tenantBKey,
    });
    expect(deleteRes.status).toBe(404);

    const streamRes = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/${rec.id}/stream`,
      apiKey: tenantBKey,
    });
    expect(streamRes.status).toBe(404);
  });

  it("15. rejects spoofed identity headers with 403 and unauthenticated calls with 401", async () => {
    const spoofed = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/templates`,
      apiKey: tenantAKey,
      headers: { "x-tenant-id": "tenant-spoofed" },
    });
    expect(spoofed.status).toBe(403);
    expect(spoofed.body.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");

    const unauth = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/templates`,
    });
    expect(unauth.status).toBe(401);
    expect(unauth.body.code).toBe("UNAUTHENTICATED");
  });

  it("16. enforces per-tenant token bucket rate limit with 429 and Retry-After header", async () => {
    const tightRoute = createOnboardingImporterRoute({
      db,
      limiter: new TenantTokenBucketLimiter(1, 0.1),
    });

    const first = await invokeRoute(tightRoute, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "rl-key-001" }),
    });
    expect(first.status).toBe(201);

    const second = await invokeRoute(tightRoute, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "rl-key-002" }),
    });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(second.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("17. emits SES-2 fallback envelope when importer is degraded and trips circuit breaker after 5 failures", async () => {
    const breaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    const resilientRoute = createOnboardingImporterRoute({ db, breaker });

    for (let i = 1; i <= 5; i += 1) {
      const res = await invokeRoute(resilientRoute, {
        method: "POST",
        path: F19_API_BASE,
        apiKey: tenantAKey,
        body: makeValidPayload({
          idempotencyKey: `degraded-key-00${i}`,
          simulateImporterDegraded: true,
        }),
      });
      expect(res.status).toBe(201);
      const rec = res.body.record as OnboardingProgressRecord;
      expect(rec.degradedFallbackUsed).toBe(true);
      const envelope = res.body.fallbackEnvelope as {
        code: string;
        degraded_fallback_used: boolean;
        retryable: boolean;
      };
      expect(envelope.code).toBe("OWN19_UX_PROVIDER_UNAVAILABLE");
      expect(envelope.degraded_fallback_used).toBe(true);
      expect(envelope.retryable).toBe(true);
    }

    expect(breaker.getState()).toBe("open");

    const healthRes = await invokeRoute(resilientRoute, {
      method: "GET",
      path: `${F19_API_BASE}/health`,
      apiKey: tenantAKey,
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe("degraded");
    expect(healthRes.body.circuitState).toBe("open");
  });

  it("18. verifies SHA-256 audit chain integrity and detects direct SQL tampering", async () => {
    const r1 = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "audit-key-001" }),
    });
    const rec1 = r1.body.record as OnboardingProgressRecord;
    expect(rec1.prevChecksum).toBe(GENESIS_CHECKSUM);

    const r2 = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "audit-key-002", templateId: "compliance-audit-flow" }),
    });
    const rec2 = r2.body.record as OnboardingProgressRecord;
    expect(rec2.prevChecksum).toBe(rec1.auditChecksum);

    const cleanVerify = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(cleanVerify.status).toBe(200);
    expect(cleanVerify.body.valid).toBe(true);
    expect(cleanVerify.body.checkedCount).toBe(2);

    db.prepare(
      `UPDATE advance_grok_onboarding_progress_f19 SET status = 'tampered' WHERE id = ?`,
    ).run(rec1.id);

    const tamperedVerify = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(tamperedVerify.status).toBe(200);
    expect(tamperedVerify.body.valid).toBe(false);
    expect(tamperedVerify.body.brokenRecordId).toBe(rec1.id);
  });

  it("19. streams SSE progress frames on GET /:id/stream", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F19_API_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "sse-key-001" }),
    });
    const rec = created.body.record as OnboardingProgressRecord;

    await invokeRoute(route, {
      method: "PATCH",
      path: `${F19_API_BASE}/${rec.id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, targetStage: "import" },
    });

    const streamRes = await invokeRoute(route, {
      method: "GET",
      path: `${F19_API_BASE}/${rec.id}/stream`,
      apiKey: tenantAKey,
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers["content-type"]).toContain("text/event-stream");
    expect(streamRes.rawText).toContain("event: onboarding.stage");
    expect(streamRes.rawText).toContain("event: onboarding.snapshot");
    expect(streamRes.rawText).toContain('"completionPct":40');
  });

  it("20. supports /api/v2/r15-f19 alias route and returns PASS for unmatched paths", async () => {
    const aliasCreate = await invokeRoute(route, {
      method: "POST",
      path: F19_ALIAS_BASE,
      apiKey: tenantAKey,
      body: makeValidPayload({ idempotencyKey: "alias-key-001" }),
    });
    expect(aliasCreate.status).toBe(201);
    const rec = aliasCreate.body.record as OnboardingProgressRecord;

    const aliasGet = await invokeRoute(route, {
      method: "GET",
      path: `${F19_ALIAS_BASE}/${rec.id}`,
      apiKey: tenantAKey,
    });
    expect(aliasGet.status).toBe(200);
    expect((aliasGet.body.record as OnboardingProgressRecord).id).toBe(rec.id);

    const unmatched = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated-feature/health",
      apiKey: tenantAKey,
    });
    expect(unmatched.passed).toBe(true);
  });
});
