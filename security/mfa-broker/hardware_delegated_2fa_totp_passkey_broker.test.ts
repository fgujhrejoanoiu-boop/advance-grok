import { createHash, createPublicKey, verify } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch12Db } from "../../server/prod/batch12-runtime.ts";
import { createHardwareMfaBrokerRoute } from "../../server/routes/hardware-delegated-2fa-totp-passkey-broker.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  decryptTotpSeedAes256Gcm,
  generateRfc6238Totp,
} from "./hardware_delegated_2fa_totp_passkey_broker_adapter.ts";
import {
  F58_ALIAS_BASE,
  F58_API_BASE,
  F58_TABLE_NAME,
  type HardwareMfaBrokerRecord,
  type HardwareMfaBrokerRow,
} from "./hardware_delegated_2fa_totp_passkey_broker_schema.ts";
import { HardwareMfaBrokerService } from "./hardware_delegated_2fa_totp_passkey_broker_service.ts";

const SIGNING_SECRET = "kestrel-batch12-f58-signing-secret-52f9";
const TEST_TOTP_SEED = "JBSWY3DPEHPK3PXP";

interface MockResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

function createHarness(options: {
  rateLimitMax?: number;
  circuitFailureThreshold?: number;
} = {}) {
  const db = openBatch12Db(":memory:");
  const env: Record<string, string | undefined> = {
    ADVANCE_GROK_SIGNING_SECRET: SIGNING_SECRET,
  };
  const service = new HardwareMfaBrokerService({
    db,
    env,
    rateLimitMax: options.rateLimitMax ?? 60,
    circuitFailureThreshold: options.circuitFailureThreshold ?? 3,
  });
  const handler = createHardwareMfaBrokerRoute({ service });

  const keyA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
    actorId: "alpha-test",
  });
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
    actorId: "beta-test",
  });

  async function invoke(input: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  }): Promise<MockResponse> {
    let statusCode = 200;
    let rawBody = "";
    const req = {
      method: input.method,
      url: input.url,
      headers: input.headers ?? {},
    } as unknown as IncomingMessage;

    const res = {
      setHeader: () => {},
      writeHead: (code: number) => {
        statusCode = code;
      },
      write: (chunk: string | Buffer) => {
        rawBody += chunk.toString();
      },
      end: (chunk?: string | Buffer) => {
        if (chunk !== undefined) {
          rawBody += chunk.toString();
        }
      },
    } as unknown as ServerResponse;

    const parsedUrl = new URL(`http://127.0.0.1${input.url}`);
    const ctx = {
      req,
      res,
      url: parsedUrl,
      path: parsedUrl.pathname,
      method: input.method,
      auth: null as unknown as RouteContext["auth"],
      readBody: async () => (input.body === undefined ? "" : JSON.stringify(input.body)),
      json: (_response: ServerResponse, code: number, payload: unknown) => {
        statusCode = code;
        rawBody = JSON.stringify(payload);
      },
    } as unknown as RouteContext;

    await handler(ctx);
    return {
      statusCode,
      body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
    };
  }

  return {
    db,
    service,
    keyA,
    keyB,
    invoke,
  };
}

