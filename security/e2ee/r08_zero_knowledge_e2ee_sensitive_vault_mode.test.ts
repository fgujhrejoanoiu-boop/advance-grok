import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, readBody } from "../../server/harness/http.ts";
import {
  getTenantUsageTotal,
  openBatch4Db,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch4-runtime.ts";
import type { RequestAuth } from "../../server/request-auth.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createE2eeVaultRoute } from "../../server/routes/r08-zero-knowledge-e2ee-sensitive-vault-mode.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F18_ALIAS_BASE,
  F18_API_BASE,
  F18_FEATURE_ID,
} from "./r08_zero_knowledge_e2ee_sensitive_vault_mode_schema.ts";

const HIGH_ENTROPY_VAULT_KEY =
  "a9f3e7b1c4d8205f6a1e9c3b7d4f8a2e1c5b9d3f7a4e8c2b6d0f4a8e2c6b1d9f";

interface InvokeOptions {
  method: string;
  path: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  body?: unknown;
}

interface InvokeResult {
  passed: boolean;
  status: number;
  headers: Record<string, string>;
  rawBody: string;
  jsonBody: Record<string, unknown>;
}

function createMockRequest(options: InvokeOptions): IncomingMessage {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : "";
  const stream = Readable.from(payload.length > 0 ? [Buffer.from(payload, "utf8")] : []);
  const headers: Record<string, string> = {};
  if (options.apiKey) {
    headers["x-api-key"] = options.apiKey;
  }
  if (options.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      headers[k.toLowerCase()] = v;
    }
  }
  Object.assign(stream, {
    method: options.method,
    url: options.path,
    headers,
  });
  return stream as unknown as IncomingMessage;
}

