import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch9Db,
} from "../../server/prod/batch9-runtime.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { createBlindFillVaultRoute } from "../../server/routes/zero-exposure-credential-injection-vault.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F45_ALIAS_BASE,
  F45_API_BASE,
  F45_FEATURE_ID,
} from "./zero_exposure_credential_injection_vault_schema.ts";
import { BlindFillVaultService } from "./zero_exposure_credential_injection_vault_service.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f45-blindfill-hmac-key-0123456789abcdef",
};

const SENSITIVE_CREDENTIAL = "UltraS3cr3t!Passw0rd#9921";

interface MockResponse {
  status: number;
  body: unknown;
  raw: string;
  headers: Record<string, string>;
}

function makeCtx(
  method: string,
  path: string,
  options?: { headers?: Record<string, string>; body?: unknown },
): { ctx: RouteContext; res: MockResponse } {
  const response: MockResponse = { status: 0, body: null, raw: "", headers: {} };
  const req = {
    method,
    url: path,
    headers: options?.headers ?? {},
  } as unknown as IncomingMessage;
  const res = {
    get statusCode() {
      return response.status;
    },
    set statusCode(code: number) {
      response.status = code;
    },
    setHeader(name: string, value: string | string[] | number) {
      response.headers[name.toLowerCase()] = String(value);
      return res;
    },
    writeHead(status: number, headers?: Record<string, string>) {
      response.status = status;
      if (headers) Object.assign(response.headers, headers);
      return res;
    },
    end(chunk?: string) {
      if (chunk) response.raw += chunk;
      return res;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res,
    url: new URL(`http://localhost${path}`),
    method,
    path: path.split("?")[0],
    auth: { ok: true, mode: "none" } as unknown as RouteContext["auth"],
    json(_r: ServerResponse, status: number, data: unknown) {
      response.status = status;
      response.body = data;
    },
    readBody: async () => (options?.body !== undefined ? JSON.stringify(options.body) : ""),
  };
  return { ctx, res: response };
}

function samplePayload(idempotencyKey = "f45-key-001", overrides?: Record<string, unknown>) {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey,
    secretRef: "<SECRET_REF:BANK_PORTAL_PWD>",
    targetOrigin: "https://portal.example.com",
    fieldSelector: "input[type='password']",
    credentialPlaintext: SENSITIVE_CREDENTIAL,
    ...overrides,
  };
}

