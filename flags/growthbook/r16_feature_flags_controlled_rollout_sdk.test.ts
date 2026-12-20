import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getTenantUsageTotal, openBatch5Db } from "../../server/prod/batch5-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createFeatureFlagsRoute } from "../../server/routes/r16-feature-flags-controlled-rollout-sdk.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F25_ALIAS_BASE,
  F25_API_BASE,
  F25_FEATURE_ID,
} from "./r16_feature_flags_controlled_rollout_sdk_schema.ts";
import { hashToBucket, murmurHash3_32 } from "./r16_feature_flags_controlled_rollout_sdk_service.ts";

interface MockResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  json: <T = Record<string, unknown>>() => T;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; res: MockResponse }> {
  const headers: Record<string, string> = { ...options.extraHeaders };
  if (options.apiKey) {
    headers.authorization = `Bearer ${options.apiKey}`;
  }
  const url = new URL(`http://127.0.0.1:8080${options.path}`);
  const req = {
    method: options.method,
    url: options.path,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const resHeaders: Record<string, string> = {};
  let statusCode = 200;
  let bodyText = "";
  const mockRes = {
    get statusCode(): number {
      return statusCode;
    },
    set statusCode(val: number) {
      statusCode = val;
    },
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]): void {
      resHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(",") : String(value);
    },
    getHeader(name: string): string | undefined {
      return resHeaders[name.toLowerCase()];
    },
    end(chunk?: string | Buffer): void {
      if (chunk !== undefined) {
        bodyText += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      (this as { writableEnded: boolean }).writableEnded = true;
      (this as { headersSent: boolean }).headersSent = true;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res: mockRes,
    url,
    path: url.pathname,
    method: options.method,
    auth: { kind: "none" } as unknown as RouteContext["auth"],
    json: (res, status, payload) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(payload));
    },
    readBody: async () => (options.body !== undefined ? JSON.stringify(options.body) : ""),
  };

  const out = await handler(ctx);
  return {
    passed: out === PASS,
    res: {
      status: statusCode,
      headers: resHeaders,
      body: bodyText,
      json: <T = Record<string, unknown>>() => JSON.parse(bodyText) as T,
    },
  };
}