async function invokeRoute(handler: RouteHandler, options: InvokeOptions): Promise<InvokeResult> {
  const req = createMockRequest(options);
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let headersSent = false;
  let writableEnded = false;
  let rawBody = "";

  const mockRes = {
    get statusCode(): number {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get headersSent(): boolean {
      return headersSent;
    },
    get writableEnded(): boolean {
      return writableEnded;
    },
    setHeader(name: string, value: string | number | readonly string[]): void {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    getHeader(name: string): string | undefined {
      return headers[name.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string | number | readonly string[]>): void {
      statusCode = code;
      headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
        }
      }
    },
    end(chunk?: string | Buffer): void {
      headersSent = true;
      writableEnded = true;
      if (chunk !== undefined) {
        rawBody += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    },
  };

  const url = new URL(`http://127.0.0.1${options.path}`);
  const auth: RequestAuth = {
    kind: "loopback",
    scopes: ["client"],
    trust: "service",
  };

  const ctx: RouteContext = {
    req,
    res: mockRes as unknown as ServerResponse,
    url,
    path: url.pathname,
    method: options.method,
    auth,
    json,
    readBody,
  };

  const out = await handler(ctx);
  let jsonBody: Record<string, unknown> = {};
  if (rawBody.trim().startsWith("{")) {
    try {
      jsonBody = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      jsonBody = {};
    }
  }

  return {
    passed: out === PASS,
    status: statusCode,
    headers,
    rawBody,
    jsonBody,
  };
}

describe("R15-F18: R08 Zero-Knowledge E2EE Sensitive Vault Mode", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch4Db(":memory:");
    route = createE2eeVaultRoute({
      db,
      env: { ADVANCE_GROK_VAULT_KEY: HIGH_ENTROPY_VAULT_KEY },
    });
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant_alpha",
      actorId: "actor_alpha",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant_beta",
      actorId: "actor_beta",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("seals and decrypts a secret with real AES-256-GCM roundtrip", async () => {
    const secretValue = "pk_live_99a1b2c3d4e5f60718293a4b5c6d7e8f";
    const sealRes = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-seal-roundtrip-01",
        vaultKeyId: "kek-prod-v1",
        plaintextSecret: secretValue,
        classification: "credential",
        subjectId: "user_alice",
      },
    });

    expect(sealRes.status).toBe(201);
    const entry = sealRes.jsonBody.entry as Record<string, unknown>;
    expect(typeof entry.id).toBe("string");
    expect(entry.status).toBe("sealed");
    expect(entry.version).toBe(1);
    expect(entry.ciphertextB64).toBeTruthy();

    const decryptRes = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/${String(entry.id)}/decrypt`,
      apiKey: tenantAKey,
      body: { subjectId: "user_alice" },
    });

    expect(decryptRes.status).toBe(200);
    expect(decryptRes.jsonBody.plaintextSecret).toBe(secretValue);
    expect(decryptRes.jsonBody.grantedVia).toBe("owner");
  });

  it("persists zero plaintext anywhere in SQLite columns or GET views", async () => {
    const secretValue = "ssn-991-00-4482-zero-knowledge-only";
    const sealRes = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-zero-knowledge-02",
        vaultKeyId: "kek-pii-v1",
        plaintextSecret: secretValue,
        classification: "pii",
        subjectId: "user_alice",
      },
    });
    expect(sealRes.status).toBe(201);
    const entry = sealRes.jsonBody.entry as Record<string, unknown>;
    const entryId = String(entry.id);

    const rawRow = db
      .prepare(
        `SELECT ciphertext_b64, iv_b64, auth_tag_b64, payload_json, result_json
         FROM advance_grok_security_audit_ledger_f18
         WHERE id = ?`,
      )
      .get(entryId) as Record<string, string>;

    expect(rawRow).toBeDefined();
    expect(JSON.stringify(rawRow)).not.toContain(secretValue);
    expect(rawRow.payload_json).not.toContain(secretValue);
    expect(rawRow.result_json).not.toContain(secretValue);

    const getRes = await invokeRoute(route, {
      method: "GET",
      path: `${F18_API_BASE}/${entryId}`,
      apiKey: tenantAKey,
    });
    expect(getRes.status).toBe(200);
    expect(getRes.rawBody).not.toContain(secretValue);

    const listRes = await invokeRoute(route, {
      method: "GET",
      path: F18_API_BASE,
      apiKey: tenantAKey,
    });
    expect(listRes.status).toBe(200);
    expect(listRes.rawBody).not.toContain(secretValue);
  });

  it("enforces Zanzibar transitive ReBAC inheritance (owner -> decryptor -> auditor)", async () => {
    const sealRes = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-rebac-transitive-03",
        vaultKeyId: "kek-rebac-v1",
        plaintextSecret: "medical-record-00492",
        classification: "medical",
        subjectId: "user_owner",
      },
    });
    const entryId = String((sealRes.jsonBody.entry as Record<string, unknown>).id);

    // Owner implies decryptor and auditor
    const ownerAsDecryptor = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/check`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "decryptor", subjectId: "user_owner" },
    });
    expect(ownerAsDecryptor.status).toBe(200);
    expect(ownerAsDecryptor.jsonBody.allowed).toBe(true);
    expect(ownerAsDecryptor.jsonBody.grantedVia).toBe("owner");

    const ownerAsAuditor = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/check`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "auditor", subjectId: "user_owner" },
    });
    expect(ownerAsAuditor.status).toBe(200);
    expect(ownerAsAuditor.jsonBody.allowed).toBe(true);
    expect(ownerAsAuditor.jsonBody.grantedVia).toBe("owner");

    // Grant decryptor to user_bob -> implies auditor, NOT owner
    await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/tuples`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "decryptor", subjectId: "user_bob" },
    });

    const bobAsAuditor = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/check`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "auditor", subjectId: "user_bob" },
    });
    expect(bobAsAuditor.jsonBody.allowed).toBe(true);
    expect(bobAsAuditor.jsonBody.grantedVia).toBe("decryptor");

    const bobAsOwner = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/check`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "owner", subjectId: "user_bob" },
    });
    expect(bobAsOwner.jsonBody.allowed).toBe(false);
  });

  it("denies unauthorized subject with 403 on decrypt", async () => {
    const sealRes = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-deny-decrypt-04",
        vaultKeyId: "kek-deny-v1",
        plaintextSecret: "wire-transfer-iban-9841",
        classification: "payment",
        subjectId: "user_alice",
      },
    });
    const entryId = String((sealRes.jsonBody.entry as Record<string, unknown>).id);

    // Grant only auditor to user_charlie (cannot decrypt)
    await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/tuples`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "auditor", subjectId: "user_charlie" },
    });

    const deniedRes = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/${entryId}/decrypt`,
      apiKey: tenantAKey,
      body: { subjectId: "user_charlie" },
    });
    expect(deniedRes.status).toBe(403);
    expect(deniedRes.jsonBody.code).toBe("REBAC_DECRYPT_DENIED");
    expect(deniedRes.rawBody).not.toContain("wire-transfer-iban-9841");
  });

  it("invalidates ReBAC decision cache when minZedToken exceeds cached zedToken", async () => {
    const sealRes = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-zedtoken-05",
        vaultKeyId: "kek-zed-v1",
        plaintextSecret: "legal-privileged-memo-882",
        classification: "legal",
        subjectId: "user_alice",
      },
    });
    const entryId = String((sealRes.jsonBody.entry as Record<string, unknown>).id);

    // First check for user_dave -> denied & cached
    const initialCheck = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/check`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "decryptor", subjectId: "user_dave" },
    });
    expect(initialCheck.jsonBody.allowed).toBe(false);
    expect(initialCheck.jsonBody.cacheHit).toBe(false);

    // Upsert decryptor tuple for user_dave -> gets higher zedToken
    const tupleRes = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/tuples`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "decryptor", subjectId: "user_dave" },
    });
    expect(tupleRes.status).toBe(201);
    const newZedToken = Number(tupleRes.jsonBody.zedToken);
    expect(newZedToken).toBeGreaterThan(Number(initialCheck.jsonBody.zedToken));

    // Without minZedToken, cached decision is returned
    const staleCached = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/check`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "decryptor", subjectId: "user_dave" },
    });
    expect(staleCached.jsonBody.cacheHit).toBe(true);

    // With minZedToken = newZedToken, cache is invalidated and fresh allow is returned
    const freshCheck = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/check`,
      apiKey: tenantAKey,
      body: {
        objectId: entryId,
        relation: "decryptor",
        subjectId: "user_dave",
        minZedToken: newZedToken,
      },
    });
    expect(freshCheck.jsonBody.cacheHit).toBe(false);
    expect(freshCheck.jsonBody.allowed).toBe(true);

    // Decrypt with minZedToken succeeds immediately
    const decryptRes = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/${entryId}/decrypt`,
      apiKey: tenantAKey,
      body: { subjectId: "user_dave", minZedToken: newZedToken },
    });
    expect(decryptRes.status).toBe(200);
    expect(decryptRes.jsonBody.plaintextSecret).toBe("legal-privileged-memo-882");
  });

  it("meets < 6ms P99 cached ReBAC decision SLA", async () => {
    const sealRes = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-p99-sla-06",
        vaultKeyId: "kek-sla-v1",
        plaintextSecret: "sla-secret-value",
        classification: "credential",
        subjectId: "user_alice",
      },
    });
    const entryId = String((sealRes.jsonBody.entry as Record<string, unknown>).id);

    // Warm cache
    await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/check`,
      apiKey: tenantAKey,
      body: { objectId: entryId, relation: "decryptor", subjectId: "user_alice" },
    });

    const latencies: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const res = await invokeRoute(route, {
        method: "POST",
        path: `${F18_API_BASE}/check`,
        apiKey: tenantAKey,
        body: { objectId: entryId, relation: "decryptor", subjectId: "user_alice" },
      });
      expect(res.status).toBe(200);
      expect(res.jsonBody.cacheHit).toBe(true);
      latencies.push(Number(res.jsonBody.decisionLatencyMs));
    }

    latencies.sort((a, b) => a - b);
    const p99 = latencies[Math.floor(latencies.length * 0.99)] ?? 0;
    expect(p99).toBeLessThan(6);
  });

  it("enforces optimistic locking 409 on key rotation and re-encrypts cleanly", async () => {
    const secretValue = "rotated-api-token-928374";
    const sealRes = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-rotate-07",
        vaultKeyId: "kek-rot-v1",
        plaintextSecret: secretValue,
        classification: "credential",
        subjectId: "user_alice",
      },
    });
    const entryId = String((sealRes.jsonBody.entry as Record<string, unknown>).id);

    // Stale expectedVersion -> 409
    const conflictRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F18_API_BASE}/${entryId}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 9, newVaultKeyId: "kek-rot-v2", status: "rotated" },
    });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.jsonBody.code).toBe("OPTIMISTIC_LOCK_CONFLICT");

    // Matching expectedVersion -> 200, version increments to 2
    const rotateRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F18_API_BASE}/${entryId}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, newVaultKeyId: "kek-rot-v2", status: "rotated" },
    });
    expect(rotateRes.status).toBe(200);
    const rotated = rotateRes.jsonBody.entry as Record<string, unknown>;
    expect(rotated.version).toBe(2);
    expect(rotated.vaultKeyId).toBe("kek-rot-v2");
    expect(rotated.status).toBe("rotated");

    // Decrypt still returns original plaintext under new key
    const decryptRes = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/${entryId}/decrypt`,
      apiKey: tenantAKey,
      body: { subjectId: "user_alice" },
    });
    expect(decryptRes.status).toBe(200);
    expect(decryptRes.jsonBody.plaintextSecret).toBe(secretValue);
    expect(decryptRes.jsonBody.vaultKeyId).toBe("kek-rot-v2");
  });

  it("handles idempotency replay (200) and payload conflict (409)", async () => {
    const payload = {
      idempotencyKey: "idem-replay-08",
      vaultKeyId: "kek-idem-v1",
      plaintextSecret: "consistent-secret-payload",
      classification: "credential",
      subjectId: "user_alice",
    };

    const first = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(first.status).toBe(201);
    expect(first.jsonBody.replayed).toBe(false);

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.jsonBody.replayed).toBe(true);
    expect((replay.jsonBody.entry as Record<string, unknown>).id).toBe(
      (first.jsonBody.entry as Record<string, unknown>).id,
    );

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: { ...payload, plaintextSecret: "different-secret-payload" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.jsonBody.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("blocks cross-tenant IDOR with 404 across GET, decrypt, PATCH, and DELETE", async () => {
    const sealRes = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-idor-09",
        vaultKeyId: "kek-idor-v1",
        plaintextSecret: "tenant-alpha-only-secret",
        classification: "credential",
        subjectId: "user_alice",
      },
    });
    const entryId = String((sealRes.jsonBody.entry as Record<string, unknown>).id);

    const getOther = await invokeRoute(route, {
      method: "GET",
      path: `${F18_API_BASE}/${entryId}`,
      apiKey: tenantBKey,
    });
    expect(getOther.status).toBe(404);

    const decryptOther = await invokeRoute(route, {
      method: "POST",
      path: `${F18_API_BASE}/${entryId}/decrypt`,
      apiKey: tenantBKey,
      body: { subjectId: "user_alice" },
    });
    expect(decryptOther.status).toBe(404);

    const patchOther = await invokeRoute(route, {
      method: "PATCH",
      path: `${F18_API_BASE}/${entryId}`,
      apiKey: tenantBKey,
      body: { expectedVersion: 1, newVaultKeyId: "kek-hijack", status: "rotated" },
    });
    expect(patchOther.status).toBe(404);

    const deleteOther = await invokeRoute(route, {
      method: "DELETE",
      path: `${F18_API_BASE}/${entryId}`,
      apiKey: tenantBKey,
    });
    expect(deleteOther.status).toBe(404);
  });

  it("rejects spoofable identity headers with 403", async () => {
    const res = await invokeRoute(route, {
      method: "GET",
      path: `${F18_API_BASE}/health`,
      apiKey: tenantAKey,
      extraHeaders: { "x-tenant-id": "tenant_beta" },
    });
    expect(res.status).toBe(403);
    expect(res.jsonBody.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("enforces per-tenant rate limiting with 429 and Retry-After header", async () => {
    const tightRoute = createE2eeVaultRoute({
      db,
      env: { ADVANCE_GROK_VAULT_KEY: HIGH_ENTROPY_VAULT_KEY },
      rateLimiter: new TenantTokenBucketLimiter(1, 0.01),
    });

    const first = await invokeRoute(tightRoute, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-ratelimit-10a",
        vaultKeyId: "kek-rl-v1",
        plaintextSecret: "rl-secret-a",
        classification: "credential",
        subjectId: "user_alice",
      },
    });
    expect(first.status).toBe(201);

    const second = await invokeRoute(tightRoute, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-ratelimit-10b",
        vaultKeyId: "kek-rl-v1",
        plaintextSecret: "rl-secret-b",
        classification: "credential",
        subjectId: "user_alice",
      },
    });
    expect(second.status).toBe(429);
    expect(second.jsonBody.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(second.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("returns [SES-2] OWN19_PROVIDER_UNAVAILABLE degraded fallback and trips circuit breaker after 5 failures", async () => {
    for (let i = 1; i <= 5; i += 1) {
      const res = await invokeRoute(route, {
        method: "POST",
        path: F18_API_BASE,
        apiKey: tenantAKey,
        body: {
          idempotencyKey: `idem-degraded-11-${i}`,
          vaultKeyId: "kek-deg-v1",
          plaintextSecret: `degraded-secret-${i}`,
          classification: "credential",
          subjectId: "user_alice",
          simulateRebacDegraded: true,
        },
      });
      expect(res.status).toBe(201);
      const ses2 = res.jsonBody.ses2Error as Record<string, unknown>;
      expect(ses2.code).toBe("OWN19_PROVIDER_UNAVAILABLE");
      expect(ses2.degraded_fallback_used).toBe(true);
      expect((res.jsonBody.entry as Record<string, unknown>).degradedFallbackUsed).toBe(true);
    }

    const healthRes = await invokeRoute(route, {
      method: "GET",
      path: `${F18_API_BASE}/healthz`,
      apiKey: tenantAKey,
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.jsonBody.circuitState).toBe("open");
  });

  it("verifies SHA-256 audit chain and detects SQLite row tampering", async () => {
    const first = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-audit-12a",
        vaultKeyId: "kek-audit-v1",
        plaintextSecret: "audit-secret-a",
        classification: "credential",
        subjectId: "user_alice",
      },
    });
    await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-audit-12b",
        vaultKeyId: "kek-audit-v1",
        plaintextSecret: "audit-secret-b",
        classification: "pii",
        subjectId: "user_alice",
      },
    });

    const cleanAudit = await invokeRoute(route, {
      method: "GET",
      path: `${F18_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(cleanAudit.status).toBe(200);
    expect(cleanAudit.jsonBody.valid).toBe(true);
    expect(cleanAudit.jsonBody.checkedCount).toBe(2);

    const firstId = String((first.jsonBody.entry as Record<string, unknown>).id);
    db.prepare(
      `UPDATE advance_grok_security_audit_ledger_f18
       SET status = 'tampered'
       WHERE id = ?`,
    ).run(firstId);

    const tamperedAudit = await invokeRoute(route, {
      method: "GET",
      path: `${F18_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(tamperedAudit.status).toBe(200);
    expect(tamperedAudit.jsonBody.valid).toBe(false);
    expect(tamperedAudit.jsonBody.brokenAtId).toBe(firstId);
  });

  it("streams structured SSE frames on GET /:id/stream", async () => {
    const sealRes = await invokeRoute(route, {
      method: "POST",
      path: F18_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-sse-13",
        vaultKeyId: "kek-sse-v1",
        plaintextSecret: "sse-secret-never-streamed",
        classification: "credential",
        subjectId: "user_alice",
      },
    });
    const entryId = String((sealRes.jsonBody.entry as Record<string, unknown>).id);

    const sseRes = await invokeRoute(route, {
      method: "GET",
      path: `${F18_API_BASE}/${entryId}/stream`,
      apiKey: tenantAKey,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers["content-type"]).toContain("text/event-stream");
    expect(sseRes.rawBody).toContain("event: vault.sealed_state");
    expect(sseRes.rawBody).toContain("event: vault.rebac_snapshot");
    expect(sseRes.rawBody).toContain("event: vault.audit_verified");
    expect(sseRes.rawBody).not.toContain("sse-secret-never-streamed");
  });

  it("supports /api/v2/r15-f18 alias, preserves immutable usage on DELETE, and returns PASS on unmatched paths", async () => {
    const healthAlias = await invokeRoute(route, {
      method: "GET",
      path: `${F18_ALIAS_BASE}/health`,
      apiKey: tenantAKey,
    });
    expect(healthAlias.status).toBe(200);
    expect(healthAlias.jsonBody.featureId).toBe(F18_FEATURE_ID);

    const sealAlias = await invokeRoute(route, {
      method: "POST",
      path: F18_ALIAS_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "idem-alias-14",
        vaultKeyId: "kek-alias-v1",
        plaintextSecret: "alias-secret-val",
        classification: "credential",
        subjectId: "user_alice",
      },
    });
    expect(sealAlias.status).toBe(201);
    const entryId = String((sealAlias.jsonBody.entry as Record<string, unknown>).id);

    const usageBeforeDelete = getTenantUsageTotal(db, "tenant_alpha", F18_FEATURE_ID);
    expect(usageBeforeDelete).toBeGreaterThanOrEqual(1);

    const deleteAlias = await invokeRoute(route, {
      method: "DELETE",
      path: `${F18_ALIAS_BASE}/${entryId}`,
      apiKey: tenantAKey,
    });
    expect(deleteAlias.status).toBe(200);
    expect(deleteAlias.jsonBody.deleted).toBe(true);
    expect(deleteAlias.jsonBody.usagePreserved).toBe(true);

    const usageAfterDelete = getTenantUsageTotal(db, "tenant_alpha", F18_FEATURE_ID);
    expect(usageAfterDelete).toBeGreaterThanOrEqual(usageBeforeDelete);

    const tuplesRes = await invokeRoute(route, {
      method: "GET",
      path: `${F18_ALIAS_BASE}/tuples?objectId=${encodeURIComponent(entryId)}`,
      apiKey: tenantAKey,
    });
    expect(tuplesRes.status).toBe(200);
    expect(Array.isArray(tuplesRes.jsonBody.tuples)).toBe(true);

    const unmatched = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated-route",
      apiKey: tenantAKey,
    });
    expect(unmatched.passed).toBe(true);
  });
});
