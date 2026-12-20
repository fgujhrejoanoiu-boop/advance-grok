import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  F26_ALIAS_BASE,
  F26_API_BASE,
} from "./r25_branded_email_edge_inbound_reply_pipe_schema.ts";
import { BrandedEmailEdgeService } from "./r25_branded_email_edge_inbound_reply_pipe_service.ts";
import { getTenantUsageTotal, openBatch6Db } from "../../server/prod/batch6-runtime.ts";
import { createBrandedEmailEdgeRoute } from "../../server/routes/r25-branded-email-edge-inbound-reply-pipe.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  jsonPayload: Record<string, unknown> | null;
}

async function invokeRoute(
  handler: RouteHandler,
  params: {
    method: string;
    path: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; res: MockResponse }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...params.extraHeaders,
  };
  if (params.apiKey) {
    headers.authorization = `Bearer ${params.apiKey}`;
  }
  const req = { headers, method: params.method, url: params.path } as unknown as IncomingMessage;
  const response: MockResponse = { statusCode: 200, headers: {}, body: "", jsonPayload: null };

  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      response.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(",") : String(value);
    },
    getHeader(name: string) {
      return response.headers[name.toLowerCase()];
    },
    write(chunk: string | Buffer) {
      response.body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        response.body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      response.statusCode = (this as { statusCode: number }).statusCode;
      (this as { headersSent: boolean }).headersSent = true;
      (this as { writableEnded: boolean }).writableEnded = true;
    },
  } as unknown as ServerResponse;

  const url = new URL(`http://127.0.0.1${params.path}`);
  const rawBody = params.body === undefined ? "" : JSON.stringify(params.body);

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: params.method,
    auth: { authenticated: false } as unknown as RouteContext["auth"],
    readBody: async () => rawBody,
    json(targetRes, status, payload) {
      response.statusCode = status;
      response.jsonPayload = payload as Record<string, unknown>;
      response.body = JSON.stringify(payload);
      targetRes.statusCode = status;
      (targetRes as { headersSent: boolean }).headersSent = true;
      (targetRes as { writableEnded: boolean }).writableEnded = true;
    },
  };

  const out = await handler(ctx);
  return { passed: out === PASS, res: response };
}

function setupFixture(rateLimitCapacity = 60) {
  const db = openBatch6Db(":memory:");
  const env = { ADVANCE_GROK_SIGNING_SECRET: "f26-test-signing-secret-32-chars-min!" };
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;
  const handler = createBrandedEmailEdgeRoute({ db, env, rateLimitCapacity });
  return { db, env, tenantA, tenantB, handler };
}

