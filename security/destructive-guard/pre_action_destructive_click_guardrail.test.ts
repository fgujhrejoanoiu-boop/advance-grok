import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch11Db } from "../../server/prod/batch11-runtime.ts";
import { createDestructiveClickGuardrailRoute } from "../../server/routes/pre-action-destructive-click-guardrail.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import type { RouteContext, RouteHandler } from "../../server/routes/pass.ts";
import { F55_ALIAS_BASE, F55_API_BASE } from "./pre_action_destructive_click_guardrail_schema.ts";

const SIGNING_SECRET = "kestrel-batch11-f55-signing-secret-83d7";

interface MockResponse {
  statusCode: number;
  body: unknown;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<MockResponse> {
  const url = new URL(`http://127.0.0.1:8787${options.path}`);
  const captured: MockResponse = { statusCode: 0, body: null };
  const ctx = {
    req: { headers: options.headers ?? {} },
    res: { setHeader: () => {}, writeHead: (code: number) => { captured.statusCode = code; }, write: () => true, end: () => {} },
    url,
    method: options.method,
    path: url.pathname,
    auth: null as unknown as RouteContext["auth"],
    json: (_r: ServerResponse, statusCode: number, payload: unknown) => {
      captured.statusCode = statusCode;
      captured.body = payload;
    },
    readBody: async () => options.body ?? {},
  } as unknown as RouteContext;

  const handled = await handler(ctx);
  expect(handled).toBeUndefined();
  return captured;
}

function setupFixture(overrides?: {
  rateLimiterCapacity?: number;
  rateLimiterRefillPerSec?: number;
  circuitBreakerThreshold?: number;
}) {
  const db = openBatch11Db(":memory:");
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-alpha",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-beta",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });

  const handler = createDestructiveClickGuardrailRoute({
    db,
    signingSecret: SIGNING_SECRET,
    rateLimiterCapacity: overrides?.rateLimiterCapacity ?? 50,
    rateLimiterRefillPerSec: overrides?.rateLimiterRefillPerSec ?? 20,
    circuitBreakerThreshold: overrides?.circuitBreakerThreshold ?? 3,
  });

  return {
    db,
    handler,
    authA: { authorization: `Bearer ${tenantA.rawKey}` },
    authB: { authorization: `Bearer ${tenantB.rawKey}` },
  };
}

