import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch15Db } from "../../../../server/prod/batch15-runtime.ts";
import { createDesktopCompanionRoute } from "../../../../server/routes/desktop-local-headed-browser-companion.ts";
import type { RouteContext } from "../../../../server/routes/pass.ts";
import { provisionApiKey } from "../../../../server/security/tenant-auth-guard.ts";
import { F71_ALIAS_BASE, F71_API_BASE } from "./desktop_local_headed_browser_companion_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-batch15-f71-signing-key-0123456789abcdef",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createDesktopCompanionRoute>,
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

describe("R15-F71 Desktop Local Headed-Browser Companion", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch15Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f71-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f71-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f71-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createDesktopCompanionRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("registers Tauri local CDP companion and seals VPN/SSO token with AES-256-GCM", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F71_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f71-reg-001",
        deviceId: "macbook-corp-01",
        intranetTargetUrl: "https://intranet.acme.local/sap",
        localCdpPort: 9222,
        plannerMode: "local",
        vpnSsoTokenPayload: "corp-sso-raw-token-value-9988",
        focusLockEnabled: true,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    expect(data.status).toBe("connected");
    expect(JSON.stringify(data.payload)).not.toContain("corp-sso-raw-token-value-9988");
    expect(String(data.relayCiphertextB64).length).toBeGreaterThan(24);
  });

  it("engages focus_locked mode on simulated user mouse conflict via /api/v2/r15-f71 alias", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F71_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f71-lock-001",
        deviceId: "win-laptop-02",
        intranetTargetUrl: "https://jira.corp.local/browse/IT-1",
        vpnSsoTokenPayload: "sso-cookie-abc",
        focusLockEnabled: true,
        simulateUserMouseInput: true,
      },
    });
    expect(res.status).toBe(201);
    expect((res.body.data as Record<string, unknown>).status).toBe("focus_locked");
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f71-idem-001",
      deviceId: "linux-ws-03",
      intranetTargetUrl: "https://erp.corp.local",
      vpnSsoTokenPayload: "sso-token-1",
    };
    const first = await invoke(handler, {
      method: "POST",
      url: F71_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F71_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F71_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, deviceId: "other-device-99" },
    });
    expect(conflict.status).toBe(409);
  });

  it("verifies HMAC-SHA256 companion receipt and rejects tampered signature with 401", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F71_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f71-hmac-001",
        deviceId: "mac-04",
        intranetTargetUrl: "https://portal.corp.local",
        vpnSsoTokenPayload: "token-hmac",
      },
    });
    const record = created.body.data as Record<string, unknown>;
    const ok = await invoke(handler, {
      method: "POST",
      url: `${F71_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        deviceId: "mac-04",
        intranetTargetUrl: "https://portal.corp.local",
        companionReceiptHmac: record.companionReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F71_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        deviceId: "mac-04",
        intranetTargetUrl: "https://portal.corp.local",
        companionReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces RBAC (401/403), tenant isolation (404), optimistic lock (409), SSE, health, audit chain, delete, and rate limit (429)", async () => {
    const { handler, tenantA, tenantAReadOnly, tenantB } = setup(3);
    expect((await invoke(handler, { method: "GET", url: F71_API_BASE })).status).toBe(401);
    expect(
      (
        await invoke(handler, {
          method: "POST",
          url: F71_API_BASE,
          headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
          body: {
            idempotencyKey: "f71-ro-1",
            deviceId: "mac-ro",
            intranetTargetUrl: "https://a.local",
            vpnSsoTokenPayload: "tok123",
          },
        })
      ).status,
    ).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      url: F71_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f71-crud-1",
        deviceId: "mac-crud",
        intranetTargetUrl: "https://a.local",
        vpnSsoTokenPayload: "tok123",
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);
    expect(
      (
        await invoke(handler, {
          method: "GET",
          url: `${F71_API_BASE}/${id}`,
          headers: { authorization: `Bearer ${tenantB.rawKey}` },
        })
      ).status,
    ).toBe(404);

    expect(
      (
        await invoke(handler, {
          method: "PATCH",
          url: `${F71_API_BASE}/${id}`,
          headers: { authorization: `Bearer ${tenantA.rawKey}` },
          body: { expectedVersion: 1, status: "disconnected" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await invoke(handler, {
          method: "PATCH",
          url: `${F71_API_BASE}/${id}`,
          headers: { authorization: `Bearer ${tenantA.rawKey}` },
          body: { expectedVersion: 1, status: "connected" },
        })
      ).status,
    ).toBe(409);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F71_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("desktop_companion.registered");

    const health = await invoke(handler, {
      method: "GET",
      url: `${F71_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F71_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);

    expect(
      (
        await invoke(handler, {
          method: "DELETE",
          url: `${F71_API_BASE}/${id}`,
          headers: { authorization: `Bearer ${tenantA.rawKey}` },
        })
      ).status,
    ).toBe(200);

    await invoke(handler, {
      method: "POST",
      url: F71_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f71-rl-2", deviceId: "dev2", intranetTargetUrl: "https://a.local", vpnSsoTokenPayload: "tok123" },
    });
    await invoke(handler, {
      method: "POST",
      url: F71_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f71-rl-3", deviceId: "dev3", intranetTargetUrl: "https://a.local", vpnSsoTokenPayload: "tok123" },
    });
    const rl = await invoke(handler, {
      method: "POST",
      url: F71_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f71-rl-4", deviceId: "dev4", intranetTargetUrl: "https://a.local", vpnSsoTokenPayload: "tok123" },
    });
    expect(rl.status).toBe(429);
  });
});
