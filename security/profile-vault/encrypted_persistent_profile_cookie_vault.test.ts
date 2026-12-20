import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  openBatch11Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch11-runtime.ts";
import {
  createProfileCookieVaultRoute,
  F52_ALIAS_BASE,
  F52_API_BASE,
  type ProfileCookieVaultRouteOptions,
} from "../../server/routes/encrypted-persistent-profile-cookie-vault.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  decryptProfileVaultPayload,
  EncryptedProfileCookieVaultAdapter,
} from "./encrypted_persistent_profile_cookie_vault_adapter.ts";
import {
  F52_TABLE_NAME,
  type ProfileVaultRow,
} from "./encrypted_persistent_profile_cookie_vault_schema.ts";

const TEST_SIGNING_SECRET = "kestrel-batch11-f52-signing-secret-91a2";

interface MockResponse {
  status: number;
  body: Record<string, unknown>;
  headers: Map<string, string>;
}

async function invokeRoute(
  handler: ReturnType<typeof createProfileCookieVaultRoute>,
  input: {
    method: string;
    path: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    body?: unknown;
  },
): Promise<MockResponse> {
  const url = new URL(`http://127.0.0.1:8787${input.path}`);
  const headers: Record<string, string> = {};
  if (input.apiKey) {
    headers.authorization = `Bearer ${input.apiKey}`;
  }
  if (input.extraHeaders) {
    for (const [k, v] of Object.entries(input.extraHeaders)) {
      headers[k.toLowerCase()] = v;
    }
  }

  const responseState: MockResponse = {
    status: 0,
    body: {},
    headers: new Map<string, string>(),
  };

  const req = {
    method: input.method,
    url: input.path,
    headers,
    socket: { remoteAddress: "203.0.113.10" },
  } as unknown as IncomingMessage;

  const res = {
    statusCode: 200,
    setHeader(name: string, value: string) {
      responseState.headers.set(name.toLowerCase(), String(value));
    },
    getHeader(name: string) {
      return responseState.headers.get(name.toLowerCase());
    },
    end() {
      // no-op
    },
  } as unknown as ServerResponse;

  const ctx = {
    req,
    res,
    url,
    method: input.method,
    path: url.pathname,
    auth: null as unknown as RouteContext["auth"],
    json(_r: ServerResponse, status: number, payload: unknown) {
      responseState.status = status;
      responseState.body = (payload ?? {}) as Record<string, unknown>;
    },
    async readBody() {
      return input.body ?? {};
    },
  } as unknown as RouteContext;

  await handler(ctx);
  return responseState;
}

function setupHarness(overrides?: Partial<ProfileCookieVaultRouteOptions>) {
  const db = openBatch11Db(":memory:");
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });

  const handler = createProfileCookieVaultRoute({
    db,
    signingSecret: TEST_SIGNING_SECRET,
    adapter: overrides?.adapter,
    circuitBreaker: overrides?.circuitBreaker,
    rateLimiter: overrides?.rateLimiter,
    spanBuffer: overrides?.spanBuffer,
  });

  return { db, tenantA, tenantB, handler };
}

