import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { getTenantUsageTotal, openBatch8Db } from "../../../../server/prod/batch8-runtime.ts";
import { PASS, type RouteContext } from "../../../../server/routes/pass.ts";
import { createStandaloneDesktopAppRoute } from "../../../../server/routes/standalone-desktop-application.ts";
import { provisionApiKey } from "../../../../server/security/tenant-auth-guard.ts";
import {
  F39_ALIAS_BASE,
  F39_API_BASE,
  F39_FEATURE_ID,
} from "./standalone_desktop_application_schema.ts";
import { DesktopCompanionService } from "./standalone_desktop_application_service.ts";

const TEST_SIGNING_SECRET = "kestrel-f39-desktop-hmac-key-0123456789abcdef";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  bodyText: string;
  bodyJson: () => unknown;
}

async function invokeRoute(
  handler: ReturnType<typeof createStandaloneDesktopAppRoute>,
  input: {
    method: string;
    path: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; res: MockResponse }> {
  const headers: Record<string, string> = {
    ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
    ...input.extraHeaders,
  };

  let statusCode = 200;
  let bodyText = "";
  const respHeaders: Record<string, string> = {};

  const mockRes = {
    statusCode,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string) {
      respHeaders[name.toLowerCase()] = String(value);
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      this.statusCode = code;
      this.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          respHeaders[k.toLowerCase()] = String(v);
        }
      }
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        bodyText += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
  };

  const mockReq = {
    method: input.method,
    url: input.path,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
  };

  const rawBody = input.body !== undefined ? JSON.stringify(input.body) : "";
  const url = new URL(`http://127.0.0.1:8787${input.path}`);

  const ctx: RouteContext = {
    req: mockReq as unknown as IncomingMessage,
    res: mockRes as unknown as ServerResponse,
    url,
    path: url.pathname,
    method: input.method,
    auth: {
      authenticated: false,
      owner: false,
      token: input.apiKey ?? null,
    } as unknown as RouteContext["auth"],
    json(res, status, payload) {
      statusCode = status;
      (res as unknown as typeof mockRes).statusCode = status;
      (res as unknown as typeof mockRes).headersSent = true;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(payload));
    },
    async readBody() {
      return rawBody;
    },
  };

  const out = await handler(ctx);
  return {
    passed: out === PASS,
    res: {
      statusCode,
      headers: respHeaders,
      bodyText,
      bodyJson: () => (bodyText ? (JSON.parse(bodyText) as unknown) : null),
    },
  };
}

function createHarness(options?: { rateLimitCapacity?: number }) {
  const db = openBatch8Db(":memory:");
  const env = { ADVANCE_GROK_SIGNING_SECRET: TEST_SIGNING_SECRET };
  const route = createStandaloneDesktopAppRoute({
    db,
    env,
    rateLimitCapacity: options?.rateLimitCapacity ?? 25,
    rateLimitRefillPerSec: 1,
  });
  const service = new DesktopCompanionService(db, { env });
  const tenantAKey = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["desktop:read", "desktop:write", "desktop:delete"],
  }).rawKey;
  const tenantBKey = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["desktop:read", "desktop:write", "desktop:delete"],
  }).rawKey;
  return { db, route, service, tenantAKey, tenantBKey };
}

