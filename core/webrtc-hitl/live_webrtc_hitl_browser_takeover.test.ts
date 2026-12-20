import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  F46_ALIAS_BASE,
  F46_API_BASE,
} from "./live_webrtc_hitl_browser_takeover_schema.ts";
import { createHitlTakeoverRoute } from "../../server/routes/live-webrtc-hitl-browser-takeover.ts";
import { openBatch10Db } from "../../server/prod/batch10-runtime.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import type { RouteContext } from "../../server/routes/pass.ts";

const ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-batch10-f46-hmac-signing-key-9x2v",
  ADVANCE_GROK_API_KEY_PEPPER: "kestrel-batch10-f46-api-key-pepper-7q4w",
};

async function invoke(
  handler: ReturnType<typeof createHitlTakeoverRoute>,
  opts: {
    method: string;
    path: string;
    apiKey?: string;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  },
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = opts.method;
  req.url = opts.path;
  req.headers = {
    ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
    ...opts.extraHeaders,
  };
  const res = new ServerResponse(req);
  let status = 200;
  let text = "";
  let jsonBody: Record<string, unknown> = {};
  res.writeHead = ((code: number) => {
    status = code;
    res.statusCode = code;
    return res;
  }) as typeof res.writeHead;
  res.write = ((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof res.write;
  res.end = ((chunk?: unknown) => {
    if (chunk !== undefined) text += String(chunk);
    return res;
  }) as typeof res.end;

  const ctx: RouteContext = {
    req,
    res,
    url: new URL(`http://127.0.0.1${opts.path}`),
    method: opts.method,
    json: (_r: ServerResponse, code: number, payload: unknown) => {
      status = code;
      jsonBody = payload as Record<string, unknown>;
      text = JSON.stringify(payload);
    },
    readBody: async () => (opts.body !== undefined ? JSON.stringify(opts.body) : ""),
  } as unknown as RouteContext;

  await handler(ctx);
  if (!Object.keys(jsonBody).length && text.startsWith("{")) {
    jsonBody = JSON.parse(text) as Record<string, unknown>;
  }
  return { status, json: jsonBody, text };
}

describe("R15-F46 Live WebRTC HITL Browser Takeover", () => {
  it("attaches takeover under 200ms SLA, signs handback token, and verifies HMAC", async () => {
    const db = openBatch10Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "op-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createHitlTakeoverRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F46_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f46-key-001",
        sessionId: "sess-pay-01",
        operatorId: "op-alice",
        operatorRole: "operator",
        pauseReason: "payment_step",
        webrtcIceServersCount: 3,
        cdpInputMuxEnabled: true,
        idleSecondsElapsed: 12,
        slaTimeoutSeconds: 120,
        simulateAttachLatencyMs: 84,
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    expect(data.status).toBe("attached");
    expect(data.slaTimeoutAlert).toBe(false);
    expect((data.result as Record<string, unknown>).attachSlaMet).toBe(true);

    const verifyOk = await invoke(handler, {
      method: "POST",
      path: `${F46_API_BASE}/handback/verify`,
      apiKey: tenantA.rawKey,
      body: {
        sessionId: "sess-pay-01",
        operatorId: "op-alice",
        handbackTokenHmac: data.handbackTokenHmac,
      },
    });
    expect(verifyOk.status).toBe(200);
    expect(verifyOk.json.valid).toBe(true);

    const verifyBad = await invoke(handler, {
      method: "POST",
      path: `${F46_API_BASE}/handback/verify`,
      apiKey: tenantA.rawKey,
      body: {
        sessionId: "sess-pay-01",
        operatorId: "op-alice",
        handbackTokenHmac: "0".repeat(64),
      },
    });
    expect(verifyBad.status).toBe(401);
  });

  it("enforces operator RBAC and triggers SLA timeout alert on idle human", async () => {
    const db = openBatch10Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "op-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createHitlTakeoverRoute({ db, env: ENV });

    const denied = await invoke(handler, {
      method: "POST",
      path: F46_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f46-rbac-deny",
        sessionId: "sess-02",
        operatorId: "guest-1",
        operatorRole: "viewer",
        pauseReason: "captcha_challenge",
      },
    });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toBe("OPERATOR_RBAC_DENIED");

    const timedOut = await invoke(handler, {
      method: "POST",
      path: F46_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f46-sla-timeout",
        sessionId: "sess-03",
        operatorId: "op-bob",
        operatorRole: "security_lead",
        pauseReason: "sms_mfa",
        idleSecondsElapsed: 180,
        slaTimeoutSeconds: 120,
      },
    });
    expect(timedOut.status).toBe(201);
    const data = timedOut.json.data as Record<string, unknown>;
    expect(data.status).toBe("sla_timeout");
    expect(data.slaTimeoutAlert).toBe(true);
  });

  it("supports idempotency replay (200) and conflict (409)", async () => {
    const db = openBatch10Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "op-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createHitlTakeoverRoute({ db, env: ENV });
    const payload = {
      idempotencyKey: "f46-idem-1",
      sessionId: "sess-idem",
      operatorId: "op-alice",
      operatorRole: "admin",
      pauseReason: "ambiguous_submit",
    };

    const first = await invoke(handler, { method: "POST", path: F46_API_BASE, apiKey: tenantA.rawKey, body: payload });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, { method: "POST", path: F46_API_BASE, apiKey: tenantA.rawKey, body: payload });
    expect(replay.status).toBe(200);
    expect(replay.json.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      path: F46_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...payload, sessionId: "sess-different" },
    });
    expect(conflict.status).toBe(409);
  });

  it("rejects spoofable headers (403) and isolates tenants (404)", async () => {
    const db = openBatch10Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "op-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "op-2",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createHitlTakeoverRoute({ db, env: ENV });

    const spoof = await invoke(handler, {
      method: "GET",
      path: F46_API_BASE,
      apiKey: tenantA.rawKey,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(spoof.status).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      path: F46_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f46-iso-1",
        sessionId: "sess-iso",
        operatorId: "op-alice",
        operatorRole: "operator",
        pauseReason: "edge_case",
      },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;

    const crossGet = await invoke(handler, {
      method: "GET",
      path: `${F46_API_BASE}/${id}`,
      apiKey: tenantB.rawKey,
    });
    expect(crossGet.status).toBe(404);
  });

  it("handles optimistic locking (409), delete, SSE stream, audit chain, and alias route", async () => {
    const db = openBatch10Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "op-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createHitlTakeoverRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F46_ALIAS_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f46-alias-1",
        sessionId: "sess-alias",
        operatorId: "op-alice",
        operatorRole: "operator",
        pauseReason: "payment_step",
      },
    });
    expect(created.status).toBe(201);
    const id = (created.json.data as Record<string, unknown>).id as string;

    const patched = await invoke(handler, {
      method: "PATCH",
      path: `${F46_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "resumed_agent", resumeNotes: "3DS verified" },
    });
    expect(patched.status).toBe(200);
    expect((patched.json.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      path: `${F46_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "aborted" },
    });
    expect(stale.status).toBe(409);

    const stream = await invoke(handler, {
      method: "GET",
      path: `${F46_API_BASE}/${id}/stream`,
      apiKey: tenantA.rawKey,
    });
    expect(stream.status).toBe(200);
    expect(stream.text).toContain("hitl.takeover");

    const audit = await invoke(handler, {
      method: "GET",
      path: `${F46_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect(audit.status).toBe(200);
    expect((audit.json.data as Record<string, unknown>).valid).toBe(true);

    const del = await invoke(handler, {
      method: "DELETE",
      path: `${F46_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
    });
    expect(del.status).toBe(200);
  });

  it("enforces rate limiting (429) and circuit breaker (503)", async () => {
    const db = openBatch10Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "op-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const limited = createHitlTakeoverRoute({ db, env: ENV, rateLimitCapacity: 1 });
    const first = await invoke(limited, {
      method: "POST",
      path: F46_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f46-rl-1",
        sessionId: "sess-rl-1",
        operatorId: "op-alice",
        operatorRole: "operator",
        pauseReason: "payment_step",
      },
    });
    expect(first.status).toBe(201);
    const second = await invoke(limited, {
      method: "POST",
      path: F46_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f46-rl-2",
        sessionId: "sess-rl-2",
        operatorId: "op-alice",
        operatorRole: "operator",
        pauseReason: "payment_step",
      },
    });
    expect(second.status).toBe(429);

    const cbHandler = createHitlTakeoverRoute({ db, env: ENV, rateLimitCapacity: 20 });
    for (let i = 0; i < 5; i++) {
      const fail = await invoke(cbHandler, {
        method: "POST",
        path: F46_API_BASE,
        apiKey: tenantA.rawKey,
        body: {
          idempotencyKey: `f46-cb-${i}`,
          sessionId: `sess-cb-${i}`,
          operatorId: "op-alice",
          operatorRole: "operator",
          pauseReason: "edge_case",
          simulateFailure: true,
        },
      });
      expect(fail.status).toBe(503);
    }
    const open = await invoke(cbHandler, {
      method: "POST",
      path: F46_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f46-cb-open",
        sessionId: "sess-cb-open",
        operatorId: "op-alice",
        operatorRole: "operator",
        pauseReason: "edge_case",
      },
    });
    expect(open.status).toBe(503);
    expect(open.json.error).toBe("WEBRTC_SIGNALING_CIRCUIT_OPEN");
  });
});
