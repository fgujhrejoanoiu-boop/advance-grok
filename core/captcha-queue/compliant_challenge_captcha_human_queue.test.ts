import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch15Db } from "../../server/prod/batch15-runtime.ts";
import { createCaptchaHumanQueueRoute } from "../../server/routes/compliant-challenge-captcha-human-queue.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F74_ALIAS_BASE,
  F74_API_BASE,
  F74_FEATURE_ID,
} from "./compliant_challenge_captcha_human_queue_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f74-captcha-human-queue-signing-key-0123456789",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createCaptchaHumanQueueRoute>,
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

describe("R15-F74 Compliant Challenge/CAPTCHA Human Queue", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch15Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f74-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f74-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f74-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCaptchaHumanQueueRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("enqueues a compliant challenge with F46 WebRTC room and enforces human-only mode", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f74-turnstile-001",
        sessionId: "sess-checkout-101",
        challengeType: "turnstile",
        queueDepth: 2,
        targetHandbackSeconds: 18,
        rejectIllegalBypass: true,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(String(data.webrtcRoomId)).toMatch(/^rtc-f46-[0-9a-f]{12}$/);
    expect(result.complianceMode).toBe("human_only_compliant");
    expect(result.illegalBypassRejected).toBe(true);
    expect(result.autoPaused).toBe(true);
    expect(result.webrtcProvisioner).toBe("F46");
  });

  it("rejects illegal bypass attempts via Zod literal validation (400)", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f74-illegal-001",
        sessionId: "sess-illegal-01",
        challengeType: "hcaptcha",
        rejectIllegalBypass: false,
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("VALIDATION_ERROR");
  });

  it("tracks <30s median handback SLA metric accurately", async () => {
    const { handler, tenantA } = setup();
    const okRes = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f74-sla-ok",
        sessionId: "sess-sla-ok",
        challengeType: "bank_3ds",
        queueDepth: 1,
        targetHandbackSeconds: 16,
      },
    });
    expect(okRes.status).toBe(201);
    const okData = okRes.body.data as Record<string, unknown>;
    const okResult = okData.result as Record<string, unknown>;
    expect(Number(okData.handbackSeconds)).toBeLessThan(30);
    expect(okResult.within30sSla).toBe(true);
    expect(okData.status).toBe("queued");

    const slowRes = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f74-sla-slow",
        sessionId: "sess-sla-slow",
        challengeType: "identity_stepup",
        queueDepth: 3,
        targetHandbackSeconds: 35,
      },
    });
    expect(slowRes.status).toBe(201);
    const slowData = slowRes.body.data as Record<string, unknown>;
    const slowResult = slowData.result as Record<string, unknown>;
    expect(Number(slowData.handbackSeconds)).toBeGreaterThanOrEqual(30);
    expect(slowResult.within30sSla).toBe(false);
    expect(slowData.status).toBe("sla_breached");
  });

  it("triggers queue backlog webhook SLA alert when queueDepth >= 10", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f74-alert-001",
        sessionId: "sess-backlog-12",
        challengeType: "recaptcha_enterprise",
        queueDepth: 12,
        targetHandbackSeconds: 18,
        webhookAlertUrl: "https://alerts.example.test/webhooks/captcha-sla",
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    const event = res.body.event as Record<string, unknown>;
    expect(data.slaAlertTriggered).toBe(true);
    expect(data.degradedFallbackUsed).toBe(true);
    expect(event.type).toBe("ai.advancegrok.captcha_queue.sla_alert");
    const alert = result.webhookAlertDispatched as Record<string, unknown>;
    expect(alert.triggered).toBe(true);
    expect(alert.webhookAlertUrl).toBe("https://alerts.example.test/webhooks/captcha-sla");
  });

  it("supports alias route /api/v2/r15-f74", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F74_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f74-alias-001",
        sessionId: "sess-alias-1",
        challengeType: "hcaptcha",
        queueDepth: 4,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    expect(String(data.webrtcRoomId)).toMatch(/^rtc-f46-/);
  });

  it("verifies HMAC-SHA256 queue receipt (200) and rejects tampered signature (401)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f74-hmac-001",
        sessionId: "sess-hmac-01",
        challengeType: "bank_3ds",
      },
    });
    const record = created.body.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F74_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        sessionId: record.sessionId,
        webrtcRoomId: record.webrtcRoomId,
        queueReceiptHmac: record.queueReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F74_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        sessionId: record.sessionId,
        webrtcRoomId: record.webrtcRoomId,
        queueReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f74-idem-001",
      sessionId: "sess-idem-1",
      challengeType: "turnstile",
      queueDepth: 2,
    };
    const first = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, challengeType: "hcaptcha" },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces optimistic locking (409) and cross-tenant isolation (404)", async () => {
    const { handler, tenantA, tenantB } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f74-lock-001",
        sessionId: "sess-lock-1",
        challengeType: "turnstile",
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const crossTenant = await invoke(handler, {
      method: "GET",
      url: `${F74_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(crossTenant.status).toBe(404);

    const patched = await invoke(handler, {
      method: "PATCH",
      url: `${F74_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        expectedVersion: 1,
        status: "handback_completed",
        operatorNotes: "Resolved by operator desk",
      },
    });
    expect(patched.status).toBe(200);
    expect((patched.body.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F74_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "cancelled" },
    });
    expect(stale.status).toBe(409);
  });

  it("enforces RBAC (401 unauthenticated, 403 read-only write)", async () => {
    const { handler, tenantAReadOnly } = setup();
    const unauth = await invoke(handler, { method: "GET", url: F74_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f74-ro-001",
        sessionId: "sess-ro-1",
        challengeType: "turnstile",
      },
    });
    expect(forbidden.status).toBe(403);
  });

  it("streams SSE events, verifies audit chain, lists records, and deletes", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f74-stream-001",
        sessionId: "sess-stream-1",
        challengeType: "identity_stepup",
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F74_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("captcha_queue.enqueued");

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F74_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);

    const list = await invoke(handler, {
      method: "GET",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(list.status).toBe(200);
    expect((list.body.data as unknown[]).length).toBe(1);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F74_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
    expect(del.body.deletedId).toBe(id);

    const afterDel = await invoke(handler, {
      method: "GET",
      url: `${F74_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(afterDel.status).toBe(404);
  });

  it("enforces tenant rate limit (429) and reports health with spans", async () => {
    const { handler, tenantA } = setup(2);
    const r1 = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f74-rl-1", sessionId: "sess-rl-1", challengeType: "turnstile" },
    });
    const r2 = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f74-rl-2", sessionId: "sess-rl-2", challengeType: "hcaptcha" },
    });
    const r3 = await invoke(handler, {
      method: "POST",
      url: F74_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f74-rl-3", sessionId: "sess-rl-3", challengeType: "bank_3ds" },
    });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(429);

    const health = await invoke(handler, {
      method: "GET",
      url: `${F74_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);
    const healthData = health.body.data as Record<string, unknown>;
    expect(healthData.featureId).toBe(F74_FEATURE_ID);
    expect(healthData.status).toBe("healthy");
    expect(Array.isArray(healthData.recentSpans)).toBe(true);
  });
});
