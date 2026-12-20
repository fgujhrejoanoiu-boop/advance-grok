import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  F62_ALIAS_BASE,
  F62_API_BASE,
} from "./drop_in_playwright_puppeteer_cdp_cloud_grid_schema.ts";
import { createCdpCloudGridRoute } from "../../server/routes/drop-in-playwright-puppeteer-cdp-cloud-grid.ts";
import { openBatch13Db } from "../../server/prod/batch13-runtime.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import type { RouteContext } from "../../server/routes/pass.ts";

const ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-batch13-f62-hmac-signing-key-7p4m",
};

async function invoke(
  handler: ReturnType<typeof createCdpCloudGridRoute>,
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

  const url = new URL(`http://127.0.0.1${opts.path}`);
  const ctx: RouteContext = {
    req,
    res,
    url,
    method: opts.method,
    path: url.pathname,
    auth: null as unknown as RouteContext["auth"],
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

const SAMPLE_CERT_PEM = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0Z3VS5JJcds3xfn/ygWe",
  "-----END CERTIFICATE-----",
].join("\n");

const BASE_PAYLOAD = {
  idempotencyKey: "f62-session-001",
  clientSdk: "playwright" as const,
  browserEngine: "chromium" as const,
  targetOrigin: "https://app.acme.test",
  mtlsCertPem: SAMPLE_CERT_PEM,
  reconnectPolicy: { maxRetries: 3, backoffMs: 250 },
};

describe("R15-F62 Drop-In Playwright/Puppeteer CDP Cloud Grid", () => {
  it("provisions CDP session with mTLS fingerprint and verifies HMAC receipt", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCdpCloudGridRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: BASE_PAYLOAD,
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    expect(data.status).toBe("provisioned");
    expect(String(data.wssEndpoint)).toContain("wss://grid.advance-grok.internal/cdp/");
    expect(String(data.wssEndpoint)).toContain("?sdk=playwright");
    expect(String(data.mtlsFingerprintSha256)).toHaveLength(64);
    expect(data.reconnectCount).toBe(0);
    expect((data.result as Record<string, unknown>).authMode).toBe("mtls_client_cert");

    const valid = await invoke(handler, {
      method: "POST",
      path: `${F62_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        wssEndpoint: data.wssEndpoint,
        mtlsFingerprintSha256: data.mtlsFingerprintSha256,
        gridReceiptHmac: data.gridReceiptHmac,
      },
    });
    expect(valid.status).toBe(200);
    expect(valid.json.valid).toBe(true);
  });

  it("rejects tampered HMAC receipt with 401", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCdpCloudGridRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...BASE_PAYLOAD, idempotencyKey: "f62-hmac-tamper" },
    });
    const data = created.json.data as Record<string, unknown>;

    const bad = await invoke(handler, {
      method: "POST",
      path: `${F62_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        wssEndpoint: data.wssEndpoint,
        mtlsFingerprintSha256: data.mtlsFingerprintSha256,
        gridReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
    expect(bad.json.valid).toBe(false);
  });

  it("handles transparent WebSocket drop recovery incrementing reconnectCount", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCdpCloudGridRoute({ db, env: ENV });

    const recovered = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        ...BASE_PAYLOAD,
        idempotencyKey: "f62-ws-drop-ok",
        simulateWsDrop: true,
      },
    });
    expect(recovered.status).toBe(201);
    const data = recovered.json.data as Record<string, unknown>;
    expect(Number(data.reconnectCount)).toBeGreaterThan(0);
    expect(data.status).toBe("reconnected");
    expect((data.result as Record<string, unknown>).wsDropRecovered).toBe(true);
    expect(typeof (data.result as Record<string, unknown>).sessionContinuityToken).toBe("string");
  });

  it("rejects incompatible puppeteer + webkit combination (400) and supports alias route", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCdpCloudGridRoute({ db, env: ENV });

    const incompatible = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        ...BASE_PAYLOAD,
        idempotencyKey: "f62-compat-fail",
        clientSdk: "puppeteer",
        browserEngine: "webkit",
      },
    });
    expect(incompatible.status).toBe(400);
    expect(incompatible.json.error).toBe("PROTOCOL_ENGINE_INCOMPATIBLE");

    const aliasCreated = await invoke(handler, {
      method: "POST",
      path: F62_ALIAS_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f62-alias-001",
        clientSdk: "puppeteer",
        browserEngine: "chromium",
        targetOrigin: "https://alias.acme.test",
        reconnectPolicy: { maxRetries: 2, backoffMs: 100 },
      },
    });
    expect(aliasCreated.status).toBe(201);
    const data = aliasCreated.json.data as Record<string, unknown>;
    expect((data.result as Record<string, unknown>).authMode).toBe("api_key_derived");
    const listRes = await invoke(handler, {
      method: "GET",
      path: F62_ALIAS_BASE,
      apiKey: tenantA.rawKey,
    });
    expect(listRes.status).toBe(200);
    expect((listRes.json.data as unknown[]).length).toBe(1);
  });

  it("supports idempotency replay (200) and payload mismatch conflict (409)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCdpCloudGridRoute({ db, env: ENV });
    const payload = { ...BASE_PAYLOAD, idempotencyKey: "f62-idem-1" };

    const first = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.json.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...payload, targetOrigin: "https://different.acme.test" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("enforces optimistic locking (409) on PATCH", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCdpCloudGridRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...BASE_PAYLOAD, idempotencyKey: "f62-opt-1" },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;

    const patchOk = await invoke(handler, {
      method: "PATCH",
      path: `${F62_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "connected", notes: "Playwright attached" },
    });
    expect(patchOk.status).toBe(200);
    expect((patchOk.json.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      path: `${F62_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "closed" },
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe("VERSION_CONFLICT");
  });

  it("isolates tenants (404) and rejects spoofable headers (403)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "grid-2",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCdpCloudGridRoute({ db, env: ENV });

    const spoof = await invoke(handler, {
      method: "GET",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(spoof.status).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...BASE_PAYLOAD, idempotencyKey: "f62-iso-1" },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;

    const cross = await invoke(handler, {
      method: "GET",
      path: `${F62_API_BASE}/${id}`,
      apiKey: tenantB.rawKey,
    });
    expect(cross.status).toBe(404);
  });

  it("rejects unauthenticated requests (401) and read-only writes (403)", async () => {
    const db = openBatch13Db(":memory:");
    const reader = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const handler = createCdpCloudGridRoute({ db, env: ENV });

    const unauth = await invoke(handler, {
      method: "GET",
      path: F62_API_BASE,
    });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: reader.rawKey,
      body: { ...BASE_PAYLOAD, idempotencyKey: "f62-ro-write" },
    });
    expect(forbidden.status).toBe(403);
  });

  it("enforces tenant rate limiting (429)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const limited = createCdpCloudGridRoute({ db, env: ENV, rateLimitCapacity: 1 });

    const first = await invoke(limited, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...BASE_PAYLOAD, idempotencyKey: "f62-rl-1" },
    });
    expect(first.status).toBe(201);

    const second = await invoke(limited, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...BASE_PAYLOAD, idempotencyKey: "f62-rl-2" },
    });
    expect(second.status).toBe(429);
  });

  it("serves SSE stream, verifies audit chain tamper detection, and deletes sessions", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "grid-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCdpCloudGridRoute({ db, env: ENV });

    const health = await invoke(handler, {
      method: "GET",
      path: `${F62_API_BASE}/health`,
      apiKey: tenantA.rawKey,
    });
    expect(health.status).toBe(200);
    expect((health.json.data as Record<string, unknown>).featureId).toBe("R15-F62");

    const created = await invoke(handler, {
      method: "POST",
      path: F62_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...BASE_PAYLOAD, idempotencyKey: "f62-sse-audit" },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;

    const stream = await invoke(handler, {
      method: "GET",
      path: `${F62_API_BASE}/${id}/stream`,
      apiKey: tenantA.rawKey,
    });
    expect(stream.status).toBe(200);
    expect(stream.text).toContain("cdp_grid.session_ready");

    const auditOk = await invoke(handler, {
      method: "GET",
      path: `${F62_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditOk.json.data as Record<string, unknown>).valid).toBe(true);

    db.prepare(`UPDATE advance_grok_cdp_cloud_grid_f62 SET payload_hash = 'tampered' WHERE id = ?`).run(id);
    const auditBad = await invoke(handler, {
      method: "GET",
      path: `${F62_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditBad.json.data as Record<string, unknown>).valid).toBe(false);

    const del = await invoke(handler, {
      method: "DELETE",
      path: `${F62_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
    });
    expect(del.status).toBe(200);

    const afterDel = await invoke(handler, {
      method: "GET",
      path: `${F62_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
    });
    expect(afterDel.status).toBe(404);
  });
});
