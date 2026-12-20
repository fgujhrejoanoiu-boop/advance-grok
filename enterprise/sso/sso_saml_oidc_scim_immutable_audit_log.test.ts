import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch6Db,
} from "../../server/prod/batch6-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createSsoScimRoute } from "../../server/routes/sso-saml-oidc-scim-immutable-audit-log.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F27_ALIAS_BASE,
  F27_API_BASE,
  F27_FEATURE_ID,
} from "./sso_saml_oidc_scim_immutable_audit_log_schema.ts";
import {
  resolveF27SigningSecret,
  signSsoAssertion,
} from "./sso_saml_oidc_scim_immutable_audit_log_service.ts";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  headersSent: boolean;
  writableEnded: boolean;
  json(): Record<string, unknown>;
}

function createMockResponse(): MockResponse {
  const res: MockResponse = {
    statusCode: 200,
    headers: {},
    body: "",
    headersSent: false,
    writableEnded: false,
    json() {
      return JSON.parse(res.body) as Record<string, unknown>;
    },
  };
  const proto = {
    setHeader(name: string, value: string | number | readonly string[]) {
      res.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        res.body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      (this as unknown as { headersSent: boolean }).headersSent = true;
      (this as unknown as { writableEnded: boolean }).writableEnded = true;
    },
  };
  return Object.assign(res, proto);
}

async function callRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; res: MockResponse }> {
  const url = new URL(`http://127.0.0.1:8787${options.path}`);
  const rawHeaders: Record<string, string> = {};
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      rawHeaders[k.toLowerCase()] = v;
    }
  }
  const req = {
    method: options.method,
    url: `${url.pathname}${url.search}`,
    headers: rawHeaders,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const mockRes = createMockResponse();
  const bodyStr =
    options.body === undefined
      ? ""
      : typeof options.body === "string"
        ? options.body
        : JSON.stringify(options.body);

  const ctx: RouteContext = {
    req,
    res: mockRes as unknown as ServerResponse,
    url,
    path: url.pathname,
    method: options.method,
    auth: {
      mode: "token",
      authenticated: false,
      owner: false,
      roles: [],
    } as unknown as RouteContext["auth"],
    json(res: ServerResponse, status: number, payload: unknown) {
      (res as unknown as { statusCode: number }).statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(payload));
    },
    async readBody() {
      return bodyStr;
    },
  };

  const out = await handler(ctx);
  return { passed: out === PASS, res: mockRes };
}

function makeSyncPayload(overrides?: Partial<Record<string, unknown>>) {
  return {
    schemaVersion: "contracts.auth.rebac.grpc.v1",
    idempotencyKey: "scim-sync-0001",
    protocol: "scim2",
    idpIssuer: "https://idp.acme.example",
    externalGroupId: "grp-engineering",
    targetResource: "workspace:eng-core",
    members: [
      { userId: "usr-alice", email: "alice@acme.example", role: "admin" },
      { userId: "usr-bob", email: "bob@acme.example", role: "editor" },
    ],
    ...overrides,
  };
}