describe("R15-F58 Hardware-Delegated 2FA/TOTP/Passkey Broker", () => {
  it("generates real RFC 6238 TOTP code and never stores raw seed in SQLite payload_json or result_json", async () => {
    const { db, keyA, invoke } = createHarness();
    const fixedTimestamp = 1_700_000_000;
    const expected = generateRfc6238Totp(TEST_TOTP_SEED, fixedTimestamp, 30, 6);

    const res = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-totp-001",
        accountRef: "acct-corp-01",
        mfaMethod: "totp",
        totpSeedBase32: TEST_TOTP_SEED,
        totpStepSeconds: 30,
        totpTimestampSeconds: fixedTimestamp,
      },
    });

    expect(res.statusCode).toBe(201);
    const record = res.body["record"] as HardwareMfaBrokerRecord;
    expect(record.status).toBe("issued");
    expect(record.hitlHandoffRequired).toBe(false);
    expect(record.result.totpCode).toBe(expected.code);
    expect(record.result.totpCode).toMatch(/^\d{6}$/);
    expect(record.seedCiphertextB64.length).toBeGreaterThan(20);
    expect(decryptTotpSeedAes256Gcm(record.seedCiphertextB64, SIGNING_SECRET, "tenant-alpha")).toBe(
      TEST_TOTP_SEED,
    );

    const row = db
      .prepare(`SELECT * FROM ${F58_TABLE_NAME} WHERE id = ?`)
      .get(record.id) as unknown as HardwareMfaBrokerRow | undefined;
    expect(row).toBeDefined();
    expect(row?.payload_json.includes(TEST_TOTP_SEED)).toBe(false);
    expect(row?.result_json.includes(TEST_TOTP_SEED)).toBe(false);
    expect(row?.seed_ciphertext_b64.includes(TEST_TOTP_SEED)).toBe(false);
  });

  it("creates and cryptographically verifies WebAuthn Ed25519 passkey challenge assertion", async () => {
    const { keyA, invoke } = createHarness();
    const res = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-webauthn-001",
        accountRef: "acct-passkey-01",
        mfaMethod: "webauthn",
        rpId: "auth.advancegrok.example",
        origin: "https://auth.advancegrok.example",
        challengeBase64Url: "Y2hhbGxlbmdlLWJ5dGVzLTEyMzQ",
        signCount: 7,
      },
    });

    expect(res.statusCode).toBe(201);
    const record = res.body["record"] as HardwareMfaBrokerRecord;
    const assertion = record.result.webauthnAssertion;
    expect(assertion).toBeDefined();
    expect(assertion?.algorithm).toBe("Ed25519");
    expect(assertion?.signCount).toBe(7);

    const authData = Buffer.from(assertion?.authenticatorDataBase64Url ?? "", "base64url");
    const clientDataJson = Buffer.from(assertion?.clientDataJsonBase64Url ?? "", "base64url");
    const clientDataHash = createHash("sha256").update(clientDataJson).digest();
    const signedPayload = Buffer.concat([authData, clientDataHash]);
    const sig = Buffer.from(assertion?.signatureBase64Url ?? "", "base64url");
    const pubKey = createPublicKey(assertion?.publicKeySpkiPem ?? "");
    expect(verify(null, signedPayload, pubKey, sig)).toBe(true);
    expect(JSON.stringify(record)).not.toContain("PRIVATE KEY");
  });

  it("routes sms and push MFA methods to R15-F46 HITL handoff", async () => {
    const { keyA, invoke } = createHarness();

    const smsRes = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-sms-001",
        accountRef: "acct-sms-01",
        mfaMethod: "sms",
      },
    });
    expect(smsRes.statusCode).toBe(201);
    const smsRecord = smsRes.body["record"] as HardwareMfaBrokerRecord;
    expect(smsRecord.hitlHandoffRequired).toBe(true);
    expect(smsRecord.status).toBe("hitl_f46_handoff");
    expect(smsRecord.result.handoffTarget).toBe("R15-F46");

    const pushRes = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-push-001",
        accountRef: "acct-push-01",
        mfaMethod: "push",
      },
    });
    expect(pushRes.statusCode).toBe(201);
    const pushRecord = pushRes.body["record"] as HardwareMfaBrokerRecord;
    expect(pushRecord.hitlHandoffRequired).toBe(true);
    expect(pushRecord.status).toBe("hitl_f46_handoff");
    expect(pushRecord.result.handoffTarget).toBe("R15-F46");
  });

  it("verifies valid HMAC-SHA256 receipt with 200 and rejects tampered receipt with 401", async () => {
    const { keyA, invoke } = createHarness();
    const createRes = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-receipt-001",
        accountRef: "acct-receipt-01",
        mfaMethod: "passkey",
        challengeBase64Url: "cmVjZWlwdC1jaGFsbGVuZ2UtMDAx",
      },
    });
    const record = createRes.body["record"] as HardwareMfaBrokerRecord;

    const okRes = await invoke({
      method: "POST",
      url: `${F58_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        recordId: record.id,
        receiptHmac: record.mfaReceiptHmac,
      },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body["valid"]).toBe(true);

    const badRes = await invoke({
      method: "POST",
      url: `${F58_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        recordId: record.id,
        receiptHmac: "0".repeat(64),
      },
    });
    expect(badRes.statusCode).toBe(401);
  });

  it("replays identical idempotency key with 200 and rejects mismatched payload with 409", async () => {
    const { keyA, invoke } = createHarness();
    const payload = {
      idempotencyKey: "idem-dup-001",
      accountRef: "acct-dup-01",
      mfaMethod: "sms",
    };

    const first = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: payload,
    });
    expect(first.statusCode).toBe(201);

    const replay = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: payload,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.body["replayed"]).toBe(true);

    const conflict = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-dup-001",
        accountRef: "acct-dup-DIFFERENT",
        mfaMethod: "sms",
      },
    });
    expect(conflict.statusCode).toBe(409);
  });

  it("enforces cross-tenant isolation returning 404 for another tenant record", async () => {
    const { keyA, keyB, invoke } = createHarness();
    const created = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-tenant-001",
        accountRef: "acct-alpha-only",
        mfaMethod: "sms",
      },
    });
    const record = created.body["record"] as HardwareMfaBrokerRecord;

    const crossRead = await invoke({
      method: "GET",
      url: `${F58_API_BASE}/${record.id}`,
      headers: { authorization: `Bearer ${keyB.rawKey}` },
    });
    expect(crossRead.statusCode).toBe(404);
  });

  it("rejects spoofed x-tenant-id header or missing auth with 403", async () => {
    const { invoke } = createHarness();
    const res = await invoke({
      method: "GET",
      url: F58_API_BASE,
      headers: { "x-tenant-id": "tenant-alpha" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("enforces optimistic concurrency lock returning 200 on matching version and 409 on stale version", async () => {
    const { keyA, invoke } = createHarness();
    const created = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-lock-001",
        accountRef: "acct-lock-01",
        mfaMethod: "push",
      },
    });
    const record = created.body["record"] as HardwareMfaBrokerRecord;
    expect(record.version).toBe(1);

    const updated = await invoke({
      method: "PATCH",
      url: `${F58_API_BASE}/${record.id}`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        expectedVersion: 1,
        status: "revoked",
      },
    });
    expect(updated.statusCode).toBe(200);
    expect((updated.body["record"] as HardwareMfaBrokerRecord).version).toBe(2);

    const stale = await invoke({
      method: "PATCH",
      url: `${F58_API_BASE}/${record.id}`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        expectedVersion: 1,
        status: "issued",
      },
    });
    expect(stale.statusCode).toBe(409);
  });

  it("validates SHA-256 audit chain and detects tampering via payload_hash", async () => {
    const { db, keyA, invoke } = createHarness();
    await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-audit-001",
        accountRef: "acct-audit-01",
        mfaMethod: "sms",
      },
    });
    const second = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-audit-002",
        accountRef: "acct-audit-02",
        mfaMethod: "push",
      },
    });
    const secondRecord = second.body["record"] as HardwareMfaBrokerRecord;

    const validCheck = await invoke({
      method: "GET",
      url: `${F58_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
    });
    expect(validCheck.statusCode).toBe(200);
    expect(validCheck.body["valid"]).toBe(true);

    db.prepare(`UPDATE ${F58_TABLE_NAME} SET payload_hash = ? WHERE id = ?`).run(
      "tampered_hash_value",
      secondRecord.id,
    );

    const tamperedCheck = await invoke({
      method: "GET",
      url: `${F58_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
    });
    expect(tamperedCheck.statusCode).toBe(200);
    expect(tamperedCheck.body["valid"]).toBe(false);
    expect(tamperedCheck.body["brokenAtId"]).toBe(secondRecord.id);
  });

  it("returns 429 when per-tenant rate limit is exceeded", async () => {
    const { keyA, invoke } = createHarness({ rateLimitMax: 1 });
    const first = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-rl-001",
        accountRef: "acct-rl-01",
        mfaMethod: "sms",
      },
    });
    expect(first.statusCode).toBe(201);

    const second = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-rl-002",
        accountRef: "acct-rl-02",
        mfaMethod: "sms",
      },
    });
    expect(second.statusCode).toBe(429);
  });

  it("returns 503 when circuit breaker is open", async () => {
    const { service, keyA, invoke } = createHarness({ circuitFailureThreshold: 1 });
    service.circuitBreaker.recordFailure();

    const res = await invoke({
      method: "POST",
      url: F58_API_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-cb-001",
        accountRef: "acct-cb-01",
        mfaMethod: "sms",
      },
    });
    expect(res.statusCode).toBe(503);
  });

  it("serves requests through alias base /api/v2/r15-f58", async () => {
    const { keyA, invoke } = createHarness();
    const res = await invoke({
      method: "POST",
      url: F58_ALIAS_BASE,
      headers: { authorization: `Bearer ${keyA.rawKey}` },
      body: {
        idempotencyKey: "idem-alias-001",
        accountRef: "acct-alias-01",
        mfaMethod: "sms",
      },
    });
    expect(res.statusCode).toBe(201);

    const health = await invoke({
      method: "GET",
      url: `${F58_ALIAS_BASE}/health`,
    });
    expect(health.statusCode).toBe(200);
    expect(health.body["featureId"]).toBe("R15-F58");
  });
});
