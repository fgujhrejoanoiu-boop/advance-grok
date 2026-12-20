import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createI18nComplianceRoute } from "../../server/routes/full-i18n-rtl-regional-compliance-pack.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { openBatch7Db } from "../../server/prod/batch7-runtime.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F33_ALIAS_BASE, F33_API_BASE, F33_MAX_GZIP_BYTES } from "./full_i18n_rtl_regional_compliance_pack_schema.ts";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  jsonBody: Record<string, unknown>;
}

async function invokeRoute(
  handler: ReturnType<typeof createI18nComplianceRoute>,
  options: {
    method: string;
    path: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; response: MockResponse }> {
  const headers: Record<string, string> = {};
  if (options.apiKey) {
    headers.authorization = `Bearer ${options.apiKey}`;
  }
  if (options.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      headers[k.toLowerCase()] = v;
    }
  }

  const req = {
    method: options.method,
    url: options.path,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const mockRes: MockResponse = {
    statusCode: 200,
    headers: {},
    body: "",
    jsonBody: {},
  };

  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      mockRes.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return this;
    },
    getHeader(name: string) {
      return mockRes.headers[name.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      (res as unknown as { statusCode: number }).statusCode = code;
      mockRes.statusCode = code;
      (res as unknown as { headersSent: boolean }).headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          mockRes.headers[k.toLowerCase()] = v;
        }
      }
      return this;
    },
    end(chunk?: string | Buffer) {
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
      (res as unknown as { headersSent: boolean }).headersSent = true;
      mockRes.statusCode = (res as unknown as { statusCode: number }).statusCode;
      if (chunk !== undefined) {
        mockRes.body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      try {
        if (mockRes.body.trim().startsWith("{")) {
          mockRes.jsonBody = JSON.parse(mockRes.body) as Record<string, unknown>;
        }
      } catch {
        // Non-JSON response (e.g. SSE)
      }
      return this;
    },
  } as unknown as ServerResponse;

  const url = new URL(`http://127.0.0.1${options.path}`);
  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: options.method,
    auth: { kind: "none" } as unknown as RouteContext["auth"],
    json: (targetRes, status, data) => {
      targetRes.statusCode = status;
      targetRes.setHeader("Content-Type", "application/json; charset=utf-8");
      targetRes.end(JSON.stringify(data));
    },
    readBody: async () => options.body ?? {},
  };

  const out = await handler(ctx);
  return { passed: out === PASS, response: mockRes };
}