describe("R15-F26: R25 Branded Email Edge & Inbound Reply Pipe", () => {
  it("returns PASS for unrelated routes", async () => {
    const { handler } = setupFixture();
    const out = await invokeRoute(handler, { method: "GET", path: "/api/v2/other" });
    expect(out.passed).toBe(true);
  });

  it("enqueues DKIM-signed email under 120ms SLA and verifies RSA-2048 signature", async () => {
    const { db, env, tenantA, handler } = setupFixture();
    const service = new BrandedEmailEdgeService(db, { env });
    const dkim = service.signDkimHeader({
      selector: "kestrel2026",
      domain: "mail.example.com",
      from: "ops@mail.example.com",
      to: "user@client.com",
      subject: "Quarterly Report",
      bodyText: "Attached is your signed report.",
    });
    expect(
      service.verifyDkimHeader({
        dkimHeader: dkim.header,
        from: "ops@mail.example.com",
        to: "user@client.com",
        subject: "Quarterly Report",
        bodyText: "Attached is your signed report.",
      }).valid,
    ).toBe(true);
    expect(
      service.verifyDkimHeader({
        dkimHeader: dkim.header,
        from: "ops@mail.example.com",
        to: "user@client.com",
        subject: "Quarterly Report",
        bodyText: "Tampered body!",
      }).valid,
    ).toBe(false);

    const created = await invokeRoute(handler, {
      method: "POST",
      path: F26_API_BASE,
      apiKey: tenantA,
      body: {
        idempotencyKey: "f26-send-001",
        fromAddress: "ops@mail.example.com",
        toAddress: "user@client.com",
        subject: "Invoice Ready",
        bodyText: "Your invoice #4421 is ready.",
        threadId: "thr-4421",
      },
    });
    expect(created.res.statusCode).toBe(201);
    const data = created.res.jsonPayload?.data as Record<string, unknown>;
    expect(String(data.dkimSignature)).toContain("a=rsa-sha256");
    expect(Number(data.enqueueMs)).toBeLessThan(120);
    expect(String(created.res.jsonPayload?.replyToToken)).toContain("reply+thr-4421.");
  });

  it("exposes DKIM public key and routes authenticated inbound replies via HMAC token", async () => {
    const { tenantA, handler } = setupFixture();
    const pub = await invokeRoute(handler, {
      method: "GET",
      path: `${F26_API_BASE}/dkim/public-key`,
      apiKey: tenantA,
    });
    expect(pub.res.statusCode).toBe(200);
    expect(String((pub.res.jsonPayload?.data as Record<string, unknown> | undefined)?.pem)).toContain(
      "BEGIN PUBLIC KEY",
    );

    const sent = await invokeRoute(handler, {
      method: "POST",
      path: F26_API_BASE,
      apiKey: tenantA,
      body: {
        idempotencyKey: "f26-thread-001",
        fromAddress: "agent@example.com",
        toAddress: "client@example.org",
        subject: "Thread Ping",
        bodyText: "Please reply to confirm.",
        threadId: "thr-900",
      },
    });
    const replyToToken = String(sent.res.jsonPayload?.replyToToken);

    const inbound = await invokeRoute(handler, {
      method: "POST",
      path: `${F26_API_BASE}/inbound`,
      apiKey: tenantA,
      body: {
        fromAddress: "client@example.org",
        toReplyToken: replyToToken,
        subject: "Re: Thread Ping",
        bodyText: "Confirmed!",
      },
    });
    expect(inbound.res.statusCode).toBe(201);
    expect(inbound.res.jsonPayload?.threadId).toBe("thr-900");

    const badToken = await invokeRoute(handler, {
      method: "POST",
      path: `${F26_API_BASE}/inbound`,
      apiKey: tenantA,
      body: {
        fromAddress: "client@example.org",
        toReplyToken: "reply+thr-900.00000000000000000000000000000000",
        subject: "Re: Thread Ping",
        bodyText: "Spoofed reply!",
      },
    });
    expect(badToken.res.statusCode).toBe(401);
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { tenantA, handler } = setupFixture();
    const payload = {
      idempotencyKey: "f26-idem-001",
      fromAddress: "ops@example.com",
      toAddress: "dest@example.com",
      subject: "Hello",
      bodyText: "Initial body",
    };
    const first = await invokeRoute(handler, { method: "POST", path: F26_API_BASE, apiKey: tenantA, body: payload });
    expect(first.res.statusCode).toBe(201);

    const replay = await invokeRoute(handler, { method: "POST", path: F26_API_BASE, apiKey: tenantA, body: payload });
    expect(replay.res.statusCode).toBe(200);
    expect(replay.res.jsonPayload?.replayed).toBe(true);

    const conflict = await invokeRoute(handler, {
      method: "POST",
      path: F26_API_BASE,
      apiKey: tenantA,
      body: { ...payload, bodyText: "Mutated body" },
    });
    expect(conflict.res.statusCode).toBe(409);
  });

  it("enforces optimistic locking (409) and cascading delete with immutable usage ledger", async () => {
    const { db, tenantA, handler } = setupFixture();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F26_API_BASE,
      apiKey: tenantA,
      body: {
        idempotencyKey: "f26-lock-001",
        fromAddress: "ops@example.com",
        toAddress: "dest@example.com",
        subject: "Lock Test",
        bodyText: "Testing optimistic lock",
      },
    });
    const id = String((created.res.jsonPayload?.data as Record<string, unknown> | undefined)?.id);

    const okPatch = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F26_API_BASE}/${id}`,
      apiKey: tenantA,
      body: { expectedVersion: 1, status: "delivered" },
    });
    expect(okPatch.res.statusCode).toBe(200);

    const stalePatch = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F26_API_BASE}/${id}`,
      apiKey: tenantA,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stalePatch.res.statusCode).toBe(409);

    const del = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F26_API_BASE}/${id}`,
      apiKey: tenantA,
    });
    expect(del.res.statusCode).toBe(200);
    expect(getTenantUsageTotal(db, "tenant-alpha", "R15-F26")).toBeGreaterThanOrEqual(1);
  });

  it("enforces tenant isolation (404), rejects spoofed headers (403), and rate-limits (429)", async () => {
    const { tenantA, tenantB, handler } = setupFixture(2);
    const spoofed = await invokeRoute(handler, {
      method: "GET",
      path: `${F26_API_BASE}/health`,
      apiKey: tenantA,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(spoofed.res.statusCode).toBe(403);

    const created = await invokeRoute(handler, {
      method: "POST",
      path: F26_API_BASE,
      apiKey: tenantA,
      body: {
        idempotencyKey: "f26-iso-1",
        fromAddress: "a@example.com",
        toAddress: "b@example.com",
        subject: "Iso",
        bodyText: "Private",
      },
    });
    const id = String((created.res.jsonPayload?.data as Record<string, unknown> | undefined)?.id);

    const crossGet = await invokeRoute(handler, {
      method: "GET",
      path: `${F26_API_BASE}/${id}`,
      apiKey: tenantB,
    });
    expect(crossGet.res.statusCode).toBe(404);

    await invokeRoute(handler, {
      method: "POST",
      path: F26_API_BASE,
      apiKey: tenantA,
      body: {
        idempotencyKey: "f26-iso-2",
        fromAddress: "a@example.com",
        toAddress: "b@example.com",
        subject: "Iso 2",
        bodyText: "Private 2",
      },
    });
    const limited = await invokeRoute(handler, {
      method: "POST",
      path: F26_API_BASE,
      apiKey: tenantA,
      body: {
        idempotencyKey: "f26-iso-3",
        fromAddress: "a@example.com",
        toAddress: "b@example.com",
        subject: "Iso 3",
        bodyText: "Private 3",
      },
    });
    expect(limited.res.statusCode).toBe(429);
  });

  it("returns [SES-2] OWN18_PROVIDER_UNAVAILABLE on degraded relay, supports SSE, audit tamper detection, and alias", async () => {
    const { db, tenantA, handler } = setupFixture();
    const degraded = await invokeRoute(handler, {
      method: "POST",
      path: F26_API_BASE,
      apiKey: tenantA,
      body: {
        idempotencyKey: "f26-deg-1",
        fromAddress: "a@example.com",
        toAddress: "b@example.com",
        subject: "Degraded",
        bodyText: "Fallback drill",
        simulateRelayDegraded: true,
      },
    });
    expect(degraded.res.statusCode).toBe(503);
    expect(String(degraded.res.jsonPayload?.error)).toContain("OWN18");

    const aliasCreated = await invokeRoute(handler, {
      method: "POST",
      path: F26_ALIAS_BASE,
      apiKey: tenantA,
      body: {
        idempotencyKey: "f26-alias-1",
        fromAddress: "a@example.com",
        toAddress: "b@example.com",
        subject: "Alias Route",
        bodyText: "Hello alias",
      },
    });
    expect(aliasCreated.res.statusCode).toBe(201);
    const id = String((aliasCreated.res.jsonPayload?.data as Record<string, unknown> | undefined)?.id);

    const sse = await invokeRoute(handler, {
      method: "GET",
      path: `${F26_ALIAS_BASE}/${id}/stream`,
      apiKey: tenantA,
    });
    expect(sse.res.statusCode).toBe(200);
    expect(sse.res.body).toContain("event: email.delivery");

    const auditOk = await invokeRoute(handler, {
      method: "GET",
      path: `${F26_API_BASE}/audit/verify`,
      apiKey: tenantA,
    });
    expect((auditOk.res.jsonPayload?.data as Record<string, unknown> | undefined)?.valid).toBe(true);

    db.prepare("UPDATE advance_grok_comms_delivery_log_f26 SET status = 'tampered' WHERE id = ?").run(id);
    const auditBad = await invokeRoute(handler, {
      method: "GET",
      path: `${F26_API_BASE}/audit/verify`,
      apiKey: tenantA,
    });
    expect((auditBad.res.jsonPayload?.data as Record<string, unknown> | undefined)?.valid).toBe(false);
  });
});