describe("R15-F39 Standalone Desktop Application (Tauri 2 Companion)", () => {
  it("returns ok health on canonical and alias paths and PASS for unmatched routes", async () => {
    const { route } = createHarness();
    const health = await invokeRoute(route, { method: "GET", path: `${F39_API_BASE}/health` });
    expect(health.passed).toBe(false);
    expect(health.res.statusCode).toBe(200);
    expect((health.res.bodyJson() as { featureId: string; status: string }).featureId).toBe(F39_FEATURE_ID);

    const aliasHealthz = await invokeRoute(route, { method: "GET", path: `${F39_ALIAS_BASE}/healthz` });
    expect(aliasHealthz.res.statusCode).toBe(200);

    const unmatched = await invokeRoute(route, { method: "GET", path: "/api/v2/unrelated" });
    expect(unmatched.passed).toBe(true);
  });

  it("supports full CRUD lifecycle and persists in SQLite", async () => {
    const { route, tenantAKey } = createHarness();
    const created = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "crud-1",
        platformOs: "macos",
        deviceId: "mbp-m4-01",
        watchedFolders: ["/Users/dev/docs"],
        browserProfileSecret: "cookie-jar-super-secret-value-99",
        appVersion: "2.1.0",
      },
    });
    expect(created.res.statusCode).toBe(201);
    const createdBody = created.res.bodyJson() as {
      profile: { id: string; status: string; capabilities: { keychainBackend: string } };
      replayed: boolean;
    };
    expect(createdBody.replayed).toBe(false);
    expect(createdBody.profile.status).toBe("active");
    expect(createdBody.profile.capabilities.keychainBackend).toBe("apple_keychain");

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F39_API_BASE}/${createdBody.profile.id}`,
      apiKey: tenantAKey,
    });
    expect(fetched.res.statusCode).toBe(200);

    const listed = await invokeRoute(route, {
      method: "GET",
      path: F39_API_BASE,
      apiKey: tenantAKey,
    });
    expect(listed.res.statusCode).toBe(200);
    expect((listed.res.bodyJson() as { count: number }).count).toBe(1);

    const deleted = await invokeRoute(route, {
      method: "DELETE",
      path: `${F39_API_BASE}/${createdBody.profile.id}`,
      apiKey: tenantAKey,
    });
    expect(deleted.res.statusCode).toBe(200);

    const missing = await invokeRoute(route, {
      method: "GET",
      path: `${F39_API_BASE}/${createdBody.profile.id}`,
      apiKey: tenantAKey,
    });
    expect(missing.res.statusCode).toBe(404);
  });

  it("encrypts browserProfileSecret with AES-256-GCM and never persists plaintext", async () => {
    const { db, route, service, tenantAKey } = createHarness();
    const secretValue = "browser-session-cookie-do-not-leak-7741";
    const created = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "vault-enc-1",
        platformOs: "linux",
        deviceId: "thinkpad-arch-01",
        browserProfileSecret: secretValue,
      },
    });
    expect(created.res.statusCode).toBe(201);
    const id = (created.res.bodyJson() as { profile: { id: string } }).profile.id;
    expect(created.res.bodyText.includes(secretValue)).toBe(false);

    const rawRow = db
      .prepare(
        `SELECT payload_json, result_json, vault_ciphertext_b64
         FROM advance_grok_desktop_companion_profiles_f39 WHERE id = ?`,
      )
      .get(id) as { payload_json: string; result_json: string; vault_ciphertext_b64: string };

    expect(rawRow.payload_json.includes(secretValue)).toBe(false);
    expect(rawRow.result_json.includes(secretValue)).toBe(false);
    expect(rawRow.vault_ciphertext_b64.includes(secretValue)).toBe(false);

    const decrypted = service.decryptProfileVaultSecret("tenant-alpha", id);
    expect(decrypted).toBe(secretValue);
  });

  it("verifies signed auto-updater manifest (200 valid, 401 invalid)", async () => {
    const { route, tenantAKey } = createHarness();
    const created = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "upd-1",
        platformOs: "windows",
        deviceId: "win11-ws-01",
        browserProfileSecret: "win-vault-token-1234",
        appVersion: "2.3.4",
      },
    });
    const manifest = (
      created.res.bodyJson() as { updaterManifest: { updaterSignatureHmac: string } }
    ).updaterManifest;

    const okVerify = await invokeRoute(route, {
      method: "POST",
      path: `${F39_API_BASE}/updater/verify`,
      apiKey: tenantAKey,
      body: {
        platformOs: "windows",
        appVersion: "2.3.4",
        updaterSignatureHmac: manifest.updaterSignatureHmac,
      },
    });
    expect(okVerify.res.statusCode).toBe(200);
    expect((okVerify.res.bodyJson() as { valid: boolean }).valid).toBe(true);

    const badVerify = await invokeRoute(route, {
      method: "POST",
      path: `${F39_API_BASE}/updater/verify`,
      apiKey: tenantAKey,
      body: {
        platformOs: "windows",
        appVersion: "2.3.4",
        updaterSignatureHmac: "0".repeat(64),
      },
    });
    expect(badVerify.res.statusCode).toBe(401);
    expect((badVerify.res.bodyJson() as { valid: boolean }).valid).toBe(false);
  });

  it("provisions air-gapped profiles in offline_queued status with local updater channel", async () => {
    const { route, tenantAKey } = createHarness();
    const created = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "airgap-1",
        platformOs: "linux",
        deviceId: "scif-node-01",
        airGappedMode: true,
        browserProfileSecret: "offline-vault-token-001",
      },
    });
    expect(created.res.statusCode).toBe(201);
    const data = created.res.bodyJson() as {
      profile: {
        status: string;
        airGappedMode: boolean;
        capabilities: { updaterChannel: string; keychainBackend: string };
        offlineReconciliation: { mode: string };
      };
    };
    expect(data.profile.airGappedMode).toBe(true);
    expect(data.profile.status).toBe("offline_queued");
    expect(data.profile.capabilities.updaterChannel).toBe("airgapped-local");
    expect(data.profile.capabilities.keychainBackend).toBe("freedesktop_libsecret");
    expect(data.profile.offlineReconciliation.mode).toBe("air_gapped_local_only");
  });

  it("enforces optimistic locking on kill-switch status PATCH (200 then 409 on stale version)", async () => {
    const { route, tenantAKey } = createHarness();
    const created = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "lock-1",
        platformOs: "macos",
        deviceId: "imac-01",
        browserProfileSecret: "mac-vault-token-99",
      },
    });
    const id = (created.res.bodyJson() as { profile: { id: string } }).profile.id;

    const updated = await invokeRoute(route, {
      method: "PATCH",
      path: `${F39_API_BASE}/${id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, status: "kill_switched" },
    });
    expect(updated.res.statusCode).toBe(200);
    expect((updated.res.bodyJson() as { status: string; version: number }).status).toBe("kill_switched");
    expect((updated.res.bodyJson() as { version: number }).version).toBe(2);

    const stale = await invokeRoute(route, {
      method: "PATCH",
      path: `${F39_API_BASE}/${id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, status: "active" },
    });
    expect(stale.res.statusCode).toBe(409);
  });

  it("replays identical idempotency keys (200) and rejects mismatched payloads (409)", async () => {
    const { route, tenantAKey } = createHarness();
    const payload = {
      idempotencyKey: "idem-key-1",
      platformOs: "macos",
      deviceId: "mbp-01",
      browserProfileSecret: "idem-secret-1234",
    };
    const first = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(first.res.statusCode).toBe(201);

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(replay.res.statusCode).toBe(200);
    expect((replay.res.bodyJson() as { replayed: boolean }).replayed).toBe(true);

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: { ...payload, deviceId: "different-device" },
    });
    expect(conflict.res.statusCode).toBe(409);
  });

  it("prevents cross-tenant IDOR access (404)", async () => {
    const { route, tenantAKey, tenantBKey } = createHarness();
    const created = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idor-1",
        platformOs: "windows",
        deviceId: "alpha-win-01",
        browserProfileSecret: "alpha-secret-1234",
      },
    });
    const id = (created.res.bodyJson() as { profile: { id: string } }).profile.id;

    const getOther = await invokeRoute(route, {
      method: "GET",
      path: `${F39_API_BASE}/${id}`,
      apiKey: tenantBKey,
    });
    expect(getOther.res.statusCode).toBe(404);

    const delOther = await invokeRoute(route, {
      method: "DELETE",
      path: `${F39_API_BASE}/${id}`,
      apiKey: tenantBKey,
    });
    expect(delOther.res.statusCode).toBe(404);
  });

  it("rejects spoofed x-tenant-id identity headers with 403", async () => {
    const { route, tenantAKey } = createHarness();
    const res = await invokeRoute(route, {
      method: "GET",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      extraHeaders: { "x-tenant-id": "spoofed-tenant" },
    });
    expect(res.res.statusCode).toBe(403);
  });

  it("enforces per-tenant token bucket rate limiting (429)", async () => {
    const { route, tenantAKey } = createHarness({ rateLimitCapacity: 2 });
    const r1 = await invokeRoute(route, { method: "GET", path: F39_API_BASE, apiKey: tenantAKey });
    const r2 = await invokeRoute(route, { method: "GET", path: F39_API_BASE, apiKey: tenantAKey });
    const r3 = await invokeRoute(route, { method: "GET", path: F39_API_BASE, apiKey: tenantAKey });
    expect(r1.res.statusCode).toBe(200);
    expect(r2.res.statusCode).toBe(200);
    expect(r3.res.statusCode).toBe(429);
  });

  it("returns SES-2 503 envelope when updater is degraded", async () => {
    const { route, tenantAKey } = createHarness();
    const res = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "degraded-1",
        platformOs: "macos",
        deviceId: "mbp-degraded",
        browserProfileSecret: "secret-degraded-1",
        simulateUpdaterDegraded: true,
      },
    });
    expect(res.res.statusCode).toBe(503);
    const body = res.res.bodyJson() as {
      code: string;
      retryable: boolean;
      degraded_fallback_used: boolean;
    };
    expect(body.code).toBe("F39_UPDATER_PROVIDER_UNAVAILABLE");
    expect(body.retryable).toBe(true);
    expect(body.degraded_fallback_used).toBe(true);
  });

  it("streams SSE lifecycle frames for a profile", async () => {
    const { route, tenantAKey } = createHarness();
    const created = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "sse-1",
        platformOs: "macos",
        deviceId: "mbp-sse",
        browserProfileSecret: "secret-sse-1234",
      },
    });
    const id = (created.res.bodyJson() as { profile: { id: string } }).profile.id;

    const stream = await invokeRoute(route, {
      method: "GET",
      path: `${F39_API_BASE}/${id}/stream`,
      apiKey: tenantAKey,
    });
    expect(stream.res.statusCode).toBe(200);
    expect(stream.res.headers["content-type"]).toContain("text/event-stream");
    expect(stream.res.bodyText).toContain("event: companion.connected");
    expect(stream.res.bodyText).toContain("event: companion.complete");
  });

  it("verifies SHA-256 audit chain integrity and keeps immutable usage ledger after DELETE", async () => {
    const { db, route, tenantAKey } = createHarness();
    const first = await invokeRoute(route, {
      method: "POST",
      path: F39_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "audit-1",
        platformOs: "macos",
        deviceId: "mac-a1",
        browserProfileSecret: "audit-secret-1",
      },
    });
    const second = await invokeRoute(route, {
      method: "POST",
      path: F39_ALIAS_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "audit-2",
        platformOs: "linux",
        deviceId: "lin-a2",
        browserProfileSecret: "audit-secret-2",
      },
    });
    expect(first.res.statusCode).toBe(201);
    expect(second.res.statusCode).toBe(201);

    const audit = await invokeRoute(route, {
      method: "GET",
      path: `${F39_ALIAS_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(audit.res.statusCode).toBe(200);
    const auditBody = audit.res.bodyJson() as { valid: boolean; recordCount: number };
    expect(auditBody.valid).toBe(true);
    expect(auditBody.recordCount).toBe(2);

    const firstId = (first.res.bodyJson() as { profile: { id: string } }).profile.id;
    const del = await invokeRoute(route, {
      method: "DELETE",
      path: `${F39_ALIAS_BASE}/${firstId}`,
      apiKey: tenantAKey,
    });
    expect(del.res.statusCode).toBe(200);
    expect(getTenantUsageTotal(db, "tenant-alpha", F39_FEATURE_ID)).toBe(2);
  });
});