describe("R15-F25: R16 Feature Flags & Controlled Rollout SDK", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;

  beforeEach(() => {
    db = openBatch5Db(":memory:");
    route = createFeatureFlagsRoute({ db, rateLimitCapacity: 50 });
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant_a",
      actorId: "actor_a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant_b",
      actorId: "actor_b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("1. persists CRUD lifecycle in SQLite and preserves immutable usage ledger on DELETE", async () => {
    const createOut = await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-crud-001",
        flagKey: "checkout.new_flow",
        rolloutPct: 50,
        salt: "checkout_salt_v1",
        variants: ["control", "treatment_a", "treatment_b"],
        allowlistSubjects: ["vip_user_1"],
      },
    });
    expect(createOut.passed).toBe(false);
    expect(createOut.res.status).toBe(201);
    const created = createOut.res.json<{
      featureId: string;
      record: { id: string; flag_key: string; rollout_pct: number; version: number };
      cloudEvent: { specversion: string; type: string };
    }>();
    expect(created.featureId).toBe(F25_FEATURE_ID);
    expect(created.record.flag_key).toBe("checkout.new_flow");
    expect(created.record.rollout_pct).toBe(50);
    expect(created.record.version).toBe(1);
    expect(created.cloudEvent.specversion).toBe("1.0");

    const getOut = await invokeRoute(route, {
      method: "GET",
      path: `${F25_API_BASE}/${created.record.id}`,
      apiKey: tenantAKey,
    });
    expect(getOut.res.status).toBe(200);

    const listOut = await invokeRoute(route, {
      method: "GET",
      path: `${F25_API_BASE}?limit=10`,
      apiKey: tenantAKey,
    });
    expect(listOut.res.status).toBe(200);
    expect(listOut.res.json<{ items: unknown[] }>().items.length).toBe(1);

    const patchOut = await invokeRoute(route, {
      method: "PATCH",
      path: `${F25_API_BASE}/${created.record.id}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, rolloutPct: 75 },
    });
    expect(patchOut.res.status).toBe(200);
    expect(patchOut.res.json<{ record: { rollout_pct: number; version: number } }>().record.rollout_pct).toBe(75);
    expect(patchOut.res.json<{ record: { version: number } }>().record.version).toBe(2);

    const usageBeforeDelete = getTenantUsageTotal(db, "tenant_a", F25_FEATURE_ID);
    expect(usageBeforeDelete).toBeGreaterThanOrEqual(2);

    const deleteOut = await invokeRoute(route, {
      method: "DELETE",
      path: `${F25_API_BASE}/${created.record.id}`,
      apiKey: tenantAKey,
    });
    expect(deleteOut.res.status).toBe(200);

    const usageAfterDelete = getTenantUsageTotal(db, "tenant_a", F25_FEATURE_ID);
    expect(usageAfterDelete).toBeGreaterThanOrEqual(usageBeforeDelete);

    const missingOut = await invokeRoute(route, {
      method: "GET",
      path: `${F25_API_BASE}/${created.record.id}`,
      apiKey: tenantAKey,
    });
    expect(missingOut.res.status).toBe(404);
  });

  it("2. enforces MurmurHash3 determinism and uniform distribution across 1,000 subjects", () => {
    const h1 = murmurHash3_32("r16_default_salt:exp.search:user_42", 0);
    const h2 = murmurHash3_32("r16_default_salt:exp.search:user_42", 0);
    expect(h1).toBe(h2);

    let includedAt50 = 0;
    const total = 1_000;
    for (let i = 0; i < total; i++) {
      const hash = murmurHash3_32(`uniform_salt:exp.search:subject_${i}`, 0);
      const bucket = hashToBucket(hash);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(100);
      if (bucket < 50) {
        includedAt50 += 1;
      }
    }
    // Expect near 50% (between 42% and 58%) for 1,000 independent hashed subjects.
    expect(includedAt50).toBeGreaterThan(420);
    expect(includedAt50).toBeLessThan(580);
  });

  it("3. guarantees sticky bucketing invariance across repeated evaluations", async () => {
    await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-sticky-001",
        flagKey: "sticky.exp",
        rolloutPct: 50,
        salt: "sticky_salt_v1",
      },
    });

    const first = await invokeRoute(route, {
      method: "POST",
      path: `${F25_API_BASE}/evaluate`,
      apiKey: tenantAKey,
      body: { flagKey: "sticky.exp", subjectKey: "user_sticky_99" },
    });
    const firstJson = first.res.json<{
      enabled: boolean;
      variant: string;
      bucket: number;
      hashValue: number;
    }>();

    for (let i = 0; i < 5; i++) {
      const next = await invokeRoute(route, {
        method: "POST",
        path: `${F25_API_BASE}/evaluate`,
        apiKey: tenantAKey,
        body: { flagKey: "sticky.exp", subjectKey: "user_sticky_99" },
      });
      const nextJson = next.res.json<{
        enabled: boolean;
        variant: string;
        bucket: number;
        hashValue: number;
      }>();
      expect(nextJson.enabled).toBe(firstJson.enabled);
      expect(nextJson.variant).toBe(firstJson.variant);
      expect(nextJson.bucket).toBe(firstJson.bucket);
      expect(nextJson.hashValue).toBe(firstJson.hashValue);
    }
  });

  it("4. applies allowlist override even at 0% rollout", async () => {
    await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-allow-001",
        flagKey: "beta.feature",
        rolloutPct: 0,
        allowlistSubjects: ["beta_tester_1"],
        variants: ["control", "beta_on"],
      },
    });

    const allowedOut = await invokeRoute(route, {
      method: "POST",
      path: `${F25_API_BASE}/evaluate`,
      apiKey: tenantAKey,
      body: { flagKey: "beta.feature", subjectKey: "beta_tester_1" },
    });
    expect(allowedOut.res.status).toBe(200);
    const allowed = allowedOut.res.json<{ enabled: boolean; reason: string; variant: string }>();
    expect(allowed.enabled).toBe(true);
    expect(allowed.reason).toBe("allowlist_override");
    expect(allowed.variant).toBe("beta_on");

    const regularOut = await invokeRoute(route, {
      method: "POST",
      path: `${F25_API_BASE}/evaluate`,
      apiKey: tenantAKey,
      body: { flagKey: "beta.feature", subjectKey: "regular_user_1" },
    });
    expect(regularOut.res.json<{ enabled: boolean; reason: string }>().enabled).toBe(false);
    expect(regularOut.res.json<{ reason: string }>().reason).toBe("rollout_excluded");
  });

  it("5. enforces kill-switch overriding both 100% rollout and allowlist", async () => {
    const createOut = await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-kill-001",
        flagKey: "risky.rollout",
        rolloutPct: 100,
        allowlistSubjects: ["vip_user"],
      },
    });
    const flagId = createOut.res.json<{ record: { id: string } }>().record.id;

    const killOut = await invokeRoute(route, {
      method: "PATCH",
      path: `${F25_API_BASE}/${flagId}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, status: "killed" },
    });
    expect(killOut.res.status).toBe(200);

    const evalOut = await invokeRoute(route, {
      method: "POST",
      path: `${F25_API_BASE}/evaluate`,
      apiKey: tenantAKey,
      body: { flagKey: "risky.rollout", subjectKey: "vip_user" },
    });
    const evalJson = evalOut.res.json<{ enabled: boolean; reason: string; variant: string }>();
    expect(evalJson.enabled).toBe(false);
    expect(evalJson.reason).toBe("kill_switch");
    expect(evalJson.variant).toBe("control");
  });

  it("6. meets < 2ms local SDK evaluation SLA from read-through cache", async () => {
    await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-sla-001",
        flagKey: "fast.flag",
        rolloutPct: 50,
      },
    });

    // Warm evaluation
    const warm = await invokeRoute(route, {
      method: "POST",
      path: `${F25_API_BASE}/evaluate`,
      apiKey: tenantAKey,
      body: { flagKey: "fast.flag", subjectKey: "user_sla" },
    });
    expect(warm.res.status).toBe(200);

    const start = performance.now();
    const res = await invokeRoute(route, {
      method: "POST",
      path: `${F25_API_BASE}/evaluate`,
      apiKey: tenantAKey,
      body: { flagKey: "fast.flag", subjectKey: "user_sla" },
    });
    const elapsedMs = performance.now() - start;
    const payload = res.res.json<{ cacheHit: boolean; evaluationLatencyMs: number }>();
    expect(payload.cacheHit).toBe(true);
    expect(payload.evaluationLatencyMs).toBeLessThan(2);
    expect(elapsedMs).toBeLessThan(25);
  });

  it("7. returns 409 on optimistic locking stale expectedVersion", async () => {
    const createOut = await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-lock-001",
        flagKey: "lock.flag",
        rolloutPct: 10,
      },
    });
    const flagId = createOut.res.json<{ record: { id: string } }>().record.id;

    const firstPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F25_API_BASE}/${flagId}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, rolloutPct: 25 },
    });
    expect(firstPatch.res.status).toBe(200);

    const stalePatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F25_API_BASE}/${flagId}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, rolloutPct: 90 },
    });
    expect(stalePatch.res.status).toBe(409);
    expect(stalePatch.res.json<{ code: string }>().code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("8. replays matching idempotency key (200) and rejects mismatched payload (409)", async () => {
    const body = {
      idempotencyKey: "f25-idem-001",
      flagKey: "idem.flag",
      rolloutPct: 30,
    };
    const first = await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body,
    });
    expect(first.res.status).toBe(201);

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body,
    });
    expect(replay.res.status).toBe(200);
    expect(replay.res.json<{ replayed: boolean }>().replayed).toBe(true);
    expect(replay.res.json<{ record: { id: string } }>().record.id).toBe(
      first.res.json<{ record: { id: string } }>().record.id,
    );

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: { ...body, rolloutPct: 80 },
    });
    expect(conflict.res.status).toBe(409);
    expect(conflict.res.json<{ code: string }>().code).toBe("IDEMPOTENCY_KEY_CONFLICT");
  });

  it("9. prevents cross-tenant IDOR access with 404", async () => {
    const createOut = await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-idor-001",
        flagKey: "tenant.a.secret",
        rolloutPct: 100,
      },
    });
    const flagId = createOut.res.json<{ record: { id: string } }>().record.id;

    const getB = await invokeRoute(route, {
      method: "GET",
      path: `${F25_API_BASE}/${flagId}`,
      apiKey: tenantBKey,
    });
    expect(getB.res.status).toBe(404);

    const patchB = await invokeRoute(route, {
      method: "PATCH",
      path: `${F25_API_BASE}/${flagId}`,
      apiKey: tenantBKey,
      body: { expectedVersion: 1, status: "killed" },
    });
    expect(patchB.res.status).toBe(404);

    const deleteB = await invokeRoute(route, {
      method: "DELETE",
      path: `${F25_API_BASE}/${flagId}`,
      apiKey: tenantBKey,
    });
    expect(deleteB.res.status).toBe(404);
  });

  it("10. rejects spoofed identity headers with 403", async () => {
    const spoofed = await invokeRoute(route, {
      method: "GET",
      path: `${F25_API_BASE}/health`,
      apiKey: tenantAKey,
      extraHeaders: { "x-tenant-id": "tenant_b" },
    });
    expect(spoofed.res.status).toBe(403);
  });

  it("11. enforces per-tenant rate limiting with 429 and Retry-After header", async () => {
    const limitedRoute = createFeatureFlagsRoute({ db, rateLimitCapacity: 2 });
    const reqOpts = {
      method: "POST",
      path: `${F25_API_BASE}/evaluate`,
      apiKey: tenantAKey,
      body: { flagKey: "missing.flag", subjectKey: "u1" },
    };
    expect((await invokeRoute(limitedRoute, reqOpts)).res.status).toBe(200);
    expect((await invokeRoute(limitedRoute, reqOpts)).res.status).toBe(200);
    const third = await invokeRoute(limitedRoute, reqOpts);
    expect(third.res.status).toBe(429);
    expect(third.res.headers["retry-after"]).toBeDefined();
  });

  it("12. returns [SES-2] OWN14_PROVIDER_UNAVAILABLE envelope when flag store is degraded", async () => {
    const degradedOut = await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-degraded-001",
        flagKey: "degraded.flag",
        rolloutPct: 20,
        simulateFlagStoreDegraded: true,
      },
    });
    expect(degradedOut.res.status).toBe(201);
    const json = degradedOut.res.json<{
      record: { degraded_fallback_used: number };
      errorEnvelope: { code: string; degraded_fallback_used: boolean; correlation_id: string };
    }>();
    expect(json.record.degraded_fallback_used).toBe(1);
    expect(json.errorEnvelope.code).toBe("OWN14_PROVIDER_UNAVAILABLE");
    expect(json.errorEnvelope.degraded_fallback_used).toBe(true);
    expect(json.errorEnvelope.correlation_id).toContain("corr_");
  });

  it("13. detects SHA-256 audit chain tampering", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F25_API_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-audit-001",
        flagKey: "audit.flag",
        rolloutPct: 40,
      },
    });
    const flagId = created.res.json<{ record: { id: string } }>().record.id;

    const okAudit = await invokeRoute(route, {
      method: "GET",
      path: `${F25_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(okAudit.res.status).toBe(200);
    expect(okAudit.res.json<{ ok: boolean }>().ok).toBe(true);

    // Tamper directly with audit_checksum in SQLite.
    db.prepare(`UPDATE advance_grok_experiment_assignments_f25 SET audit_checksum = ? WHERE id = ?`).run(
      "deadbeef".repeat(8),
      flagId,
    );

    const brokenAudit = await invokeRoute(route, {
      method: "GET",
      path: `${F25_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(brokenAudit.res.status).toBe(409);
    expect(brokenAudit.res.json<{ ok: boolean; brokenAtId: string }>().ok).toBe(false);
    expect(brokenAudit.res.json<{ brokenAtId: string }>().brokenAtId).toBe(flagId);
  });

  it("14. streams SSE events on GET .../:id/stream and supports /api/v2/r15-f25 alias", async () => {
    const created = await invokeRoute(route, {
      method: "POST",
      path: F25_ALIAS_BASE,
      apiKey: tenantAKey,
      body: {
        idempotencyKey: "f25-alias-001",
        flagKey: "alias.stream.flag",
        rolloutPct: 60,
      },
    });
    expect(created.res.status).toBe(201);
    const flagId = created.res.json<{ record: { id: string } }>().record.id;

    const healthAlias = await invokeRoute(route, {
      method: "GET",
      path: `${F25_ALIAS_BASE}/healthz`,
      apiKey: tenantAKey,
    });
    expect(healthAlias.res.status).toBe(200);

    const sseOut = await invokeRoute(route, {
      method: "GET",
      path: `${F25_ALIAS_BASE}/${flagId}/stream`,
      apiKey: tenantAKey,
    });
    expect(sseOut.res.status).toBe(200);
    expect(sseOut.res.headers["content-type"]).toContain("text/event-stream");
    expect(sseOut.res.body).toContain("event: flag.snapshot");
    expect(sseOut.res.body).toContain("event: flag.ready");

    const unmatched = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/other-feature",
      apiKey: tenantAKey,
    });
    expect(unmatched.passed).toBe(true);
  });
});
