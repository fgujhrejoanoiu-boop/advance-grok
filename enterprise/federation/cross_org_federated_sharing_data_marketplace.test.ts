import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch8Db,
} from "../../server/prod/batch8-runtime.ts";
import { createFederationLinkRoute } from "../../server/routes/cross-org-federated-sharing-data-marketplace.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F37_ALIAS_BASE,
  F37_API_BASE,
  F37_CONTRACT,
  F37_FEATURE_ID,
  F37_SLA_NEGOTIATION_MS,
} from "./cross_org_federated_sharing_data_marketplace_schema.ts";

const SIGNING_SECRET = "kestrel-f37-federation-hmac-key-0123456789abcdef";

interface MockResponseResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
  headers: Record<string, string>;
}

function createHarness(options?: { rateLimitCapacity?: number }) {
  const db: DatabaseSync = openBatch8Db();
  const env = { ADVANCE_GROK_SIGNING_SECRET: SIGNING_SECRET };
  const route = createFederationLinkRoute({
    db,
    env,
    rateLimitCapacity: options?.rateLimitCapacity ?? 30,
  });

  const tenantAKey = provisionApiKey(db, {
    tenantId: "tenant_alpha",
    actorId: "actor_alpha",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;

  const tenantBKey = provisionApiKey(db, {
    tenantId: "tenant_beta",
    actorId: "actor_beta",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;

  async function request(params: {
    method: string;
    path: string;
    apiKey?: string;
    body?: unknown;
    headers?: Record<string, string>;
  }): Promise<{ passed: boolean; res: MockResponseResult }> {
    const reqHeaders: Record<string, string> = { ...params.headers };
    if (params.apiKey) {
      reqHeaders["x-api-key"] = params.apiKey;
    }

    const resHeaders: Record<string, string> = {};
    let statusCode = 200;
    let rawText = "";
    let parsedBody: Record<string, unknown> = {};
    let headersSent = false;
    let writableEnded = false;

    const mockRes = {
      get statusCode() {
        return statusCode;
      },
      set statusCode(code: number) {
        statusCode = code;
      },
      get headersSent() {
        return headersSent;
      },
      get writableEnded() {
        return writableEnded;
      },
      setHeader(name: string, value: string | number | readonly string[]) {
        resHeaders[name.toLowerCase()] = Array.isArray(value)
          ? value.join(",")
          : String(value);
        return this;
      },
      writeHead(code: number, hdrs?: Record<string, string | number>) {
        statusCode = code;
        headersSent = true;
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) {
            resHeaders[k.toLowerCase()] = String(v);
          }
        }
        return this;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          rawText += String(chunk);
        }
        headersSent = true;
        writableEnded = true;
        return this;
      },
    } as unknown as ServerResponse;

    const mockReq = {
      method: params.method,
      url: params.path,
      headers: reqHeaders,
    } as unknown as IncomingMessage;

    const fullUrl = new URL(`http://127.0.0.1:8787${params.path}`);
    const ctx: RouteContext = {
      req: mockReq,
      res: mockRes,
      url: fullUrl,
      path: fullUrl.pathname,
      method: params.method,
      auth: null as unknown as RouteContext["auth"],
      json: (_r, code, payload) => {
        statusCode = code;
        parsedBody = payload as Record<string, unknown>;
        rawText = JSON.stringify(payload);
        resHeaders["content-type"] = "application/json; charset=utf-8";
        headersSent = true;
        writableEnded = true;
      },
      readBody: async () => params.body ?? {},
    };

    const outcome = await route(ctx);
    return {
      passed: outcome === PASS,
      res: {
        status: statusCode,
        body: parsedBody,
        rawText,
        headers: resHeaders,
      },
    };
  }

  return { db, tenantAKey, tenantBKey, request };
}

function buildValidPayload(overrides?: Record<string, unknown>) {
  return {
    schemaVersion: F37_CONTRACT,
    idempotencyKey: "fed-key-001",
    partnerOrgId: "org_partner_acme",
    requestedCapabilities: ["delta_sync", "parquet_export", "sql_pushdown"],
    supportedCapabilities: ["sql_pushdown", "delta_sync", "iceberg_read"],
    rebacScope: "read_dataset",
    ttlHours: 48,
    ...overrides,
  };
}

describe("R15-F37 Cross-Org Federated Sharing & Data Marketplace", () => {
  it("serves /health and /healthz with contract metadata", async () => {
    const h = createHarness();
    const health = await h.request({
      method: "GET",
      path: `${F37_API_BASE}/health`,
      apiKey: h.tenantAKey,
    });
    expect(health.passed).toBe(false);
    expect(health.res.status).toBe(200);
    expect(health.res.body.featureId).toBe(F37_FEATURE_ID);
    expect(health.res.body.contract).toBe(F37_CONTRACT);
    expect(health.res.body.status).toBe("ok");
    expect(health.res.body.slaThresholdMs).toBe(F37_SLA_NEGOTIATION_MS);

    const healthz = await h.request({
      method: "GET",
      path: `${F37_API_BASE}/healthz`,
      apiKey: h.tenantAKey,
    });
    expect(healthz.res.status).toBe(200);
  });

  it("supports full create, read, list, and delete CRUD lifecycle", async () => {
    const h = createHarness();
    const created = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload(),
    });
    expect(created.res.status).toBe(201);
    expect(created.res.body.idempotentReplay).toBe(false);
    const link = created.res.body.link as Record<string, unknown>;
    const linkId = String(link.id);
    expect(link.partnerOrgId).toBe("org_partner_acme");
    expect(link.status).toBe("negotiated");

    const fetched = await h.request({
      method: "GET",
      path: `${F37_API_BASE}/${linkId}`,
      apiKey: h.tenantAKey,
    });
    expect(fetched.res.status).toBe(200);
    expect((fetched.res.body.link as Record<string, unknown>).id).toBe(linkId);

    const listed = await h.request({
      method: "GET",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
    });
    expect(listed.res.status).toBe(200);
    expect(listed.res.body.count).toBe(1);

    const deleted = await h.request({
      method: "DELETE",
      path: `${F37_API_BASE}/${linkId}`,
      apiKey: h.tenantAKey,
    });
    expect(deleted.res.status).toBe(200);
    expect(deleted.res.body.deleted).toBe(true);

    const afterDelete = await h.request({
      method: "GET",
      path: `${F37_API_BASE}/${linkId}`,
      apiKey: h.tenantAKey,
    });
    expect(afterDelete.res.status).toBe(404);
  });

  it("computes capability intersection within < 50ms negotiation SLA", async () => {
    const h = createHarness();
    const created = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({
        requestedCapabilities: ["sql_pushdown", "delta_sync", "delta_sync", "graph_api"],
        supportedCapabilities: ["delta_sync", "sql_pushdown", "iceberg_read"],
      }),
    });
    expect(created.res.status).toBe(201);
    const link = created.res.body.link as Record<string, unknown>;
    const result = link.result as Record<string, unknown>;
    expect(link.negotiatedCapabilities).toEqual(["delta_sync", "sql_pushdown"]);
    expect(result.rejectedCapabilities).toEqual(["graph_api"]);
    expect(Number(result.negotiationLatencyMs)).toBeLessThan(F37_SLA_NEGOTIATION_MS);
    expect(result.slaPassed).toBe(true);
  });

  it("rejects empty capability intersection with 400 NO_COMMON_CAPABILITIES", async () => {
    const h = createHarness();
    const created = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({
        idempotencyKey: "fed-empty-001",
        requestedCapabilities: ["graph_api", "streaming_cdc"],
        supportedCapabilities: ["iceberg_read", "parquet_export"],
      }),
    });
    expect(created.res.status).toBe(400);
    expect(created.res.body.code).toBe("NO_COMMON_CAPABILITIES");
  });

  it("verifies valid HMAC handshake (200) and rejects tampered HMAC (401)", async () => {
    const h = createHarness();
    const created = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-hmac-001" }),
    });
    expect(created.res.status).toBe(201);
    const link = created.res.body.link as Record<string, unknown>;

    const okVerify = await h.request({
      method: "POST",
      path: `${F37_API_BASE}/handshake/verify`,
      apiKey: h.tenantAKey,
      body: {
        partnerOrgId: link.partnerOrgId,
        negotiatedCapabilities: link.negotiatedCapabilities,
        handshakeHmac: link.handshakeHmac,
      },
    });
    expect(okVerify.res.status).toBe(200);
    expect(okVerify.res.body.valid).toBe(true);

    const badHmac = `${String(link.handshakeHmac).slice(0, -1)}${
      String(link.handshakeHmac).endsWith("a") ? "b" : "a"
    }`;
    const badVerify = await h.request({
      method: "POST",
      path: `${F37_API_BASE}/handshake/verify`,
      apiKey: h.tenantAKey,
      body: {
        partnerOrgId: link.partnerOrgId,
        negotiatedCapabilities: link.negotiatedCapabilities,
        handshakeHmac: badHmac,
      },
    });
    expect(badVerify.res.status).toBe(401);
    expect(badVerify.res.body.code).toBe("INVALID_HANDSHAKE_HMAC");
  });

  it("replays identical idempotency key (200) and rejects payload drift (409)", async () => {
    const h = createHarness();
    const first = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-idem-001" }),
    });
    expect(first.res.status).toBe(201);
    const firstId = (first.res.body.link as Record<string, unknown>).id;

    const replay = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-idem-001" }),
    });
    expect(replay.res.status).toBe(200);
    expect(replay.res.body.idempotentReplay).toBe(true);
    expect((replay.res.body.link as Record<string, unknown>).id).toBe(firstId);

    const conflict = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({
        idempotencyKey: "fed-idem-001",
        ttlHours: 72,
      }),
    });
    expect(conflict.res.status).toBe(409);
    expect(conflict.res.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces optimistic locking on PATCH updates (200 and 409)", async () => {
    const h = createHarness();
    const created = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-patch-001" }),
    });
    const linkId = String((created.res.body.link as Record<string, unknown>).id);

    const updated = await h.request({
      method: "PATCH",
      path: `${F37_API_BASE}/${linkId}`,
      apiKey: h.tenantAKey,
      body: { expectedVersion: 1, status: "suspended" },
    });
    expect(updated.res.status).toBe(200);
    const updatedLink = updated.res.body.link as Record<string, unknown>;
    expect(updatedLink.status).toBe("suspended");
    expect(updatedLink.version).toBe(2);

    const stale = await h.request({
      method: "PATCH",
      path: `${F37_API_BASE}/${linkId}`,
      apiKey: h.tenantAKey,
      body: { expectedVersion: 1, status: "revoked" },
    });
    expect(stale.res.status).toBe(409);
    expect(stale.res.body.code).toBe("VERSION_CONFLICT");
  });

  it("isolates tenants against cross-tenant IDOR reads (404)", async () => {
    const h = createHarness();
    const created = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-idor-001" }),
    });
    const linkId = String((created.res.body.link as Record<string, unknown>).id);

    const idorRead = await h.request({
      method: "GET",
      path: `${F37_API_BASE}/${linkId}`,
      apiKey: h.tenantBKey,
    });
    expect(idorRead.res.status).toBe(404);
  });

  it("rejects spoofed x-tenant-id header with 403", async () => {
    const h = createHarness();
    const res = await h.request({
      method: "GET",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      headers: { "x-tenant-id": "tenant_beta" },
    });
    expect(res.res.status).toBe(403);
    expect(res.res.body.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("enforces per-tenant token-bucket rate limit with 429 and Retry-After", async () => {
    const h = createHarness({ rateLimitCapacity: 1 });
    const first = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-rl-001" }),
    });
    expect(first.res.status).toBe(201);

    const second = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-rl-002" }),
    });
    expect(second.res.status).toBe(429);
    expect(second.res.body.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(second.res.headers["retry-after"]).toBeDefined();
  });

  it("returns 503 SES-2 degraded fallback envelope when federation is degraded", async () => {
    const h = createHarness();
    const res = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({
        idempotencyKey: "fed-ses2-001",
        simulateFederationDegraded: true,
      }),
    });
    expect(res.res.status).toBe(503);
    const envelope = res.res.body.ses2Envelope as Record<string, unknown>;
    expect(envelope.retryable).toBe(true);
    expect(envelope.degraded_fallback_used).toBe(true);
  });

  it("streams SSE frames on GET /:id/stream", async () => {
    const h = createHarness();
    const created = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-sse-001" }),
    });
    const linkId = String((created.res.body.link as Record<string, unknown>).id);

    const stream = await h.request({
      method: "GET",
      path: `${F37_API_BASE}/${linkId}/stream`,
      apiKey: h.tenantAKey,
    });
    expect(stream.res.status).toBe(200);
    expect(stream.res.headers["content-type"]).toContain("text/event-stream");
    expect(stream.res.rawText).toContain("event: link.negotiated");
    expect(stream.res.rawText).toContain("event: handshake.signed");
    expect(stream.res.rawText).toContain("event: link.ready");
  });

  it("verifies SHA-256 audit chain and preserves immutable usage after DELETE", async () => {
    const h = createHarness();
    const first = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-audit-001" }),
    });
    const second = await h.request({
      method: "POST",
      path: F37_API_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({
        idempotencyKey: "fed-audit-002",
        partnerOrgId: "org_partner_globex",
      }),
    });
    expect(first.res.status).toBe(201);
    expect(second.res.status).toBe(201);

    const audit = await h.request({
      method: "GET",
      path: `${F37_API_BASE}/audit/verify`,
      apiKey: h.tenantAKey,
    });
    expect(audit.res.status).toBe(200);
    expect(audit.res.body.valid).toBe(true);
    expect(audit.res.body.recordCount).toBe(2);

    const usageBeforeDelete = getTenantUsageTotal(
      h.db,
      "tenant_alpha",
      F37_FEATURE_ID,
    );
    expect(usageBeforeDelete).toBe(4);

    const firstId = String((first.res.body.link as Record<string, unknown>).id);
    const del = await h.request({
      method: "DELETE",
      path: `${F37_API_BASE}/${firstId}`,
      apiKey: h.tenantAKey,
    });
    expect(del.res.status).toBe(200);

    const usageAfterDelete = getTenantUsageTotal(
      h.db,
      "tenant_alpha",
      F37_FEATURE_ID,
    );
    expect(usageAfterDelete).toBe(usageBeforeDelete);
  });

  it("serves identical endpoints under /api/v2/r15-f37 alias and passes unmatched paths", async () => {
    const h = createHarness();
    const aliasHealth = await h.request({
      method: "GET",
      path: `${F37_ALIAS_BASE}/health`,
      apiKey: h.tenantAKey,
    });
    expect(aliasHealth.passed).toBe(false);
    expect(aliasHealth.res.status).toBe(200);
    expect(aliasHealth.res.body.featureId).toBe(F37_FEATURE_ID);

    const aliasCreate = await h.request({
      method: "POST",
      path: F37_ALIAS_BASE,
      apiKey: h.tenantAKey,
      body: buildValidPayload({ idempotencyKey: "fed-alias-001" }),
    });
    expect(aliasCreate.res.status).toBe(201);

    const unmatched = await h.request({
      method: "GET",
      path: "/api/v2/unrelated/endpoint",
      apiKey: h.tenantAKey,
    });
    expect(unmatched.passed).toBe(true);
  });
});
