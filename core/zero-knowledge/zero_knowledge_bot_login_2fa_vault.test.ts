import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch1Db,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch1-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createZeroKnowledgeVaultRoute } from "../../server/routes/zero-knowledge-bot-login-2fa-vault.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F03_ALIAS_BASE,
  F03_API_BASE,
  F03_FEATURE_ID,
  type VaultEntryRecord,
} from "./zero_knowledge_bot_login_2fa_vault_schema.ts";

const VALID_VAULT_SECRET = "vault-master-key-9f4e2a8c7b1d6e0f3a5c8b2e4d7f9a1c";

interface TestResponse {
  passed: boolean;
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<TestResponse> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : "";
  const reqStream = Readable.from(payload.length > 0 ? [Buffer.from(payload, "utf8")] : []);
  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  const req = Object.assign(reqStream, {
    headers: lowerHeaders,
    method: options.method,
    url: options.path,
  }) as unknown as IncomingMessage;

  let status = 0;
  const responseHeaders: Record<string, string> = {};
  let rawBody = "";
  let ended = false;

  const res = {
    get headersSent() {
      return ended;
    },
    get writableEnded() {
      return ended;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    writeHead(code: number, headers?: Record<string, string>) {
      status = code;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          responseHeaders[k.toLowerCase()] = v;
        }
      }
    },
    end(chunk?: string) {
      if (chunk) rawBody += chunk;
      ended = true;
    },
  } as unknown as ServerResponse;

  const jsonHelper: RouteContext["json"] = (targetRes, code, data) => {
    status = code;
    targetRes.setHeader("content-type", "application/json");
    rawBody = JSON.stringify(data);
    ended = true;
  };

  const readBodyHelper: RouteContext["readBody"] = async () => {
    if (options.body === undefined) return {};
    return options.body;
  };

  const ctx: RouteContext = {
    req,
    res,
    url: new URL(`http://127.0.0.1${options.path}`),
    path: options.path,
    method: options.method,
    auth: { kind: "loopback", scopes: [] },
    json: jsonHelper,
    readBody: readBodyHelper,
  };

  const out = await handler(ctx);
  const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
  return {
    passed: out === PASS,
    status,
    headers: responseHeaders,
    body: parsedBody,
  };
}

function setupTestHarness(options?: {
  env?: Record<string, string | undefined>;
  rateLimiter?: TenantTokenBucketLimiter;
}) {
  const db = openBatch1Db(":memory:");
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant_alpha",
    actorId: "bot_alpha",
    roles: ["operator"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant_beta",
    actorId: "bot_beta",
    roles: ["operator"],
    permissions: ["r15:read", "r15:write"],
  });
  const readOnlyKey = provisionApiKey(db, {
    tenantId: "tenant_alpha",
    actorId: "auditor_alpha",
    roles: ["member"],
    permissions: ["r15:read"],
  });
  const route = createZeroKnowledgeVaultRoute({
    db,
    env: options?.env ?? { ADVANCE_GROK_VAULT_SECRET: VALID_VAULT_SECRET },
    rateLimiter: options?.rateLimiter,
  });
  return { db, route, tenantA, tenantB, readOnlyKey };
}