describe("R15-F27 SSO (SAML/OIDC), SCIM & Immutable Audit Log", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;
  const testEnv: Record<string, string | undefined> = {
    ADVANCE_GROK_F27_SSO_SECRET: "test-f27-sso-signing-secret-with-at-least-32-chars",
  };

  beforeEach(() => {
    db = openBatch6Db(":memory:");
    route = createSsoScimRoute({ db, env: testEnv, rateLimitCapacity: 5 });
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
  });

  it("1. returns PASS for unmatched routes", async () => {
    const out = await callRoute(route, {
      method: "GET",
      path: "/api/v2/some-other-endpoint",
      headers: { Authorization: `Bearer ${tenantAKey}` },
    });
    expect(out.passed).toBe(true);
  });

  it("2. serves health and healthz with feature metadata", async () => {
    const h1 = await callRoute(route, {
      method: "GET",
      path: `${F27_API_BASE}/health`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
    });
    expect(h1.res.statusCode).toBe(200);
    expect(h1.res.json().featureId).toBe(F27_FEATURE_ID);
    expect(h1.res.json().auditChainValid).toBe(true);

    const h2 = await callRoute(route, {
      method: "GET",
      path: `${F27_API_BASE}/healthz`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
    });
    expect(h2.res.statusCode).toBe(200);
  });

  it("3. atomically persists SCIM sync + R22 ReBAC tuples within <50ms SLA", async () => {
    const created = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload(),
    });
    expect(created.res.statusCode).toBe(201);
    const body = created.res.json();
    expect(body.tupleCount).toBe(2);
    expect(Number(body.propagationMs)).toBeLessThan(50);
    expect(body.slaMet).toBe(true);

    const record = body.record as { id: string; status: string; version: number };
    expect(record.status).toBe("synced");
    expect(record.version).toBe(1);

    const fetched = await callRoute(route, {
      method: "GET",
      path: `${F27_API_BASE}/${record.id}`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
    });
    expect(fetched.res.statusCode).toBe(200);
    expect((fetched.res.json().tuples as unknown[]).length).toBe(2);
  });

  it("4. checks ReBAC tuple allowed and denied accurately", async () => {
    await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload(),
    });

    const allowed = await callRoute(route, {
      method: "POST",
      path: `${F27_API_BASE}/rebac/check`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: {
        subjectId: "usr-alice",
        relation: "admin",
        objectRef: "workspace:eng-core",
      },
    });
    expect(allowed.res.statusCode).toBe(200);
    expect(allowed.res.json().allowed).toBe(true);

    const denied = await callRoute(route, {
      method: "POST",
      path: `${F27_API_BASE}/rebac/check`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: {
        subjectId: "usr-bob",
        relation: "owner",
        objectRef: "workspace:eng-core",
      },
    });
    expect(denied.res.statusCode).toBe(200);
    expect(denied.res.json().allowed).toBe(false);
  });

  it("5. verifies valid SAML/OIDC HMAC-SHA256 assertion signature", async () => {
    const expEpochSec = Math.floor(Date.now() / 1000) + 3600;
    const payload = {
      protocol: "oidc" as const,
      issuer: "https://idp.acme.example",
      subject: "usr-alice",
      audience: "tenant:tenant-a",
      expEpochSec,
    };
    const signatureHex = signSsoAssertion(payload, resolveF27SigningSecret(testEnv));

    const res = await callRoute(route, {
      method: "POST",
      path: `${F27_API_BASE}/sso/verify`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: { ...payload, signatureHex },
    });
    expect(res.res.statusCode).toBe(200);
    expect(res.res.json().valid).toBe(true);
  });

  it("6. rejects tampered or expired SSO assertions with 401", async () => {
    const expEpochSec = Math.floor(Date.now() / 1000) + 3600;
    const payload = {
      protocol: "saml2" as const,
      issuer: "https://idp.acme.example",
      subject: "usr-alice",
      audience: "tenant:tenant-a",
      expEpochSec,
    };
    const validSig = signSsoAssertion(payload, resolveF27SigningSecret(testEnv));
    const tamperedSig = `${validSig.slice(0, -1)}${validSig.endsWith("0") ? "1" : "0"}`;

    const tampered = await callRoute(route, {
      method: "POST",
      path: `${F27_API_BASE}/sso/verify`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: { ...payload, signatureHex: tamperedSig },
    });
    expect(tampered.res.statusCode).toBe(401);

    const expiredPayload = {
      protocol: "oidc" as const,
      issuer: "https://idp.acme.example",
      subject: "usr-alice",
      audience: "tenant:tenant-a",
      expEpochSec: Math.floor(Date.now() / 1000) - 60,
    };
    const expiredSig = signSsoAssertion(expiredPayload, resolveF27SigningSecret(testEnv));
    const expired = await callRoute(route, {
      method: "POST",
      path: `${F27_API_BASE}/sso/verify`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: { ...expiredPayload, signatureHex: expiredSig },
    });
    expect(expired.res.statusCode).toBe(401);
  });

  it("7. supports optimistic locking PATCH and returns 409 on stale version", async () => {
    const created = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload(),
    });
    const recordId = (created.res.json().record as { id: string }).id;

    const updated = await callRoute(route, {
      method: "PATCH",
      path: `${F27_API_BASE}/${recordId}`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: {
        expectedVersion: 1,
        status: "paused",
      },
    });
    expect(updated.res.statusCode).toBe(200);
    expect((updated.res.json().record as { version: number }).version).toBe(2);

    const stale = await callRoute(route, {
      method: "PATCH",
      path: `${F27_API_BASE}/${recordId}`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: {
        expectedVersion: 1,
        status: "synced",
      },
    });
    expect(stale.res.statusCode).toBe(409);
    expect(stale.res.json().code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("8. replays idempotent POST with 200 and rejects mismatched payload with 409", async () => {
    const first = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload({ idempotencyKey: "idem-key-1" }),
    });
    expect(first.res.statusCode).toBe(201);

    const replay = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload({ idempotencyKey: "idem-key-1" }),
    });
    expect(replay.res.statusCode).toBe(200);
    expect(replay.res.json().replayed).toBe(true);

    const conflict = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload({
        idempotencyKey: "idem-key-1",
        targetResource: "workspace:different",
      }),
    });
    expect(conflict.res.statusCode).toBe(409);
  });

  it("9. isolates cross-tenant access (IDOR 404)", async () => {
    const created = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload(),
    });
    const recordId = (created.res.json().record as { id: string }).id;

    const crossRead = await callRoute(route, {
      method: "GET",
      path: `${F27_API_BASE}/${recordId}`,
      headers: { Authorization: `Bearer ${tenantBKey}` },
    });
    expect(crossRead.res.statusCode).toBe(404);

    const crossCheck = await callRoute(route, {
      method: "POST",
      path: `${F27_API_BASE}/rebac/check`,
      headers: { Authorization: `Bearer ${tenantBKey}` },
      body: {
        subjectId: "usr-alice",
        relation: "admin",
        objectRef: "workspace:eng-core",
      },
    });
    expect(crossCheck.res.statusCode).toBe(200);
    expect(crossCheck.res.json().allowed).toBe(false);
  });

  it("10. rejects spoofed x-tenant-id headers with 403", async () => {
    const res = await callRoute(route, {
      method: "GET",
      path: `${F27_API_BASE}/health`,
      headers: {
        Authorization: `Bearer ${tenantAKey}`,
        "X-Tenant-Id": "tenant-b",
      },
    });
    expect(res.res.statusCode).toBe(403);
  });

  it("11. enforces per-tenant token bucket rate limit with 429", async () => {
    let hit429 = false;
    for (let i = 0; i < 8; i += 1) {
      const res = await callRoute(route, {
        method: "POST",
        path: F27_API_BASE,
        headers: { Authorization: `Bearer ${tenantAKey}` },
        body: makeSyncPayload({ idempotencyKey: `rate-key-${i}` }),
      });
      if (res.res.statusCode === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  });

  it("12. returns [SES-2] OWN19_PROVIDER_UNAVAILABLE degraded fallback when IdP is degraded", async () => {
    const res = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload({
        idempotencyKey: "degraded-sync-01",
        simulateIdpDegraded: true,
      }),
    });
    expect(res.res.statusCode).toBe(201);
    const body = res.res.json();
    const record = body.record as { degradedFallbackUsed: boolean; status: string };
    expect(record.degradedFallbackUsed).toBe(true);
    expect(record.status).toBe("paused");
    const degradedError = body.degradedError as { code: string; degraded_fallback_used: boolean };
    expect(degradedError.code).toBe("OWN19_PROVIDER_UNAVAILABLE");
    expect(degradedError.degraded_fallback_used).toBe(true);
  });

  it("13. detects tampered audit checksums via /audit/verify", async () => {
    const created = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload({ idempotencyKey: "audit-chain-01" }),
    });
    const recordId = (created.res.json().record as { id: string }).id;

    const okAudit = await callRoute(route, {
      method: "GET",
      path: `${F27_API_BASE}/audit/verify`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
    });
    expect(okAudit.res.statusCode).toBe(200);
    expect(okAudit.res.json().valid).toBe(true);

    db.prepare(
      `UPDATE advance_grok_enterprise_scim_sync_f27 SET audit_checksum = 'deadbeef' WHERE id = ?`,
    ).run(recordId);

    const tamperedAudit = await callRoute(route, {
      method: "GET",
      path: `${F27_API_BASE}/audit/verify`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
    });
    expect(tamperedAudit.res.statusCode).toBe(409);
    expect(tamperedAudit.res.json().valid).toBe(false);
    expect(tamperedAudit.res.json().brokenAtId).toBe(recordId);
  });

  it("14. streams SSE events on GET /:id/stream", async () => {
    const created = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload({ idempotencyKey: "sse-sync-01" }),
    });
    const recordId = (created.res.json().record as { id: string }).id;

    const stream = await callRoute(route, {
      method: "GET",
      path: `${F27_API_BASE}/${recordId}/stream`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
    });
    expect(stream.res.statusCode).toBe(200);
    expect(stream.res.headers["content-type"]).toContain("text/event-stream");
    expect(stream.res.body).toContain("event: scim.sync.snapshot");
    expect(stream.res.body).toContain("event: scim.sync.audit");
    expect(stream.res.body).toContain("event: scim.sync.complete");
  });

  it("15. cascades ReBAC tuple delete while keeping immutable usage ledger intact", async () => {
    const created = await callRoute(route, {
      method: "POST",
      path: F27_API_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload({ idempotencyKey: "del-sync-01" }),
    });
    const recordId = (created.res.json().record as { id: string }).id;

    const usageBefore = getTenantUsageTotal(db, "tenant-a", F27_FEATURE_ID);
    expect(usageBefore).toBe(2);

    const del = await callRoute(route, {
      method: "DELETE",
      path: `${F27_API_BASE}/${recordId}`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
    });
    expect(del.res.statusCode).toBe(200);
    expect(del.res.json().deleted).toBe(true);

    const tupleCheck = await callRoute(route, {
      method: "POST",
      path: `${F27_API_BASE}/rebac/check`,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: {
        subjectId: "usr-alice",
        relation: "admin",
        objectRef: "workspace:eng-core",
      },
    });
    expect(tupleCheck.res.json().allowed).toBe(false);

    const usageAfter = getTenantUsageTotal(db, "tenant-a", F27_FEATURE_ID);
    expect(usageAfter).toBe(2);
  });

  it("16. supports /api/v2/r15-f27 alias base path", async () => {
    const created = await callRoute(route, {
      method: "POST",
      path: F27_ALIAS_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
      body: makeSyncPayload({ idempotencyKey: "alias-sync-01" }),
    });
    expect(created.res.statusCode).toBe(201);

    const list = await callRoute(route, {
      method: "GET",
      path: F27_ALIAS_BASE,
      headers: { Authorization: `Bearer ${tenantAKey}` },
    });
    expect(list.res.statusCode).toBe(200);
    expect((list.res.json().items as unknown[]).length).toBe(1);
  });
});