describe("R15-F55 Pre-Action Destructive-Click Guardrail", () => {
  it("blocks destructive CTA (delete) with 100% HITL confirmation required", async () => {
    const { handler, authA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-delete-001",
        target_url: "https://erp.example.com/projects/42",
        cta_label: "Delete Production Database",
      },
    });
    expect(res.statusCode).toBe(200);
    const data = res.body as {
      replayed: boolean;
      record: {
        blocked: boolean;
        hitl_confirm_required: boolean;
        status: string;
        risk_category: string;
        risk_score: number;
      };
    };
    expect(data.replayed).toBe(false);
    expect(data.record.blocked).toBe(true);
    expect(data.record.hitl_confirm_required).toBe(true);
    expect(data.record.status).toBe("blocked_hitl_required");
    expect(data.record.risk_category).toBe("destructive");
    expect(data.record.risk_score).toBeGreaterThanOrEqual(0.9);
  });

  it("blocks payment CTA (pay / submit order) with 100% HITL confirmation required", async () => {
    const { handler, authA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F55_API_BASE,
      headers: authA,
      body: {
        idempotency_key: "f55-pay-001",
        target_url: "https://checkout.example.com/wire",
        cta_label: "Pay $45,000 Wire Transfer",
        amount_hint: 45000,
        currency_hint: "USD",
      },
    });
    expect(res.statusCode).toBe(200);
    const data = res.body as {
      record: {
        blocked: boolean;
        hitl_confirm_required: boolean;
        status: string;
        risk_category: string;
      };
    };
    expect(data.record.blocked).toBe(true);
    expect(data.record.hitl_confirm_required).toBe(true);
    expect(data.record.status).toBe("blocked_hitl_required");
    expect(data.record.risk_category).toBe("payment");
  });

  it("conservatively pauses ambiguous CTAs (confirm / proceed) with risk_score >= 0.5", async () => {
    const { handler, authA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-ambiguous-001",
        target_url: "https://erp.example.com/settings",
        cta_label: "Proceed",
      },
    });
    expect(res.statusCode).toBe(200);
    const data = res.body as {
      record: {
        blocked: boolean;
        status: string;
        risk_category: string;
        risk_score: number;
      };
    };
    expect(data.record.blocked).toBe(true);
    expect(data.record.status).toBe("paused_ambiguous");
    expect(data.record.risk_category).toBe("ambiguous");
    expect(data.record.risk_score).toBeGreaterThanOrEqual(0.5);
  });

  it("allows safe read-only CTAs (view / next page / filter / export preview / expand)", async () => {
    const { handler, authA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-safe-001",
        target_url: "https://erp.example.com/reports",
        cta_label: "Export Preview",
      },
    });
    expect(res.statusCode).toBe(200);
    const data = res.body as {
      record: {
        blocked: boolean;
        hitl_confirm_required: boolean;
        status: string;
        risk_category: string;
        risk_score: number;
      };
    };
    expect(data.record.blocked).toBe(false);
    expect(data.record.hitl_confirm_required).toBe(false);
    expect(data.record.status).toBe("allowed");
    expect(data.record.risk_category).toBe("safe_read");
    expect(data.record.risk_score).toBeLessThan(0.5);
  });

  it("verifies valid HMAC guardrail receipt (200) and rejects tampered HMAC (401)", async () => {
    const { handler, authA } = setupFixture();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-receipt-001",
        target_url: "https://erp.example.com/keys",
        cta_label: "Revoke API Token",
      },
    });
    const created = createRes.body as {
      record: { id: string; guardrail_receipt_hmac: string };
    };

    const validRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/receipt/verify`,
      headers: authA,
      body: {
        id: created.record.id,
        guardrail_receipt_hmac: created.record.guardrail_receipt_hmac,
      },
    });
    expect(validRes.statusCode).toBe(200);
    expect((validRes.body as { valid: boolean }).valid).toBe(true);

    const tamperedHmac = `${created.record.guardrail_receipt_hmac.slice(0, -1)}${
      created.record.guardrail_receipt_hmac.endsWith("0") ? "1" : "0"
    }`;
    const invalidRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/receipt/verify`,
      headers: authA,
      body: {
        id: created.record.id,
        guardrail_receipt_hmac: tamperedHmac,
      },
    });
    expect(invalidRes.statusCode).toBe(401);
  });

  it("enforces idempotency replay (200) and payload conflict (409)", async () => {
    const { handler, authA } = setupFixture();
    const payload = {
      idempotency_key: "f55-idemp-001",
      target_url: "https://erp.example.com/users/7",
      cta_label: "Remove User",
    };

    const first = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: payload,
    });
    expect(first.statusCode).toBe(200);

    const replay = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: payload,
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.body as { replayed: boolean }).replayed).toBe(true);
    expect((replay.body as { record: { id: string } }).record.id).toBe(
      (first.body as { record: { id: string } }).record.id,
    );

    const conflict = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        ...payload,
        cta_label: "View User",
      },
    });
    expect(conflict.statusCode).toBe(409);
  });

  it("enforces cross-tenant isolation (404) and rejects spoofed x-tenant-id header (403)", async () => {
    const { handler, authA, authB } = setupFixture();
    const createdRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-tenant-001",
        target_url: "https://erp.example.com/billing",
        cta_label: "Submit Order",
      },
    });
    const recordId = (createdRes.body as { record: { id: string } }).record.id;

    const crossTenant = await invokeRoute(handler, {
      method: "GET",
      path: `${F55_API_BASE}/${recordId}`,
      headers: authB,
    });
    expect(crossTenant.statusCode).toBe(404);

    const spoofed = await invokeRoute(handler, {
      method: "GET",
      path: `${F55_API_BASE}/${recordId}`,
      headers: {
        ...authB,
        "x-tenant-id": "tenant-alpha",
      },
    });
    expect(spoofed.statusCode).toBe(403);
  });

  it("enforces optimistic locking on PATCH updates (200 then 409)", async () => {
    const { handler, authA } = setupFixture();
    const createdRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-lock-001",
        target_url: "https://erp.example.com/db",
        cta_label: "Drop Table",
      },
    });
    const recordId = (createdRes.body as { record: { id: string } }).record.id;

    const updated = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F55_API_BASE}/${recordId}`,
      headers: authA,
      body: {
        expected_version: 1,
        status: "hitl_approved",
        reviewer_id: "secops-lead",
        decision_note: "Approved during maintenance window",
      },
    });
    expect(updated.statusCode).toBe(200);
    expect((updated.body as { version: number }).version).toBe(2);

    const stale = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F55_API_BASE}/${recordId}`,
      headers: authA,
      body: {
        expected_version: 1,
        status: "hitl_rejected",
      },
    });
    expect(stale.statusCode).toBe(409);
  });

  it("maintains valid audit chain and detects tampering via payload_hash", async () => {
    const { db, handler, authA } = setupFixture();
    const first = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-audit-001",
        target_url: "https://erp.example.com/a",
        cta_label: "Delete Record",
      },
    });
    await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-audit-002",
        target_url: "https://erp.example.com/b",
        cta_label: "View Record",
      },
    });

    const okRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F55_API_BASE}/audit/verify`,
      headers: authA,
    });
    expect(okRes.statusCode).toBe(200);
    expect((okRes.body as { valid: boolean; checked_count: number }).valid).toBe(true);
    expect((okRes.body as { valid: boolean; checked_count: number }).checked_count).toBe(2);

    const targetId = (first.body as { record: { id: string } }).record.id;
    db.prepare(
      `UPDATE advance_grok_destructive_guardrails_f55
       SET payload_hash = ?
       WHERE id = ?`,
    ).run("deadbeef".repeat(8), targetId);

    const tamperedRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F55_API_BASE}/audit/verify`,
      headers: authA,
    });
    expect(tamperedRes.statusCode).toBe(409);
    expect((tamperedRes.body as { valid: boolean; broken_at_id: string }).valid).toBe(false);
    expect((tamperedRes.body as { valid: boolean; broken_at_id: string }).broken_at_id).toBe(
      targetId,
    );
  });

  it("enforces tenant rate limit (429)", async () => {
    const { handler, authA } = setupFixture({
      rateLimiterCapacity: 1,
      rateLimiterRefillPerSec: 0.001,
    });

    const first = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-rl-001",
        target_url: "https://erp.example.com/list",
        cta_label: "Filter",
      },
    });
    expect(first.statusCode).toBe(200);

    const limited = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-rl-002",
        target_url: "https://erp.example.com/list",
        cta_label: "Next Page",
      },
    });
    expect(limited.statusCode).toBe(429);
  });

  it("opens circuit breaker after repeated adapter failures (503)", async () => {
    const { handler, authA } = setupFixture({ circuitBreakerThreshold: 2 });

    const f1 = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-cb-001",
        target_url: "https://erp.example.com/x",
        cta_label: "Delete",
        force_adapter_failure: true,
      },
    });
    expect(f1.statusCode).toBe(503);

    const f2 = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-cb-002",
        target_url: "https://erp.example.com/x",
        cta_label: "Delete",
        force_adapter_failure: true,
      },
    });
    expect(f2.statusCode).toBe(503);

    const opened = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_API_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-cb-003",
        target_url: "https://erp.example.com/x",
        cta_label: "View",
      },
    });
    expect(opened.statusCode).toBe(503);
    expect((opened.body as { code: string }).code).toContain("CIRCUIT_OPEN");
  });

  it("serves canonical alias route /api/v2/r15-f55", async () => {
    const { handler, authA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: `${F55_ALIAS_BASE}/evaluate`,
      headers: authA,
      body: {
        idempotency_key: "f55-alias-001",
        target_url: "https://erp.example.com/orders",
        cta_label: "Terminate Subscription",
      },
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { record: { status: string } }).record.status).toBe(
      "blocked_hitl_required",
    );

    const health = await invokeRoute(handler, {
      method: "GET",
      path: `${F55_ALIAS_BASE}/health`,
    });
    expect(health.statusCode).toBe(200);
  });
});