describe("R15-F03 Zero-Knowledge Bot Login & 2FA Vault", () => {
  it("encrypts secrets with AES-256-GCM in SQLite and never exposes plaintext in DB payload_json or API responses", async () => {
    const { db, route, tenantA } = setupTestHarness();
    const secretPassword = "Sup3r-S3cr3t-Bot-Login-Password!#2026";
    const totpSeed = "JBSWY3DPEHPK3PXP-TOTP-SEED";

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-create-001",
        siteDomain: "portal.example.com",
        username: "automation-bot@example.com",
        secretPayload: secretPassword,
        totpSeed,
        lamportClock: 1,
      },
    });

    expect(createRes.passed).toBe(false);
    expect(createRes.status).toBe(201);
    expect(createRes.body.replayed).toBe(false);

    const serializedResponse = JSON.stringify(createRes.body);
    expect(serializedResponse).not.toContain(secretPassword);
    expect(serializedResponse).not.toContain(totpSeed);

    const entry = createRes.body.entry as Record<string, unknown>;
    expect(entry.siteDomain).toBe("portal.example.com");
    expect(entry.username).toBe("automation-bot@example.com");
    expect(entry.hasTotp).toBe(true);
    expect(entry.version).toBe(1);
    expect(entry.lamportClock).toBe(1);

    const dbRow = db
      .prepare("SELECT * FROM advance_grok_core_f03_state_f03 WHERE id = ?")
      .get(String(entry.id)) as VaultEntryRecord | undefined;
    expect(dbRow).toBeDefined();
    expect(dbRow?.payload_json).not.toContain(secretPassword);
    expect(dbRow?.payload_json).not.toContain(totpSeed);
    expect(dbRow?.encrypted_blob_json).not.toContain(secretPassword);
    expect(dbRow?.encrypted_blob_json).not.toContain(totpSeed);

    const envelope = JSON.parse(dbRow?.encrypted_blob_json ?? "{}") as Record<string, unknown>;
    expect(envelope.alg).toBe("aes-256-gcm");
    expect(typeof envelope.ivHex).toBe("string");
    expect(typeof envelope.tagHex).toBe("string");
    expect(typeof envelope.ciphertextHex).toBe("string");
  });

  it("generates deterministic ephemeral 6-digit RFC 6238 HMAC-SHA256 TOTP codes without leaking totpSeed", async () => {
    const { route, tenantA } = setupTestHarness();
    const totpSeed = "KESTREL-2FA-SEED-9876543210";

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-totp-001",
        siteDomain: "bank.example.com",
        username: "bot-finance",
        secretPayload: "pw-1234567890",
        totpSeed,
      },
    });
    const entryId = String((createRes.body.entry as Record<string, unknown>).id);

    const totp1 = await invokeRoute(route, {
      method: "POST",
      path: `${F03_API_BASE}/totp`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { entryId, timestampMs: 1_700_000_010_000 },
    });
    const totp2 = await invokeRoute(route, {
      method: "POST",
      path: `${F03_API_BASE}/totp`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { entryId, timestampMs: 1_700_000_015_000 },
    });
    const totpNextWindow = await invokeRoute(route, {
      method: "POST",
      path: `${F03_API_BASE}/totp`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { entryId, timestampMs: 1_700_000_050_000 },
    });

    expect(totp1.status).toBe(200);
    const code1 = String((totp1.body.totp as Record<string, unknown>).code);
    const code2 = String((totp2.body.totp as Record<string, unknown>).code);
    const codeNext = String((totpNextWindow.body.totp as Record<string, unknown>).code);

    expect(code1).toMatch(/^\d{6}$/);
    expect(code1).toBe(code2);
    expect(codeNext).toMatch(/^\d{6}$/);
    expect(codeNext).not.toBe(code1);
    expect(JSON.stringify(totp1.body)).not.toContain(totpSeed);
  });

  it("rejects TOTP generation with 400 when entry has no TOTP seed and 409 when revoked", async () => {
    const { route, tenantA } = setupTestHarness();

    const noTotpRes = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-no-totp-001",
        siteDomain: "no2fa.example.com",
        username: "bot-no2fa",
        secretPayload: "password-without-totp",
      },
    });
    const noTotpId = String((noTotpRes.body.entry as Record<string, unknown>).id);

    const missingTotp = await invokeRoute(route, {
      method: "POST",
      path: `${F03_API_BASE}/totp`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { entryId: noTotpId },
    });
    expect(missingTotp.status).toBe(400);
    expect(missingTotp.body.code).toBe("TOTP_NOT_CONFIGURED");

    const withTotpRes = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-revoke-001",
        siteDomain: "revoke.example.com",
        username: "bot-revoke",
        secretPayload: "password-to-revoke",
        totpSeed: "REVOKABLE-SEED-123456",
      },
    });
    const revokableId = String((withTotpRes.body.entry as Record<string, unknown>).id);

    const revokePatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F03_API_BASE}/${revokableId}`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { expectedVersion: 1, lamportClock: 2, status: "revoked" },
    });
    expect(revokePatch.status).toBe(200);

    const revokedTotp = await invokeRoute(route, {
      method: "POST",
      path: `${F03_API_BASE}/totp`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { entryId: revokableId },
    });
    expect(revokedTotp.status).toBe(409);
    expect(revokedTotp.body.code).toBe("VAULT_ENTRY_REVOKED");
  });

  it("enforces monotonic Lamport clocks and optimistic locking with 409 conflicts", async () => {
    const { route, tenantA } = setupTestHarness();

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-lock-001",
        siteDomain: "erp.example.com",
        username: "erp-bot",
        secretPayload: "initial-secret-v1",
        lamportClock: 5,
      },
    });
    const entryId = String((createRes.body.entry as Record<string, unknown>).id);

    const regressiveLamport = await invokeRoute(route, {
      method: "PATCH",
      path: `${F03_API_BASE}/${entryId}`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { expectedVersion: 1, lamportClock: 5, secretPayload: "rotated-secret-v2" },
    });
    expect(regressiveLamport.status).toBe(409);
    expect(regressiveLamport.body.code).toBe("LAMPORT_CLOCK_REGRESSION");

    const validUpdate = await invokeRoute(route, {
      method: "PATCH",
      path: `${F03_API_BASE}/${entryId}`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { expectedVersion: 1, lamportClock: 6, secretPayload: "rotated-secret-v2" },
    });
    expect(validUpdate.status).toBe(200);
    expect((validUpdate.body.entry as Record<string, unknown>).version).toBe(2);
    expect((validUpdate.body.entry as Record<string, unknown>).status).toBe("rotated");
    expect((validUpdate.body.entry as Record<string, unknown>).lamportClock).toBe(6);

    const staleVersion = await invokeRoute(route, {
      method: "PATCH",
      path: `${F03_API_BASE}/${entryId}`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { expectedVersion: 1, lamportClock: 7, status: "active" },
    });
    expect(staleVersion.status).toBe(409);
    expect(staleVersion.body.code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("re-encrypts rotated secrets with a fresh IV while preserving TOTP generation", async () => {
    const { db, route, tenantA } = setupTestHarness();
    const newSecret = "Brand-New-Rotated-Secret-!999";

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-rotate-001",
        siteDomain: "crm.example.com",
        username: "crm-bot",
        secretPayload: "Old-Secret-!111",
        totpSeed: "PRESERVED-TOTP-SEED-7777",
        lamportClock: 1,
      },
    });
    const entryId = String((createRes.body.entry as Record<string, unknown>).id);
    const beforeRow = db
      .prepare("SELECT encrypted_blob_json FROM advance_grok_core_f03_state_f03 WHERE id = ?")
      .get(entryId) as { encrypted_blob_json: string };

    const rotateRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F03_API_BASE}/${entryId}`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { expectedVersion: 1, lamportClock: 2, secretPayload: newSecret },
    });
    expect(rotateRes.status).toBe(200);
    expect(JSON.stringify(rotateRes.body)).not.toContain(newSecret);

    const afterRow = db
      .prepare("SELECT encrypted_blob_json FROM advance_grok_core_f03_state_f03 WHERE id = ?")
      .get(entryId) as { encrypted_blob_json: string };
    expect(afterRow.encrypted_blob_json).not.toBe(beforeRow.encrypted_blob_json);
    expect(afterRow.encrypted_blob_json).not.toContain(newSecret);

    const totpRes = await invokeRoute(route, {
      method: "POST",
      path: `${F03_API_BASE}/totp`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { entryId, timestampMs: 1_700_000_100_000 },
    });
    expect(totpRes.status).toBe(200);
    expect(String((totpRes.body.totp as Record<string, unknown>).code)).toMatch(/^\d{6}$/);
  });

  it("fails closed when ADVANCE_GROK_VAULT_SECRET is missing or insecure", async () => {
    const { route, tenantA } = setupTestHarness({ env: {} });

    const healthRes = await invokeRoute(route, {
      method: "GET",
      path: `${F03_API_BASE}/health`,
      headers: { "x-api-key": tenantA.rawKey },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.ok).toBe(false);
    expect(healthRes.body.vaultKeyConfigured).toBe(false);

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-missing-key-001",
        siteDomain: "secure.example.com",
        username: "bot-secure",
        secretPayload: "must-not-persist-without-key",
      },
    });
    expect(createRes.status).toBe(500);
    expect(createRes.body.code).toBe("VAULT_SECRET_UNAVAILABLE");
  });

  it("handles idempotency replay with 200 and payload mismatch with 409", async () => {
    const { route, tenantA } = setupTestHarness();
    const basePayload = {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "vault-idem-001",
      siteDomain: "billing.example.com",
      username: "billing-bot",
      secretPayload: "same-secret-value",
      lamportClock: 1,
    };

    const first = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: basePayload,
    });
    expect(first.status).toBe(201);
    expect(first.body.replayed).toBe(false);

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: basePayload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect((replay.body.entry as Record<string, unknown>).id).toBe(
      (first.body.entry as Record<string, unknown>).id,
    );

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: { ...basePayload, secretPayload: "different-secret-value" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("prevents cross-tenant IDOR across GET, PATCH, POST /totp, DELETE, and LIST", async () => {
    const { route, tenantA, tenantB } = setupTestHarness();

    const createdA = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-idor-001",
        siteDomain: "internal.alpha.com",
        username: "alpha-admin",
        secretPayload: "alpha-secret",
        totpSeed: "ALPHA-TOTP-SEED-9999",
      },
    });
    const entryId = String((createdA.body.entry as Record<string, unknown>).id);

    const listB = await invokeRoute(route, {
      method: "GET",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantB.rawKey },
    });
    expect(listB.status).toBe(200);
    expect(listB.body.entries).toEqual([]);

    const getB = await invokeRoute(route, {
      method: "GET",
      path: `${F03_API_BASE}/${entryId}`,
      headers: { "x-api-key": tenantB.rawKey },
    });
    expect(getB.status).toBe(404);

    const totpB = await invokeRoute(route, {
      method: "POST",
      path: `${F03_API_BASE}/totp`,
      headers: { "x-api-key": tenantB.rawKey },
      body: { entryId },
    });
    expect(totpB.status).toBe(404);

    const patchB = await invokeRoute(route, {
      method: "PATCH",
      path: `${F03_API_BASE}/${entryId}`,
      headers: { "x-api-key": tenantB.rawKey },
      body: { expectedVersion: 1, lamportClock: 2, status: "revoked" },
    });
    expect(patchB.status).toBe(404);

    const deleteB = await invokeRoute(route, {
      method: "DELETE",
      path: `${F03_API_BASE}/${entryId}`,
      headers: { "x-api-key": tenantB.rawKey },
    });
    expect(deleteB.status).toBe(404);
  });

  it("rejects spoofed identity headers with 403", async () => {
    const { route, tenantA } = setupTestHarness();

    const spoofed = await invokeRoute(route, {
      method: "GET",
      path: F03_API_BASE,
      headers: {
        "x-api-key": tenantA.rawKey,
        "x-tenant-id": "tenant_beta",
      },
    });
    expect(spoofed.status).toBe(403);
    expect(spoofed.body.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("enforces RBAC permissions (r15:read vs r15:write)", async () => {
    const { route, readOnlyKey } = setupTestHarness();

    const readOk = await invokeRoute(route, {
      method: "GET",
      path: `${F03_API_BASE}/health`,
      headers: { "x-api-key": readOnlyKey.rawKey },
    });
    expect(readOk.status).toBe(200);

    const writeDenied = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": readOnlyKey.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-rbac-001",
        siteDomain: "rbac.example.com",
        username: "auditor",
        secretPayload: "denied-write",
      },
    });
    expect(writeDenied.status).toBe(403);
    expect(writeDenied.body.code).toBe("FORBIDDEN_PERMISSION");
  });

  it("enforces tenant rate limiting with 429 and Retry-After header", async () => {
    const { route, tenantA } = setupTestHarness({
      rateLimiter: new TenantTokenBucketLimiter(2, 0.01),
    });

    const r1 = await invokeRoute(route, {
      method: "GET",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
    });
    const r2 = await invokeRoute(route, {
      method: "GET",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
    });
    const r3 = await invokeRoute(route, {
      method: "GET",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
    });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.body.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(r3.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("keeps the usage ledger immutable after deleting a vault entry", async () => {
    const { db, route, tenantA } = setupTestHarness();

    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-delete-001",
        siteDomain: "ephemeral.example.com",
        username: "temp-bot",
        secretPayload: "temporary-secret",
      },
    });
    const entryId = String((createRes.body.entry as Record<string, unknown>).id);
    const usageBeforeDelete = getTenantUsageTotal(db, tenantA.tenantId, F03_FEATURE_ID);
    expect(usageBeforeDelete).toBe(1);

    const deleteRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F03_API_BASE}/${entryId}`,
      headers: { "x-api-key": tenantA.rawKey },
    });
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.deleted).toBe(true);

    const usageAfterDelete = getTenantUsageTotal(db, tenantA.tenantId, F03_FEATURE_ID);
    expect(usageAfterDelete).toBe(2);

    const getDeleted = await invokeRoute(route, {
      method: "GET",
      path: `${F03_API_BASE}/${entryId}`,
      headers: { "x-api-key": tenantA.rawKey },
    });
    expect(getDeleted.status).toBe(404);
  });

  it("supports the /api/v2/r15-f03 alias across all endpoints and returns PASS for unmatched routes", async () => {
    const { route, tenantA } = setupTestHarness();

    const health = await invokeRoute(route, {
      method: "GET",
      path: `${F03_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantA.rawKey },
    });
    expect(health.status).toBe(200);
    expect(health.body.featureId).toBe(F03_FEATURE_ID);

    const created = await invokeRoute(route, {
      method: "POST",
      path: F03_ALIAS_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "vault-alias-001",
        siteDomain: "alias.example.com",
        username: "alias-bot",
        secretPayload: "alias-secret",
        totpSeed: "ALIAS-TOTP-SEED-1234",
      },
    });
    expect(created.status).toBe(201);
    const entryId = String((created.body.entry as Record<string, unknown>).id);

    const fetched = await invokeRoute(route, {
      method: "GET",
      path: `${F03_ALIAS_BASE}/${entryId}`,
      headers: { "x-api-key": tenantA.rawKey },
    });
    expect(fetched.status).toBe(200);

    const totp = await invokeRoute(route, {
      method: "POST",
      path: `${F03_ALIAS_BASE}/totp`,
      headers: { "x-api-key": tenantA.rawKey },
      body: { entryId },
    });
    expect(totp.status).toBe(200);

    const unmatchedPath = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated",
      headers: { "x-api-key": tenantA.rawKey },
    });
    expect(unmatchedPath.passed).toBe(true);

    const unmatchedMethod = await invokeRoute(route, {
      method: "PUT",
      path: F03_ALIAS_BASE,
      headers: { "x-api-key": tenantA.rawKey },
    });
    expect(unmatchedMethod.passed).toBe(true);
  });

  it("returns 400 validation error on malformed create payloads", async () => {
    const { route, tenantA } = setupTestHarness();

    const invalid = await invokeRoute(route, {
      method: "POST",
      path: F03_API_BASE,
      headers: { "x-api-key": tenantA.rawKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "ab",
        siteDomain: "x",
        username: "",
        secretPayload: "",
      },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("VALIDATION_ERROR");
  });
});