function sampleCreatePayload(idempotencyKey = "idem-f52-001") {
  return {
    idempotencyKey,
    profileKey: "erp-session-prod",
    kmsKeyId: "kms-tenant-key-1",
    originDomain: "erp.example.com",
    cookies: [
      {
        name: "SESSION_ID",
        value: "SUPER_SECRET_COOKIE_VALUE_XYZ_987",
        domain: "erp.example.com",
        path: "/",
        expiresAt: "2099-01-01T00:00:00.000Z",
        lastRefreshedAt: "2026-12-19T10:00:00.000Z",
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ],
    localStorage: {
      auth_token: "JWT_SECRET_TOKEN_NEVER_LEAK_456",
    },
    metadata: {
      workspace: "finance",
      apiToken: "SHOULD_BE_REDACTED_INLINE",
    },
    nowIso: "2026-12-19T12:00:00.000Z",
  };
}

describe("R15-F52 Encrypted Persistent Profile & Cookie Vault", () => {
  it("encrypts cookies with AES-256-GCM, meets <300ms hydrate SLA, and leaks zero raw cookies in DB", async () => {
    const { db, tenantA, handler } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-encrypt-01"),
    });

    expect(createRes.status).toBe(201);
    const record = createRes.body.record as Record<string, unknown>;
    const recordId = String(record.id);
    expect(record.status).toBe("active");
    expect(record.reauthHookTriggered).toBe(false);
    expect(record.hydrateSlaMet).toBe(true);
    expect(Number(record.hydrateLatencyMs)).toBeLessThan(300);

    const dbRow = db
      .prepare(`SELECT * FROM ${F52_TABLE_NAME} WHERE id = ?`)
      .get(recordId) as unknown as ProfileVaultRow;

    expect(dbRow.payload_json).not.toContain("SUPER_SECRET_COOKIE_VALUE_XYZ_987");
    expect(dbRow.result_json).not.toContain("SUPER_SECRET_COOKIE_VALUE_XYZ_987");
    expect(dbRow.vault_ciphertext_b64).not.toContain("SUPER_SECRET_COOKIE_VALUE_XYZ_987");
    expect(dbRow.payload_json).not.toContain("JWT_SECRET_TOKEN_NEVER_LEAK_456");
    expect(dbRow.payload_json).not.toContain("SHOULD_BE_REDACTED_INLINE");
    expect(dbRow.payload_json).toContain("[REDACTED]");

    const hydrateRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F52_API_BASE}/${recordId}/hydrate`,
      apiKey: tenantA.rawKey,
      body: { nowIso: "2026-12-19T12:00:00.000Z" },
    });

    expect(hydrateRes.status).toBe(200);
    expect(hydrateRes.body.hydrateSlaMet).toBe(true);
    const cookies = hydrateRes.body.cookies as Array<{ name: string; value: string }>;
    expect(cookies[0].value).toBe("SUPER_SECRET_COOKIE_VALUE_XYZ_987");
  });

  it("enforces tenant-isolated KMS key derivation so another tenant cannot decrypt ciphertext", async () => {
    const { db, tenantA, handler } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-kms-iso-01"),
    });
    const record = createRes.body.record as Record<string, unknown>;
    const dbRow = db
      .prepare(`SELECT * FROM ${F52_TABLE_NAME} WHERE id = ?`)
      .get(String(record.id)) as unknown as ProfileVaultRow;

    expect(() =>
      decryptProfileVaultPayload(
        TEST_SIGNING_SECRET,
        "tenant-beta",
        dbRow.kms_key_id,
        dbRow.vault_ciphertext_b64,
      ),
    ).toThrow();
  });

  it("detects stale cookies and triggers reauth_hook_triggered with status reauth_required", async () => {
    const { tenantA, handler } = setupHarness();
    const stalePayload = sampleCreatePayload("idem-stale-01");
    stalePayload.cookies[0].expiresAt = "2025-01-01T00:00:00.000Z";

    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: stalePayload,
    });

    expect(createRes.status).toBe(201);
    const record = createRes.body.record as Record<string, unknown>;
    expect(record.reauthHookTriggered).toBe(true);
    expect(record.status).toBe("reauth_required");
    const result = record.result as { staleCookieNames: string[] };
    expect(result.staleCookieNames).toContain("SESSION_ID");
  });

  it("verifies HMAC-SHA256 receipts with 200 on valid signature and 401 on tampered signature", async () => {
    const { tenantA, handler } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-receipt-01"),
    });
    const record = createRes.body.record as Record<string, unknown>;
    const recordId = String(record.id);
    const validHmac = String(record.profileReceiptHmac);

    const okRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F52_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: { recordId, receiptHmac: validHmac },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.valid).toBe(true);

    const badRes = await invokeRoute(handler, {
      method: "POST",
      path: `${F52_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: { recordId, receiptHmac: "0".repeat(validHmac.length) },
    });
    expect(badRes.status).toBe(401);
    expect(badRes.body.valid).toBe(false);
  });

  it("replays identical idempotency key with 200 and rejects conflicting payload with 409", async () => {
    const { tenantA, handler } = setupHarness();
    const payload = sampleCreatePayload("idem-dup-01");

    const first = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: payload,
    });
    expect(first.status).toBe(201);
    const firstRecord = first.body.record as Record<string, unknown>;

    const replay = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    const replayRecord = replay.body.record as Record<string, unknown>;
    expect(replayRecord.id).toBe(firstRecord.id);

    const conflictPayload = sampleCreatePayload("idem-dup-01");
    conflictPayload.cookies[0].value = "DIFFERENT_COOKIE_VALUE_CONFLICT";
    const conflict = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: conflictPayload,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("F52_IDEMPOTENCY_CONFLICT");
  });

  it("enforces cross-tenant isolation by returning 404 to other tenants", async () => {
    const { tenantA, tenantB, handler } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-tenant-01"),
    });
    const recordId = String((createRes.body.record as Record<string, unknown>).id);

    const getOther = await invokeRoute(handler, {
      method: "GET",
      path: `${F52_API_BASE}/${recordId}`,
      apiKey: tenantB.rawKey,
    });
    expect(getOther.status).toBe(404);

    const hydrateOther = await invokeRoute(handler, {
      method: "POST",
      path: `${F52_API_BASE}/${recordId}/hydrate`,
      apiKey: tenantB.rawKey,
      body: {},
    });
    expect(hydrateOther.status).toBe(404);
  });

  it("rejects spoofed x-tenant-id header with 403", async () => {
    const { tenantA, handler } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "GET",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      extraHeaders: { "x-tenant-id": "tenant-evil" },
    });
    expect(res.status).toBe(403);
  });

  it("supports optimistic locking on PATCH and returns 409 on stale expectedVersion", async () => {
    const { tenantA, handler } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-lock-01"),
    });
    const recordId = String((createRes.body.record as Record<string, unknown>).id);

    const patchOk = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F52_API_BASE}/${recordId}`,
      apiKey: tenantA.rawKey,
      body: {
        expectedVersion: 1,
        staleAfterSeconds: 3600,
      },
    });
    expect(patchOk.status).toBe(200);
    expect((patchOk.body.record as Record<string, unknown>).version).toBe(2);

    const patchStale = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F52_API_BASE}/${recordId}`,
      apiKey: tenantA.rawKey,
      body: {
        expectedVersion: 1,
        staleAfterSeconds: 1800,
      },
    });
    expect(patchStale.status).toBe(409);
    expect(patchStale.body.code).toBe("F52_VERSION_CONFLICT");
  });

  it("verifies intact audit chain and detects direct SQL tampering via payload_hash", async () => {
    const { db, tenantA, handler } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-audit-01"),
    });
    const recordId = String((createRes.body.record as Record<string, unknown>).id);

    const cleanCheck = await invokeRoute(handler, {
      method: "GET",
      path: `${F52_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect(cleanCheck.status).toBe(200);
    expect(cleanCheck.body.valid).toBe(true);
    expect(cleanCheck.body.checkedCount).toBe(1);

    db.prepare(`UPDATE ${F52_TABLE_NAME} SET payload_hash = ? WHERE id = ?`).run(
      "f".repeat(64),
      recordId,
    );

    const tamperCheck = await invokeRoute(handler, {
      method: "GET",
      path: `${F52_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect(tamperCheck.status).toBe(200);
    expect(tamperCheck.body.valid).toBe(false);
    expect(tamperCheck.body.brokenAtId).toBe(recordId);
  });

  it("returns 429 when tenant rate limiter bucket is exhausted", async () => {
    const limiter = new TenantTokenBucketLimiter(1, 0.001);
    const { tenantA, handler } = setupHarness({ rateLimiter: limiter });

    const first = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-rl-01"),
    });
    expect(first.status).toBe(201);

    const second = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-rl-02"),
    });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe("F52_RATE_LIMITED");
  });

  it("opens circuit breaker on repeated adapter failures and returns 503 SES-2 envelope", async () => {
    const failingAdapter = new EncryptedProfileCookieVaultAdapter(TEST_SIGNING_SECRET, {
      failureInjector: () => new Error("Simulated KMS outage"),
    });
    const breaker = new SlidingWindowCircuitBreaker(2, 30_000, 60_000);
    const { tenantA, handler } = setupHarness({
      adapter: failingAdapter,
      circuitBreaker: breaker,
    });

    const first = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-cb-01"),
    });
    expect(first.status).toBe(503);
    expect(first.body.degraded_fallback_used).toBe(true);

    const second = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-cb-02"),
    });
    expect(second.status).toBe(503);
    expect(breaker.getState()).toBe("open");

    const third = await invokeRoute(handler, {
      method: "POST",
      path: F52_API_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-cb-03"),
    });
    expect(third.status).toBe(503);
    expect(third.body.retryable).toBe(true);
    expect(third.body.degraded_fallback_used).toBe(true);
  });

  it("serves identical behavior via alias route /api/v2/r15-f52 and records telemetry spans", async () => {
    const { tenantA, handler } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F52_ALIAS_BASE,
      apiKey: tenantA.rawKey,
      body: sampleCreatePayload("idem-alias-01"),
    });
    expect(createRes.status).toBe(201);

    const telemetryRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F52_ALIAS_BASE}/telemetry`,
      apiKey: tenantA.rawKey,
    });
    expect(telemetryRes.status).toBe(200);
    expect(telemetryRes.body.usageTotal).toBe(1);
    const spans = telemetryRes.body.recentSpans as Array<Record<string, unknown>>;
    expect(spans.length).toBeGreaterThanOrEqual(1);
  });
});
