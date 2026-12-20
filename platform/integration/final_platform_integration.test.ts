import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openBatch8Db } from "../../server/prod/batch8-runtime.ts";
import { createPlatformIntegrationRoute } from "../../server/routes/final-platform-integration.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F40_ALIAS_BASE,
  F40_API_BASE,
  F40_CONTRACT,
  F40_FEATURE_ID,
} from "./final_platform_integration_schema.ts";

const SIGNING_SECRET = "kestrel-f40-platform-hmac-key-0123456789abcdef";

const F40_PERMISSIONS = [
  "platform:integration:read",
  "platform:integration:write",
] as const;

interface MockResponse {
  res: ServerResponse;
  getStatus: () => number;
  getBody: () => string;
  getJson: () => Record<string, unknown>;
  getHeaders: () => Map<string, string>;
}

function createMockResponse(): MockResponse {
  let status = 200;
  let body = "";
  const headers = new Map<string, string>();

  const mockRes = {
    get statusCode(): number {
      return status;
    },
    set statusCode(code: number) {
      status = code;
    },
    setHeader(name: string, value: string | number | readonly string[]): void {
      headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
    },
    writeHead(code: number, hdrs?: Record<string, string | number>): unknown {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers.set(k.toLowerCase(), String(v));
        }
      }
      return mockRes;
    },
    end(chunk?: string | Buffer): void {
      if (chunk !== undefined) {
        body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    },
  };

  return {
    res: mockRes as unknown as ServerResponse,
    getStatus: () => status,
    getBody: () => body,
    getJson: () => (body ? (JSON.parse(body) as Record<string, unknown>) : {}),
    getHeaders: () => headers,
  };
}

function createTestHarness(rateLimitCapacity = 25): {
  db: DatabaseSync;
  handler: ReturnType<typeof createPlatformIntegrationRoute>;
  keyA: string;
  keyB: string;
  invoke: (params: {
    method: string;
    path: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    body?: unknown;
  }) => Promise<MockResponse>;
} {
  const db = openBatch8Db(":memory:");
  const keyA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-alpha",
    roles: ["admin"],
    permissions: [...F40_PERMISSIONS],
  }).rawKey;
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-beta",
    roles: ["admin"],
    permissions: [...F40_PERMISSIONS],
  }).rawKey;

  const handler = createPlatformIntegrationRoute({
    db,
    env: { ADVANCE_GROK_SIGNING_SECRET: SIGNING_SECRET },
    rateLimitCapacity,
  });

  const invoke = async (params: {
    method: string;
    path: string;
    apiKey?: string;
    extraHeaders?: Record<string, string>;
    body?: unknown;
  }): Promise<MockResponse> => {
    const headers: Record<string, string> = {
      ...params.extraHeaders,
    };
    if (params.apiKey) {
      headers.authorization = `Bearer ${params.apiKey}`;
    }
    const mockReq = {
      method: params.method,
      url: params.path,
      headers,
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;

    const mockRes = createMockResponse();
    const url = new URL(params.path, "http://localhost");
    const ctx: RouteContext = {
      req: mockReq,
      res: mockRes.res,
      url,
      path: url.pathname,
      method: params.method,
      auth: { mode: "none", principal: null } as unknown as RouteContext["auth"],
      json: (res, statusCode, payload) => {
        res.statusCode = statusCode;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(payload));
      },
      readBody: async () => params.body ?? {},
    };

    const result = await handler(ctx);
    expect(result).not.toBe(PASS);
    return mockRes;
  };

  return { db, handler, keyA, keyB, invoke };
}

function validBindingBody(idempotencyKey = "idem-f40-1"): Record<string, unknown> {
  return {
    schemaVersion: F40_CONTRACT,
    idempotencyKey,
    targetPlatform: "P3_KESTREL_AGENTIC_OS",
    waveId: "wave-2-q8-28",
    participatingRepos: ["R40", "R11", "R38", "R03", "R15", "R25", "R07"],
    oidcIssuer: "https://idp.kestrel.example/oidc",
    requireStandaloneGuarantee: true,
  };
}