function setupFixture(rateLimitCapacity = 30): {
  db: DatabaseSync;
  handler: ReturnType<typeof createI18nComplianceRoute>;
  keyA: string;
  keyB: string;
} {
  const db = openBatch7Db(":memory:");
  const secret = "kestrel-f33-i18n-hmac-key-0123456789abcdef";
  const handler = createI18nComplianceRoute({
    db,
    env: { ADVANCE_GROK_SIGNING_SECRET: secret },
    rateLimitCapacity,
  });
  const keyA = provisionApiKey(db, {
    tenantId: "tenant-a",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-b",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;
  return { db, handler, keyA, keyB };
}

describe("R15-F33 Full i18n, RTL & Regional Compliance Pack", () => {
  it("returns health and healthz metadata", async () => {
    const { handler, keyA } = setupFixture();
    const res1 = await invokeRoute(handler, {
      method: "GET",
      path: `${F33_API_BASE}/health`,
      apiKey: keyA,
    });
    expect(res1.passed).toBe(false);
    expect(res1.response.statusCode).toBe(200);
    expect(res1.response.jsonBody.featureId).toBe("R15-F33");
    expect(res1.response.jsonBody.maxGzipBytes).toBe(F33_MAX_GZIP_BYTES);

    const res2 = await invokeRoute(handler, {
      method: "GET",
      path: `${F33_ALIAS_BASE}/healthz`,
      apiKey: keyA,
    });
    expect(res2.response.statusCode).toBe(200);
    expect(res2.response.jsonBody.status).toBe("ok");
  });

  it("performs full SQLite CRUD lifecycle for i18n bundle", async () => {
    const { handler, keyA } = setupFixture();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "crud-bundle-001",
        locale: "en-US",
        complianceRegime: "GDPR",
        messages: {
          greeting: "Hello, {name}!",
          items: "{count, plural, one {# item} other {# items}}",
        },
      },
    });
    expect(created.response.statusCode).toBe(201);
    const id = String(created.response.jsonBody.id);

    const fetched = await invokeRoute(handler, {
      method: "GET",
      path: `${F33_API_BASE}/${id}`,
      apiKey: keyA,
    });
    expect(fetched.response.statusCode).toBe(200);

    const listed = await invokeRoute(handler, {
      method: "GET",
      path: F33_API_BASE,
      apiKey: keyA,
    });
    expect(listed.response.statusCode).toBe(200);
    expect((listed.response.jsonBody.items as unknown[]).length).toBe(1);

    const updated = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F33_API_BASE}/${id}`,
      apiKey: keyA,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(updated.response.statusCode).toBe(200);
    expect((updated.response.jsonBody.record as Record<string, unknown>).status).toBe("archived");
    expect((updated.response.jsonBody.record as Record<string, unknown>).version).toBe(2);

    const deleted = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F33_API_BASE}/${id}`,
      apiKey: keyA,
    });
    expect(deleted.response.statusCode).toBe(200);
    expect(deleted.response.jsonBody.deleted).toBe(true);
  });

  it("detects RTL direction for ar-SA and he-IL and LTR for en-US and hi-IN", async () => {
    const { handler, keyA } = setupFixture();
    const cases: Array<{ locale: string; expected: "rtl" | "ltr" }> = [
      { locale: "ar-SA", expected: "rtl" },
      { locale: "he-IL", expected: "rtl" },
      { locale: "en-US", expected: "ltr" },
      { locale: "hi-IN", expected: "ltr" },
    ];
    for (const c of cases) {
      const res = await invokeRoute(handler, {
        method: "POST",
        path: `${F33_API_BASE}/format`,
        apiKey: keyA,
        body: {
          template: "Hello {name}",
          params: { name: "Kestrel" },
          locale: c.locale,
        },
      });
      expect(res.response.statusCode).toBe(200);
      expect(res.response.jsonBody.direction).toBe(c.expected);
    }
  });

  it("formats ICU variable substitution and plural rules with # replacement", async () => {
    const { handler, keyA } = setupFixture();
    const one = await invokeRoute(handler, {
      method: "POST",
      path: `${F33_API_BASE}/format`,
      apiKey: keyA,
      body: {
        template: "{user} has {count, plural, one {# unread alert} other {# unread alerts}}.",
        params: { user: "Asha", count: 1 },
        locale: "en-US",
      },
    });
    expect(one.response.statusCode).toBe(200);
    expect(one.response.jsonBody.formatted).toBe("Asha has 1 unread alert.");
    expect(one.response.jsonBody.placeholders).toEqual(["user", "count"]);

    const many = await invokeRoute(handler, {
      method: "POST",
      path: `${F33_API_BASE}/format`,
      apiKey: keyA,
      body: {
        template: "{user} has {count, plural, one {# unread alert} other {# unread alerts}}.",
        params: { user: "Asha", count: 5 },
        locale: "en-US",
      },
    });
    expect(many.response.statusCode).toBe(200);
    expect(many.response.jsonBody.formatted).toBe("Asha has 5 unread alerts.");
  });

  it("verifies real gzipSync bundle size under 15KB SLA and rejects oversized bundles", async () => {
    const { handler, keyA } = setupFixture();
    const small = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "gzip-small-001",
        locale: "ar-SA",
        complianceRegime: "GDPR",
        messages: { hello: "مرحبا {name}" },
      },
    });
    expect(small.response.statusCode).toBe(201);
    const rec = small.response.jsonBody.record as Record<string, unknown>;
    expect(typeof rec.gzipBytes).toBe("number");
    expect(Number(rec.gzipBytes)).toBeGreaterThan(0);
    expect(Number(rec.gzipBytes)).toBeLessThanOrEqual(F33_MAX_GZIP_BYTES);

    const bigMessages: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) {
      bigMessages[`k_${i}`] = randomBytes(450).toString("base64");
    }
    const oversized = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "gzip-big-001",
        locale: "en-US",
        complianceRegime: "GLOBAL",
        messages: bigMessages,
      },
    });
    expect(oversized.response.statusCode).toBe(400);
    expect(oversized.response.jsonBody.code).toBe("BUNDLE_EXCEEDS_15KB_GZIP_LIMIT");
  });

  it("resolves GDPR and DPDP regional compliance policy packs", async () => {
    const { handler, keyA } = setupFixture();
    const gdpr = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "policy-gdpr-001",
        locale: "de-DE",
        complianceRegime: "GDPR",
        messages: { title: "Datenschutz" },
      },
    });
    const gdprPolicy = ((gdpr.response.jsonBody.record as Record<string, unknown>).result as Record<string, unknown>)
      .compliancePolicy as Record<string, unknown>;
    expect(gdprPolicy.regime).toBe("GDPR");
    expect(gdprPolicy.dataResidencyRegion).toBe("eu-central-1");
    expect(gdprPolicy.consentMode).toBe("opt-in");

    const dpdp = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "policy-dpdp-001",
        locale: "hi-IN",
        complianceRegime: "DPDP",
        messages: { title: "गोपनीयता" },
      },
    });
    const dpdpPolicy = ((dpdp.response.jsonBody.record as Record<string, unknown>).result as Record<string, unknown>)
      .compliancePolicy as Record<string, unknown>;
    expect(dpdpPolicy.regime).toBe("DPDP");
    expect(dpdpPolicy.dataResidencyRegion).toBe("ap-south-1");
    expect(dpdpPolicy.requiresDpoContact).toBe(true);
  });

  it("returns 409 on optimistic lock version mismatch", async () => {
    const { handler, keyA } = setupFixture();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "opt-lock-001",
        locale: "en-US",
        complianceRegime: "CCPA",
        messages: { ok: "OK" },
      },
    });
    const id = String(created.response.jsonBody.id);
    const conflict = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F33_API_BASE}/${id}`,
      apiKey: keyA,
      body: { expectedVersion: 5, status: "archived" },
    });
    expect(conflict.response.statusCode).toBe(409);
    expect(conflict.response.jsonBody.code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("replays identical idempotency key and returns 409 on payload mismatch", async () => {
    const { handler, keyA } = setupFixture();
    const body = {
      idempotencyKey: "idem-key-001",
      locale: "fr-FR",
      complianceRegime: "GDPR",
      messages: { welcome: "Bienvenue" },
    };
    const first = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body,
    });
    expect(first.response.statusCode).toBe(201);
    expect(first.response.jsonBody.replayed).toBe(false);

    const replay = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body,
    });
    expect(replay.response.statusCode).toBe(200);
    expect(replay.response.jsonBody.replayed).toBe(true);
    expect(replay.response.jsonBody.id).toBe(first.response.jsonBody.id);

    const mismatch = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: { ...body, messages: { welcome: "Salut" } },
    });
    expect(mismatch.response.statusCode).toBe(409);
    expect(mismatch.response.jsonBody.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("blocks cross-tenant IDOR access with 404", async () => {
    const { handler, keyA, keyB } = setupFixture();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "idor-test-001",
        locale: "en-US",
        complianceRegime: "GLOBAL",
        messages: { secret: "Tenant A only" },
      },
    });
    const id = String(created.response.jsonBody.id);
    const crossGet = await invokeRoute(handler, {
      method: "GET",
      path: `${F33_API_BASE}/${id}`,
      apiKey: keyB,
    });
    expect(crossGet.response.statusCode).toBe(404);
  });

  it("rejects spoofed x-tenant-id header with 403", async () => {
    const { handler, keyA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "GET",
      path: F33_API_BASE,
      apiKey: keyA,
      extraHeaders: { "x-tenant-id": "tenant-b" },
    });
    expect(res.response.statusCode).toBe(403);
  });

  it("enforces per-tenant token bucket rate limit with 429", async () => {
    const { handler, keyA } = setupFixture(2);
    const r1 = await invokeRoute(handler, {
      method: "POST",
      path: `${F33_API_BASE}/format`,
      apiKey: keyA,
      body: { template: "One", locale: "en-US" },
    });
    const r2 = await invokeRoute(handler, {
      method: "POST",
      path: `${F33_API_BASE}/format`,
      apiKey: keyA,
      body: { template: "Two", locale: "en-US" },
    });
    const r3 = await invokeRoute(handler, {
      method: "POST",
      path: `${F33_API_BASE}/format`,
      apiKey: keyA,
      body: { template: "Three", locale: "en-US" },
    });
    expect(r1.response.statusCode).toBe(200);
    expect(r2.response.statusCode).toBe(200);
    expect(r3.response.statusCode).toBe(429);
    expect(r3.response.headers["retry-after"]).toBeDefined();
  });

  it("returns SES-2 degraded fallback envelope when simulateI18nDegraded is true", async () => {
    const { handler, keyA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "degraded-001",
        locale: "pt-BR",
        complianceRegime: "LGPD",
        messages: { hello: "Olá" },
        simulateI18nDegraded: true,
      },
    });
    expect(res.response.statusCode).toBe(201);
    const ses2 = res.response.jsonBody.ses2 as Record<string, unknown>;
    expect(ses2.code).toBe("CORE_F33_PROVIDER_UNAVAILABLE");
    expect(ses2.degraded_fallback_used).toBe(true);
    expect(ses2.retryable).toBe(true);
  });

  it("verifies audit chain and detects tampering in SQLite", async () => {
    const { db, handler, keyA } = setupFixture();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F33_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "audit-001",
        locale: "es-ES",
        complianceRegime: "GDPR",
        messages: { hi: "Hola" },
      },
    });
    const id = String(created.response.jsonBody.id);

    const okCheck = await invokeRoute(handler, {
      method: "GET",
      path: `${F33_API_BASE}/audit/verify`,
      apiKey: keyA,
    });
    expect(okCheck.response.statusCode).toBe(200);
    expect(okCheck.response.jsonBody.valid).toBe(true);

    db.prepare(
      `UPDATE advance_grok_i18n_override_bundles_f33 SET audit_checksum = ? WHERE id = ?`,
    ).run("deadbeef".repeat(8), id);

    const badCheck = await invokeRoute(handler, {
      method: "GET",
      path: `${F33_API_BASE}/audit/verify`,
      apiKey: keyA,
    });
    expect(badCheck.response.statusCode).toBe(500);
    expect(badCheck.response.jsonBody.valid).toBe(false);
    expect(badCheck.response.jsonBody.brokenAtId).toBe(id);
  });

  it("streams SSE frames for bundle via /api/v2/r15-f33 alias", async () => {
    const { handler, keyA } = setupFixture();
    const created = await invokeRoute(handler, {
      method: "POST",
      path: F33_ALIAS_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "sse-alias-001",
        locale: "he-IL",
        complianceRegime: "GLOBAL",
        messages: { welcome: "שלום" },
      },
    });
    expect(created.response.statusCode).toBe(201);
    const id = String(created.response.jsonBody.id);

    const stream = await invokeRoute(handler, {
      method: "GET",
      path: `${F33_ALIAS_BASE}/${id}/stream`,
      apiKey: keyA,
    });
    expect(stream.response.statusCode).toBe(200);
    expect(stream.response.headers["content-type"]).toContain("text/event-stream");
    expect(stream.response.body).toContain("event: bundle.snapshot");
    expect(stream.response.body).toContain("event: bundle.compliance");
    expect(stream.response.body).toContain("event: bundle.complete");
  });

  it("returns PASS for unrelated routes", async () => {
    const { handler, keyA } = setupFixture();
    const res = await invokeRoute(handler, {
      method: "GET",
      path: "/api/v2/unrelated",
      apiKey: keyA,
    });
    expect(res.passed).toBe(true);
  });
});
