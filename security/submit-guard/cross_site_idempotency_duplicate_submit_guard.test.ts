import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch14Db } from "../../server/prod/batch14-runtime.ts";
import { createCrossSiteIdempotencyRoute } from "../../server/routes/cross-site-idempotency-duplicate-submit-guard.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F69_ALIAS_BASE,
  F69_API_BASE,
} from "./cross_site_idempotency_duplicate_submit_guard_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f69-batch14-signing-key-0123456789abcdef",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createCrossSiteIdempotencyRoute>,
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

describe("R15-F69 Cross-Site Idempotency & Duplicate-Submit Guard", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch14Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f69-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f69-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f69-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCrossSiteIdempotencyRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("confirms first submit and runs R38 confirmation-page verification", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-first-001",
        targetOrigin: "https://payments.acme.example",
        actionKind: "payment",
        actionPayload: { amountCents: 12500, currency: "USD", invoiceId: "INV-1001" },
        confirmationPageText: "Payment confirmed. Reference #INV-1001",
        confirmationOutcome: "confirmed",
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.allowSubmit).toBe(true);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.duplicateBlocked).toBe(false);
    expect(data.hitlF46Paused).toBe(false);
    expect(data.confirmationVerified).toBe(true);
    expect(data.status).toBe("confirmed");
    expect(result.r38ConfirmationVerified).toBe(true);
  });

  it("blocks duplicate action-hash retry under a new idempotencyKey", async () => {
    const { handler, tenantA } = setup();
    const first = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-dup-001",
        targetOrigin: "https://wire.bank.example",
        actionKind: "wire_transfer",
        actionPayload: { amountCents: 500000, beneficiary: "ACCT-9981" },
        confirmationOutcome: "confirmed",
      },
    });
    expect(first.status).toBe(201);
    const firstId = String((first.body.data as Record<string, unknown>).id);

    const retry = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-dup-002-retry",
        targetOrigin: "https://wire.bank.example",
        actionKind: "wire_transfer",
        actionPayload: { beneficiary: "ACCT-9981", amountCents: 500000 },
        confirmationOutcome: "confirmed",
      },
    });
    expect(retry.status).toBe(201);
    expect(retry.body.allowSubmit).toBe(false);
    expect(retry.body.existingRecordId).toBe(firstId);
    const data = retry.body.data as Record<string, unknown>;
    expect(data.duplicateBlocked).toBe(true);
    expect(data.status).toBe("duplicate_blocked");
  });

  it("pauses ambiguous confirmation and emits an F46 HITL handoff token", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-ambig-001",
        targetOrigin: "https://booking.airline.example",
        actionKind: "booking",
        actionPayload: { pnrDraft: "XYZ123", fareUsd: 640 },
        confirmationPageText: "We are still processing your request. Please wait.",
        confirmationOutcome: "ambiguous",
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.allowSubmit).toBe(false);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.hitlF46Paused).toBe(true);
    expect(data.confirmationVerified).toBe(false);
    expect(data.status).toBe("paused_hitl_f46");
    expect(String(result.hitlF46Token)).toMatch(/^hitl-f46-/);
  });

  it("records failed confirmation outcomes without marking confirmed", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-fail-001",
        targetOrigin: "https://portal.gov.example",
        actionKind: "filing",
        actionPayload: { formCode: "TAX-2026-Q4" },
        confirmationOutcome: "failed",
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.allowSubmit).toBe(false);
    const data = res.body.data as Record<string, unknown>;
    expect(data.confirmationVerified).toBe(false);
    expect(data.status).toBe("failed");
  });

  it("serves requests through alias base /api/v2/r15-f69", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F69_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-alias-001",
        targetOrigin: "https://orders.shop.example",
        actionKind: "order_submit",
        actionPayload: { cartId: "CART-77" },
      },
    });
    expect(created.status).toBe(201);
    const id = String((created.body.data as Record<string, unknown>).id);

    const fetched = await invoke(handler, {
      method: "GET",
      url: `${F69_ALIAS_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(fetched.status).toBe(200);
    expect((fetched.body.data as Record<string, unknown>).id).toBe(id);
  });

  it("verifies HMAC-SHA256 guard receipt and rejects tampered signatures with 401", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-hmac-001",
        targetOrigin: "https://payments.acme.example",
        actionKind: "payment",
        actionPayload: { invoiceId: "INV-2002", amountCents: 9900 },
      },
    });
    const record = created.body.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F69_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        targetOrigin: record.targetOrigin,
        actionHash: record.actionHash,
        guardReceiptHmac: record.guardReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F69_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        targetOrigin: record.targetOrigin,
        actionHash: record.actionHash,
        guardReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f69-idem-001",
      targetOrigin: "https://orders.shop.example",
      actionKind: "order_submit",
      actionPayload: { orderId: "ORD-1", totalCents: 4500 },
    };
    const first = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, actionPayload: { orderId: "ORD-1", totalCents: 9999 } },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces RBAC (401/403) and cross-tenant isolation (404)", async () => {
    const { handler, tenantA, tenantAReadOnly, tenantB } = setup();
    const unauth = await invoke(handler, { method: "GET", url: F69_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f69-ro-001",
        targetOrigin: "https://payments.acme.example",
        actionKind: "payment",
        actionPayload: { amountCents: 100 },
      },
    });
    expect(forbidden.status).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-iso-001",
        targetOrigin: "https://payments.acme.example",
        actionKind: "payment",
        actionPayload: { amountCents: 1000, ref: "ISO-1" },
      },
    });
    expect(created.status).toBe(201);
    const id = String((created.body.data as Record<string, unknown>).id);

    const crossTenant = await invoke(handler, {
      method: "GET",
      url: `${F69_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(crossTenant.status).toBe(404);
  });

  it("supports optimistic locking (409), SSE stream, audit chain verify, health, and delete", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-life-001",
        targetOrigin: "https://booking.hotel.example",
        actionKind: "booking",
        actionPayload: { room: "SUITE-4" },
        confirmationOutcome: "ambiguous",
      },
    });
    expect(created.status).toBe(201);
    const id = String((created.body.data as Record<string, unknown>).id);

    const patched = await invoke(handler, {
      method: "PATCH",
      url: `${F69_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        expectedVersion: 1,
        status: "resolved_approved",
        resolutionNotes: "Operator confirmed reservation with vendor",
      },
    });
    expect(patched.status).toBe(200);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F69_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "resolved_rejected" },
    });
    expect(stale.status).toBe(409);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F69_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("submit_guard.evaluated");

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F69_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);

    const health = await invoke(handler, {
      method: "GET",
      url: `${F69_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);
    expect((health.body.data as Record<string, unknown>).featureId).toBe("R15-F69");

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F69_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);

    const afterDel = await invoke(handler, {
      method: "GET",
      url: `${F69_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(afterDel.status).toBe(404);
  });

  it("enforces tenant rate limit with 429", async () => {
    const { handler, tenantA } = setup(2);
    const first = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-rl-1",
        targetOrigin: "https://shop.example",
        actionKind: "order_submit",
        actionPayload: { seq: 1 },
      },
    });
    expect(first.status).toBe(201);

    const second = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-rl-2",
        targetOrigin: "https://shop.example",
        actionKind: "order_submit",
        actionPayload: { seq: 2 },
      },
    });
    expect(second.status).toBe(201);

    const third = await invoke(handler, {
      method: "POST",
      url: F69_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f69-rl-3",
        targetOrigin: "https://shop.example",
        actionKind: "order_submit",
        actionPayload: { seq: 3 },
      },
    });
    expect(third.status).toBe(429);
  });
});