describe("R15-F40 Final Platform Integration", () => {
  it("1. returns healthy status on /health and /healthz", async () => {
    const { invoke, keyA } = createTestHarness();
    const h1 = await invoke({ method: "GET", path: `${F40_API_BASE}/health`, apiKey: keyA });
    const h2 = await invoke({ method: "GET", path: `${F40_API_BASE}/healthz`, apiKey: keyA });
    expect(h1.getStatus()).toBe(200);
    expect(h2.getStatus()).toBe(200);
    expect(h1.getJson().featureId).toBe(F40_FEATURE_ID);
    expect(h1.getJson().wave2Pipeline).toBe("R40 -> R11 -> R38 -> R03 -> R15 -> R25 -> R07");
  });

  it("2. creates a Wave 2 platform binding with standalone L1 guarantee", async () => {
    const { invoke, keyA } = createTestHarness();
    const res = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: validBindingBody("idem-create-1"),
    });
    expect(res.getStatus()).toBe(201);
    const json = res.getJson();
    const record = json.record as Record<string, unknown>;
    const result = record.result as Record<string, unknown>;
    const guarantee = result.standaloneGuarantee as Record<string, unknown>;
    expect(json.replayed).toBe(false);
    expect(record.standaloneVerified).toBe(true);
    expect(guarantee.verified).toBe(true);
    expect(guarantee.level).toBe("L1");
    expect(result.pipelineGraph).toBe("R40 -> R11 -> R38 -> R03 -> R15 -> R25 -> R07");
    expect(String(record.bindingAttestationHmac)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("3. supports full GET/LIST/PATCH/DELETE CRUD lifecycle", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: validBindingBody("idem-crud-1"),
    });
    const id = String((created.getJson().record as Record<string, unknown>).id);

    const fetched = await invoke({ method: "GET", path: `${F40_API_BASE}/${id}`, apiKey: keyA });
    expect(fetched.getStatus()).toBe(200);

    const listed = await invoke({ method: "GET", path: F40_API_BASE, apiKey: keyA });
    expect(listed.getStatus()).toBe(200);
    expect(listed.getJson().count).toBe(1);

    const patched = await invoke({
      method: "PATCH",
      path: `${F40_API_BASE}/${id}`,
      apiKey: keyA,
      body: { expectedVersion: 1, status: "canary" },
    });
    expect(patched.getStatus()).toBe(200);
    const patchedRecord = patched.getJson().record as Record<string, unknown>;
    expect(patchedRecord.status).toBe("canary");
    expect(patchedRecord.version).toBe(2);

    const deleted = await invoke({ method: "DELETE", path: `${F40_API_BASE}/${id}`, apiKey: keyA });
    expect(deleted.getStatus()).toBe(200);
    expect(deleted.getJson().deleted).toBe(true);

    const afterDelete = await invoke({ method: "GET", path: `${F40_API_BASE}/${id}`, apiKey: keyA });
    expect(afterDelete.getStatus()).toBe(404);
  });

  it("4. rejects binding with 400 MISSING_CANONICAL_R15_REPO when R15 is absent", async () => {
    const { invoke, keyA } = createTestHarness();
    const res = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: {
        ...validBindingBody("idem-no-r15"),
        participatingRepos: ["R40", "R11", "R38", "R03", "R25", "R07"],
      },
    });
    expect(res.getStatus()).toBe(400);
    expect(res.getJson().code).toBe("MISSING_CANONICAL_R15_REPO");
  });

  it("5. verifies valid HMAC binding attestation with 200", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: validBindingBody("idem-attest-ok"),
    });
    const hmac = String((created.getJson().record as Record<string, unknown>).bindingAttestationHmac);
    const verified = await invoke({
      method: "POST",
      path: `${F40_API_BASE}/attestation/verify`,
      apiKey: keyA,
      body: {
        targetPlatform: "P3_KESTREL_AGENTIC_OS",
        waveId: "wave-2-q8-28",
        bindingAttestationHmac: hmac,
      },
    });
    expect(verified.getStatus()).toBe(200);
    expect(verified.getJson().valid).toBe(true);
  });

  it("6. rejects tampered HMAC binding attestation with 401", async () => {
    const { invoke, keyA } = createTestHarness();
    const verified = await invoke({
      method: "POST",
      path: `${F40_API_BASE}/attestation/verify`,
      apiKey: keyA,
      body: {
        targetPlatform: "P3_KESTREL_AGENTIC_OS",
        waveId: "wave-2-q8-28",
        bindingAttestationHmac: "a".repeat(64),
      },
    });
    expect(verified.getStatus()).toBe(401);
    expect(verified.getJson().code).toBe("INVALID_BINDING_ATTESTATION");
  });

  it("7. replays identical idempotency request with 200 and replayed: true", async () => {
    const { invoke, keyA } = createTestHarness();
    const payload = validBindingBody("idem-replay-1");
    const first = await invoke({ method: "POST", path: F40_API_BASE, apiKey: keyA, body: payload });
    const second = await invoke({ method: "POST", path: F40_API_BASE, apiKey: keyA, body: payload });
    expect(first.getStatus()).toBe(201);
    expect(second.getStatus()).toBe(200);
    expect(second.getJson().replayed).toBe(true);
    const id1 = (first.getJson().record as Record<string, unknown>).id;
    const id2 = (second.getJson().record as Record<string, unknown>).id;
    expect(id2).toBe(id1);
  });

  it("8. returns 409 on idempotency key reuse with conflicting payload", async () => {
    const { invoke, keyA } = createTestHarness();
    await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: validBindingBody("idem-conflict-1"),
    });
    const conflict = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: {
        ...validBindingBody("idem-conflict-1"),
        waveId: "wave-3-override",
      },
    });
    expect(conflict.getStatus()).toBe(409);
    expect(conflict.getJson().code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("9. returns 409 on optimistic lock version mismatch during PATCH", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: validBindingBody("idem-lock-1"),
    });
    const id = String((created.getJson().record as Record<string, unknown>).id);
    const conflict = await invoke({
      method: "PATCH",
      path: `${F40_API_BASE}/${id}`,
      apiKey: keyA,
      body: { expectedVersion: 9, status: "decoupled_standalone" },
    });
    expect(conflict.getStatus()).toBe(409);
    expect(conflict.getJson().code).toBe("VERSION_CONFLICT");
  });

  it("10. enforces cross-tenant IDOR isolation with 404", async () => {
    const { invoke, keyA, keyB } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: validBindingBody("idem-idor-1"),
    });
    const id = String((created.getJson().record as Record<string, unknown>).id);
    const crossRead = await invoke({ method: "GET", path: `${F40_API_BASE}/${id}`, apiKey: keyB });
    expect(crossRead.getStatus()).toBe(404);
  });

  it("11. rejects spoofed x-tenant-id header with 403", async () => {
    const { invoke, keyA } = createTestHarness();
    const res = await invoke({
      method: "GET",
      path: F40_API_BASE,
      apiKey: keyA,
      extraHeaders: { "x-tenant-id": "tenant-evil" },
    });
    expect(res.getStatus()).toBe(403);
  });

  it("12. enforces tenant token bucket rate limit with 429", async () => {
    const { invoke, keyA } = createTestHarness(1);
    const first = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: validBindingBody("idem-rl-1"),
    });
    const second = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: validBindingBody("idem-rl-2"),
    });
    expect(first.getStatus()).toBe(201);
    expect(second.getStatus()).toBe(429);
    expect(second.getHeaders().get("retry-after")).toBeTruthy();
  });

  it("13. returns 503 SES-2 degraded fallback envelope when target platform is degraded", async () => {
    const { invoke, keyA } = createTestHarness();
    const res = await invoke({
      method: "POST",
      path: F40_API_BASE,
      apiKey: keyA,
      body: {
        ...validBindingBody("idem-ses2-503"),
        simulatePlatformDegraded: true,
      },
    });
    expect(res.getStatus()).toBe(503);
    expect(res.getJson().degraded_fallback_used).toBe(true);
    expect(res.getJson().retryable).toBe(true);
    expect(String(res.getJson().code)).toContain("PROVIDER_UNAVAILABLE");
  });

  it("14. streams SSE pipeline stages, verifies audit chain, retains immutable usage after DELETE, and supports /api/v2/r15-f40 alias", async () => {
    const { invoke, keyA } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: F40_ALIAS_BASE,
      apiKey: keyA,
      body: validBindingBody("idem-alias-sse"),
    });
    expect(created.getStatus()).toBe(201);
    const id = String((created.getJson().record as Record<string, unknown>).id);

    const stream = await invoke({
      method: "GET",
      path: `${F40_ALIAS_BASE}/${id}/stream`,
      apiKey: keyA,
    });
    expect(stream.getStatus()).toBe(200);
    expect(stream.getHeaders().get("content-type")).toContain("text/event-stream");
    expect(stream.getBody()).toContain("event: pipeline.stage");
    expect(stream.getBody()).toContain("event: binding.complete");

    const audit = await invoke({
      method: "GET",
      path: `${F40_ALIAS_BASE}/audit/verify`,
      apiKey: keyA,
    });
    expect(audit.getStatus()).toBe(200);
    expect(audit.getJson().ok).toBe(true);
    expect(audit.getJson().entryCount).toBe(1);

    const deleted = await invoke({
      method: "DELETE",
      path: `${F40_ALIAS_BASE}/${id}`,
      apiKey: keyA,
    });
    expect(deleted.getStatus()).toBe(200);

    const listedAfterDelete = await invoke({
      method: "GET",
      path: F40_ALIAS_BASE,
      apiKey: keyA,
    });
    expect(listedAfterDelete.getStatus()).toBe(200);
    expect(listedAfterDelete.getJson().count).toBe(0);
    expect(Number(listedAfterDelete.getJson().usageTotal)).toBeGreaterThanOrEqual(2);
  });
});