describe("R15-F45 Zero-Exposure Credential-Injection Vault", () => {
  let db: ReturnType<typeof openBatch9Db>;
  let route: ReturnType<typeof createBlindFillVaultRoute>;
  let tenantAKey: string;
  let tenantAReadOnlyKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch9Db();
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "admin-alpha",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantAReadOnlyKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "viewer-alpha",
      roles: ["viewer"],
      permissions: ["r15:read"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "admin-beta",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    route = createBlindFillVaultRoute({ db, env: TEST_ENV, rateLimitCapacity: 10 });
  });

  afterEach(() => {
    db.close();
  });

  it("returns PASS for unmatched paths", async () => {
    const { ctx } = makeCtx("GET", "/api/v2/unrelated");
    expect(await route(ctx)).toBe(PASS);
  });

  it("rejects unauthenticated requests with 401 and spoofed x-tenant-id with 403", async () => {
    const unauth = makeCtx("GET", `${F45_API_BASE}/health`);
    await route(unauth.ctx);
    expect(unauth.res.status).toBe(401);

    const spoofed = makeCtx("GET", `${F45_API_BASE}/health`, {
      headers: {
        authorization: `Bearer ${tenantAKey}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    await route(spoofed.ctx);
    expect(spoofed.res.status).toBe(403);
  });

  it("enforces RBAC read-only restriction on POST", async () => {
    const { ctx, res } = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAReadOnlyKey}` },
      body: samplePayload("f45-rbac-001"),
    });
    await route(ctx);
    expect(res.status).toBe(403);
  });

  it("encrypts credential with AES-256-GCM and guarantees zero plaintext leak in HTTP, SQLite, and SSE", async () => {
    const create = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-aes-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);

    const body = create.res.body as {
      ok: boolean;
      data: {
        id: string;
        secretRef: string;
        targetOrigin: string;
        vaultCiphertextB64: string;
        result: { zeroSecretsInLlmLogs: boolean; encryptionAlgorithm: string };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.result.zeroSecretsInLlmLogs).toBe(true);
    expect(body.data.result.encryptionAlgorithm).toBe("aes-256-gcm");
    expect(JSON.stringify(create.res.body)).not.toContain(SENSITIVE_CREDENTIAL);

    const row = db
      .prepare("SELECT * FROM advance_grok_blind_fill_injections_f45 WHERE id = ?")
      .get(body.data.id) as Record<string, unknown>;
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).not.toContain(SENSITIVE_CREDENTIAL);

    const service = new BlindFillVaultService(db, { env: TEST_ENV });
    expect(
      service.decryptFromVault(
        String(row.vault_ciphertext_b64),
        "tenant-alpha",
        body.data.secretRef,
      ),
    ).toBe(SENSITIVE_CREDENTIAL);

    const sse = makeCtx("GET", `${F45_API_BASE}/${body.data.id}/stream`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(sse.ctx);
    expect(sse.res.status).toBe(200);
    expect(sse.res.raw).toContain("event: vault.blind_fill_injected");
    expect(sse.res.raw).not.toContain(SENSITIVE_CREDENTIAL);
  });

  it("enforces <SECRET_REF:...> format validation and valid origin URL (400)", async () => {
    const badRef = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-bad-ref", { secretRef: "PLAIN_SECRET_REF" }),
    });
    await route(badRef.ctx);
    expect(badRef.res.status).toBe(400);

    const badOrigin = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-bad-origin", { targetOrigin: "not-a-valid-url" }),
    });
    await route(badOrigin.ctx);
    expect(badOrigin.res.status).toBe(400);
  });

  it("binds CDP Input.insertText instruction to targetOrigin and computes echoed-field screenshot maskBox", async () => {
    const create = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-mask-001", {
        targetOrigin: "https://auth.bank.example/login",
        echoedFieldBbox: { x: 120, y: 340, w: 280, h: 44 },
      }),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);

    const body = create.res.body as {
      data: {
        result: {
          cdpInstruction: {
            method: string;
            params: { text: string };
            targetOrigin: string;
            boundOriginStrict: boolean;
          };
          maskBox: { x: number; y: number; w: number; h: number; reason: string };
          maskApplied: boolean;
        };
      };
    };
    expect(body.data.result.cdpInstruction.method).toBe("Input.insertText");
    expect(body.data.result.cdpInstruction.params.text).toBe("<SECRET_REF:BANK_PORTAL_PWD>");
    expect(body.data.result.cdpInstruction.targetOrigin).toBe("https://auth.bank.example");
    expect(body.data.result.cdpInstruction.boundOriginStrict).toBe(true);
    expect(body.data.result.maskApplied).toBe(true);
    expect(body.data.result.maskBox).toMatchObject({
      x: 120,
      y: 340,
      w: 280,
      h: 44,
      reason: "echoed_field_redaction",
    });
  });

  it("verifies HMAC-SHA256 injection receipt (200 valid, 401 tampered)", async () => {
    const create = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-hmac-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);

    const data = (
      create.res.body as {
        data: { secretRef: string; targetOrigin: string; injectionReceiptHmac: string };
      }
    ).data;

    const verifyOk = makeCtx("POST", `${F45_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        secretRef: data.secretRef,
        targetOrigin: data.targetOrigin,
        injectionReceiptHmac: data.injectionReceiptHmac,
      },
    });
    await route(verifyOk.ctx);
    expect(verifyOk.res.status).toBe(200);
    expect((verifyOk.res.body as { valid: boolean }).valid).toBe(true);

    const verifyBad = makeCtx("POST", `${F45_API_BASE}/receipt/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: {
        secretRef: data.secretRef,
        targetOrigin: data.targetOrigin,
        injectionReceiptHmac: "0".repeat(64),
      },
    });
    await route(verifyBad.ctx);
    expect(verifyBad.res.status).toBe(401);
  });

  it("supports idempotency replay (200) and rejects payload mismatch with 409", async () => {
    const first = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-idem-001"),
    });
    await route(first.ctx);
    expect(first.res.status).toBe(201);

    const replay = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-idem-001"),
    });
    await route(replay.ctx);
    expect(replay.res.status).toBe(200);
    expect((replay.res.body as { replayed: boolean }).replayed).toBe(true);

    const conflict = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-idem-001", { fieldSelector: "input#alt-password" }),
    });
    await route(conflict.ctx);
    expect(conflict.res.status).toBe(409);
  });

  it("lists records with cursor pagination", async () => {
    for (const key of ["f45-list-001", "f45-list-002", "f45-list-003"]) {
      const created = makeCtx("POST", F45_API_BASE, {
        headers: { authorization: `Bearer ${tenantAKey}` },
        body: samplePayload(key),
      });
      await route(created.ctx);
      expect(created.res.status).toBe(201);
    }

    const list = makeCtx("GET", `${F45_API_BASE}?limit=2`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(list.ctx);
    expect(list.res.status).toBe(200);
    const body = list.res.body as { data: unknown[]; nextCursor: string | null };
    expect(body.data.length).toBe(2);
    expect(body.nextCursor).toBeTruthy();
  });

  it("enforces optimistic locking (409) and cross-tenant IDOR isolation (404)", async () => {
    const create = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-lock-001"),
    });
    await route(create.ctx);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const patchOk = makeCtx("PATCH", `${F45_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "rotated" },
    });
    await route(patchOk.ctx);
    expect(patchOk.res.status).toBe(200);
    expect((patchOk.res.body as { data: { version: number; status: string } }).data.version).toBe(2);
    expect((patchOk.res.body as { data: { version: number; status: string } }).data.status).toBe(
      "rotated",
    );

    const patchStale = makeCtx("PATCH", `${F45_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: { expectedVersion: 1, status: "revoked" },
    });
    await route(patchStale.ctx);
    expect(patchStale.res.status).toBe(409);

    const idorRead = makeCtx("GET", `${F45_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(idorRead.ctx);
    expect(idorRead.res.status).toBe(404);

    const idorStream = makeCtx("GET", `${F45_API_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(idorStream.ctx);
    expect(idorStream.res.status).toBe(404);

    const idorDelete = makeCtx("DELETE", `${F45_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantBKey}` },
    });
    await route(idorDelete.ctx);
    expect(idorDelete.res.status).toBe(404);
  });

  it("verifies immutable audit chain, alias /api/v2/r15-f45, and immutable usage after DELETE", async () => {
    const create = makeCtx("POST", F45_ALIAS_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-alias-001"),
    });
    await route(create.ctx);
    expect(create.res.status).toBe(201);
    const id = (create.res.body as { data: { id: string } }).data.id;

    const health = makeCtx("GET", `${F45_ALIAS_BASE}/healthz`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(health.ctx);
    expect(health.res.status).toBe(200);

    const audit = makeCtx("GET", `${F45_ALIAS_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(audit.ctx);
    expect(audit.res.status).toBe(200);
    expect((audit.res.body as { data: { valid: boolean; count: number } }).data.valid).toBe(true);

    const del = makeCtx("DELETE", `${F45_ALIAS_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantAKey}` },
    });
    await route(del.ctx);
    expect(del.res.status).toBe(200);

    expect(getTenantUsageTotal(db, "tenant-alpha", F45_FEATURE_ID)).toBeGreaterThan(0);
  });

  it("returns 503 with SES-2 degraded_fallback_used on vault outage and 429 on rate limit exhaustion", async () => {
    const degraded = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-degraded-001", { simulateVaultDegraded: true }),
    });
    await route(degraded.ctx);
    expect(degraded.res.status).toBe(503);
    expect(
      (degraded.res.body as { ses2: { degraded_fallback_used: boolean } }).ses2
        .degraded_fallback_used,
    ).toBe(true);

    const tightRoute = createBlindFillVaultRoute({ db, env: TEST_ENV, rateLimitCapacity: 1 });
    const first = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-rl-1"),
    });
    await tightRoute(first.ctx);
    expect(first.res.status).toBe(201);

    const second = makeCtx("POST", F45_API_BASE, {
      headers: { authorization: `Bearer ${tenantAKey}` },
      body: samplePayload("f45-rl-2"),
    });
    await tightRoute(second.ctx);
    expect(second.res.status).toBe(429);
  });
});
