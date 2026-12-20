import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { getTenantUsageTotal, openBatch6Db } from "../../server/prod/batch6-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createLightRagRoute } from "../../server/routes/r42-lightrag-multi-hop-context-enrichment.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F28_ALIAS_BASE,
  F28_API_BASE,
  F28_FEATURE_ID,
  type GraphEntityRecord,
  type MultiHopQueryResult,
} from "./r42_lightrag_multi_hop_context_enrichment_schema.ts";

interface MockResponseData {
  status: number;
  headers: Record<string, string>;
  rawBody: string;
  jsonBody: Record<string, unknown> | null;
}

function createMockContext(params: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}): { ctx: RouteContext; readResult: () => MockResponseData } {
  const url = new URL(`http://localhost:8080${params.path}`);
  const headerMap: Record<string, string> = {};
  if (params.headers) {
    for (const [k, v] of Object.entries(params.headers)) {
      headerMap[k.toLowerCase()] = v;
    }
  }

  let statusCode = 200;
  let writableEnded = false;
  const resHeaders: Record<string, string> = {};
  let rawBody = "";
  let jsonBody: Record<string, unknown> | null = null;

  const mockReq = {
    method: params.method,
    url: `${url.pathname}${url.search}`,
    headers: headerMap,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const mockRes = {
    get statusCode(): number {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get writableEnded(): boolean {
      return writableEnded;
    },
    set writableEnded(val: boolean) {
      writableEnded = val;
    },
    get headersSent(): boolean {
      return writableEnded;
    },
    setHeader(name: string, value: string | number | readonly string[]): void {
      resHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    getHeader(name: string): string | undefined {
      return resHeaders[name.toLowerCase()];
    },
    end(chunk?: string | Buffer): void {
      if (chunk !== undefined) {
        rawBody += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      (this as { writableEnded: boolean }).writableEnded = true;
    },
  } as unknown as ServerResponse;

  const bodyText = params.body === undefined ? "" : JSON.stringify(params.body);

  const ctx: RouteContext = {
    req: mockReq,
    res: mockRes,
    url,
    path: url.pathname,
    method: params.method,
    auth: {} as unknown as RouteContext["auth"],
    readBody: async (): Promise<string> => bodyText,
    json: (res: ServerResponse, status: number, payload: unknown): void => {
      (res as { statusCode: number }).statusCode = status;
      rawBody = JSON.stringify(payload);
      jsonBody = payload as Record<string, unknown>;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(rawBody);
    },
  };

  return {
    ctx,
    readResult: (): MockResponseData => ({
      status: statusCode,
      headers: resHeaders,
      rawBody,
      jsonBody,
    }),
  };
}

function setupTestEnv(rateLimitCapacity = 60): {
  db: DatabaseSync;
  route: RouteHandler;
  keyA: string;
  keyB: string;
} {
  const db = openBatch6Db(":memory:");
  const route = createLightRagRoute({ db, rateLimitCapacity });
  const keyA = provisionApiKey(db, {
    tenantId: "tenant_alpha",
    actorId: "actor_alpha",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;
  const keyB = provisionApiKey(db, {
    tenantId: "tenant_beta",
    actorId: "actor_beta",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;
  return { db, route, keyA, keyB };
}

async function callRoute(
  route: RouteHandler,
  params: {
    method: string;
    path: string;
    apiKey?: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; res: MockResponseData }> {
  const headers: Record<string, string> = {};
  if (params.headers) {
    Object.assign(headers, params.headers);
  }
  if (params.apiKey) {
    headers.authorization = `Bearer ${params.apiKey}`;
  }
  const { ctx, readResult } = createMockContext({
    method: params.method,
    path: params.path,
    headers,
    body: params.body,
  });
  const out = await route(ctx);
  return { passed: out === PASS, res: readResult() };
}

describe("R15-F28 LightRAG Multi-Hop Context Enrichment", () => {
  it("1. persists entities and edges in SQLite with full CRUD lifecycle", async () => {
    const { route, keyA } = setupTestEnv();

    const created = await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "crud-entity-001",
        namespace: "core",
        entityName: "KestrelGateway",
        entityType: "service",
        summary: "Primary API edge gateway routing tenant requests.",
        edges: [{ targetEntityName: "AuthGuard", relationType: "depends_on", weight: 2.0 }],
      },
    });
    expect(created.passed).toBe(false);
    expect(created.res.status).toBe(201);
    const entity = created.res.jsonBody?.entity as GraphEntityRecord | undefined;
    expect(entity?.id).toBeTruthy();
    expect(entity?.edges.length).toBe(1);
    expect(entity?.version).toBe(1);

    const fetched = await callRoute(route, {
      method: "GET",
      path: `${F28_API_BASE}/${entity?.id ?? ""}`,
      apiKey: keyA,
    });
    expect(fetched.res.status).toBe(200);
    const fetchedEntity = fetched.res.jsonBody?.entity as GraphEntityRecord | undefined;
    expect(fetchedEntity?.entityName).toBe("KestrelGateway");
    expect(fetchedEntity?.edges[0]?.targetEntityName).toBe("AuthGuard");

    const listed = await callRoute(route, {
      method: "GET",
      path: `${F28_API_BASE}?namespace=core&limit=10`,
      apiKey: keyA,
    });
    expect(listed.res.status).toBe(200);
    const items = listed.res.jsonBody?.items as GraphEntityRecord[] | undefined;
    expect(items?.length).toBe(1);
  });

  it("2. performs 2-hop BFS graph enrichment discovery (A -> B -> C)", async () => {
    const { route, keyA } = setupTestEnv();

    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "hop-a",
        namespace: "infra",
        entityName: "EntityA",
        entityType: "service",
        summary: "Quantum billing orchestrator service entrypoint.",
        edges: [{ targetEntityName: "EntityB", relationType: "calls", weight: 1.5 }],
      },
    });
    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "hop-b",
        namespace: "infra",
        entityName: "EntityB",
        entityType: "service",
        summary: "Intermediate ledger coordinator.",
        edges: [{ targetEntityName: "EntityC", relationType: "persists_to", weight: 1.2 }],
      },
    });
    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "hop-c",
        namespace: "infra",
        entityName: "EntityC",
        entityType: "concept",
        summary: "Immutable settlement vault archive.",
        edges: [],
      },
    });

    const queryRes = await callRoute(route, {
      method: "POST",
      path: `${F28_API_BASE}/query`,
      apiKey: keyA,
      body: {
        namespace: "infra",
        query: "quantum billing orchestrator",
        maxHops: 2,
        topK: 5,
      },
    });

    expect(queryRes.res.status).toBe(200);
    const result = queryRes.res.jsonBody?.result as MultiHopQueryResult | undefined;
    expect(result?.seedEntityNames).toContain("EntityA");
    const names = result?.matches.map((m) => m.entityName) ?? [];
    expect(names).toEqual(["EntityA", "EntityB", "EntityC"]);
    const entityC = result?.matches.find((m) => m.entityName === "EntityC");
    expect(entityC?.minHop).toBe(2);
    expect(entityC?.viaPath).toEqual(["EntityA", "EntityB", "EntityC"]);
  });

  it("3. applies hop decay factor (weight * 0.65^hop) so closer entities rank higher", async () => {
    const { route, keyA } = setupTestEnv();

    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "decay-seed",
        namespace: "decay",
        entityName: "SeedNode",
        summary: "Apollo telemetry aggregator root node.",
        edges: [{ targetEntityName: "HopOneNode", relationType: "links", weight: 1.0 }],
      },
    });
    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "decay-h1",
        namespace: "decay",
        entityName: "HopOneNode",
        summary: "First hop worker component.",
        edges: [{ targetEntityName: "HopTwoNode", relationType: "links", weight: 1.0 }],
      },
    });
    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "decay-h2",
        namespace: "decay",
        entityName: "HopTwoNode",
        summary: "Second hop sink component.",
        edges: [],
      },
    });

    const queryRes = await callRoute(route, {
      method: "POST",
      path: `${F28_API_BASE}/query`,
      apiKey: keyA,
      body: { namespace: "decay", query: "apollo telemetry", maxHops: 2, topK: 5 },
    });
    const matches = (queryRes.res.jsonBody?.result as MultiHopQueryResult | undefined)?.matches ?? [];
    expect(matches.length).toBe(3);
    expect(matches[0]?.score).toBeGreaterThan(matches[1]?.score ?? 0);
    expect(matches[1]?.score).toBeGreaterThan(matches[2]?.score ?? 0);
  });

  it("4. meets < 200ms P95 latency SLA for multi-hop graph queries", async () => {
    const { route, keyA } = setupTestEnv();
    for (let i = 0; i < 10; i += 1) {
      await callRoute(route, {
        method: "POST",
        path: F28_API_BASE,
        apiKey: keyA,
        body: {
          idempotencyKey: `sla-node-${i}`,
          namespace: "sla",
          entityName: `Node${i}`,
          summary: `Distributed vector shard ${i} for low latency search.`,
          edges: i < 9 ? [{ targetEntityName: `Node${i + 1}`, relationType: "next", weight: 1.0 }] : [],
        },
      });
    }

    const latencies: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const res = await callRoute(route, {
        method: "POST",
        path: `${F28_API_BASE}/query`,
        apiKey: keyA,
        body: { namespace: "sla", query: "vector shard", maxHops: 2, topK: 5 },
      });
      expect(res.res.status).toBe(200);
      const result = res.res.jsonBody?.result as MultiHopQueryResult | undefined;
      latencies.push(result?.latencyMs ?? 999);
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95) - 1] ?? 0;
    expect(p95).toBeLessThan(200);
  });

  it("5. isolates graph queries strictly by tenant (Tenant B cannot see Tenant A entities or edges)", async () => {
    const { route, keyA, keyB } = setupTestEnv();

    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "iso-a-1",
        namespace: "shared",
        entityName: "SecretAlpha",
        summary: "Confidential tenant alpha merger roadmap.",
        edges: [{ targetEntityName: "VaultAlpha", relationType: "stored_in", weight: 1.5 }],
      },
    });
    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "iso-a-2",
        namespace: "shared",
        entityName: "VaultAlpha",
        summary: "Alpha private vault.",
        edges: [],
      },
    });

    const queryB = await callRoute(route, {
      method: "POST",
      path: `${F28_API_BASE}/query`,
      apiKey: keyB,
      body: { namespace: "shared", query: "confidential merger roadmap", maxHops: 2, topK: 5 },
    });
    expect(queryB.res.status).toBe(200);
    const resultB = queryB.res.jsonBody?.result as MultiHopQueryResult | undefined;
    expect(resultB?.matches.length).toBe(0);
    expect(resultB?.traversedEdgeCount).toBe(0);
  });

  it("6. enforces optimistic locking on PATCH and returns 409 on stale version", async () => {
    const { route, keyA } = setupTestEnv();

    const created = await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "opt-lock-1",
        namespace: "default",
        entityName: "LockTarget",
        summary: "Initial summary before update.",
        edges: [],
      },
    });
    const entity = created.res.jsonBody?.entity as GraphEntityRecord | undefined;

    const patchOk = await callRoute(route, {
      method: "PATCH",
      path: `${F28_API_BASE}/${entity?.id ?? ""}`,
      apiKey: keyA,
      body: { expectedVersion: 1, summary: "Updated summary version two.", status: "stale" },
    });
    expect(patchOk.res.status).toBe(200);
    const updated = patchOk.res.jsonBody?.entity as GraphEntityRecord | undefined;
    expect(updated?.version).toBe(2);
    expect(updated?.status).toBe("stale");

    const patchConflict = await callRoute(route, {
      method: "PATCH",
      path: `${F28_API_BASE}/${entity?.id ?? ""}`,
      apiKey: keyA,
      body: { expectedVersion: 1, summary: "Stale write attempt." },
    });
    expect(patchConflict.res.status).toBe(409);
    expect(patchConflict.res.jsonBody?.code).toBe("VERSION_CONFLICT");
  });

  it("7. replays idempotent POST requests with 200 and rejects mutated payload with 409", async () => {
    const { route, keyA } = setupTestEnv();
    const payload = {
      idempotencyKey: "idem-key-007",
      namespace: "default",
      entityName: "IdemEntity",
      summary: "Deterministic ingestion entity.",
      edges: [],
    };

    const first = await callRoute(route, { method: "POST", path: F28_API_BASE, apiKey: keyA, body: payload });
    expect(first.res.status).toBe(201);
    expect(first.res.jsonBody?.replayed).toBe(false);

    const replay = await callRoute(route, { method: "POST", path: F28_API_BASE, apiKey: keyA, body: payload });
    expect(replay.res.status).toBe(200);
    expect(replay.res.jsonBody?.replayed).toBe(true);

    const conflict = await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: { ...payload, summary: "Mutated summary under same key." },
    });
    expect(conflict.res.status).toBe(409);
    expect(conflict.res.jsonBody?.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("8. blocks cross-tenant IDOR GET/PATCH/DELETE with 404", async () => {
    const { route, keyA, keyB } = setupTestEnv();
    const created = await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "idor-entity-1",
        entityName: "PrivateDoc",
        summary: "Tenant alpha private document.",
        edges: [],
      },
    });
    const entityId = (created.res.jsonBody?.entity as GraphEntityRecord | undefined)?.id ?? "";

    const getB = await callRoute(route, { method: "GET", path: `${F28_API_BASE}/${entityId}`, apiKey: keyB });
    expect(getB.res.status).toBe(404);

    const patchB = await callRoute(route, {
      method: "PATCH",
      path: `${F28_API_BASE}/${entityId}`,
      apiKey: keyB,
      body: { expectedVersion: 1, summary: "Attempted cross-tenant tamper." },
    });
    expect(patchB.res.status).toBe(404);

    const delB = await callRoute(route, { method: "DELETE", path: `${F28_API_BASE}/${entityId}`, apiKey: keyB });
    expect(delB.res.status).toBe(404);
  });

  it("9. rejects spoofed identity headers with 403", async () => {
    const { route, keyA } = setupTestEnv();
    const res = await callRoute(route, {
      method: "GET",
      path: `${F28_API_BASE}/health`,
      apiKey: keyA,
      headers: { "x-tenant-id": "tenant_beta" },
    });
    expect(res.res.status).toBe(403);
  });

  it("10. enforces per-tenant token bucket rate limiting with 429", async () => {
    const { route, keyA } = setupTestEnv(1);
    const first = await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "rl-1",
        entityName: "RateNode1",
        summary: "First entity allowed within bucket capacity.",
        edges: [],
      },
    });
    expect(first.res.status).toBe(201);

    const second = await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "rl-2",
        entityName: "RateNode2",
        summary: "Second entity should hit rate limit.",
        edges: [],
      },
    });
    expect(second.res.status).toBe(429);
    expect(second.res.headers["retry-after"]).toBeTruthy();
  });

  it("11. returns SES-2 OWN08_PROVIDER_UNAVAILABLE degraded fallback envelope on provider failure", async () => {
    const { route, keyA } = setupTestEnv();
    const res = await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "degraded-1",
        entityName: "FallbackNode",
        summary: "Stored locally while graph provider is degraded.",
        edges: [],
        simulateGraphDegraded: true,
      },
    });
    expect(res.res.status).toBe(201);
    const fallback = res.res.jsonBody?.fallback as Record<string, unknown> | undefined;
    expect(fallback?.code).toBe("OWN08_PROVIDER_UNAVAILABLE");
    expect(fallback?.degraded_fallback_used).toBe(true);
    const entity = res.res.jsonBody?.entity as GraphEntityRecord | undefined;
    expect(entity?.degradedFallbackUsed).toBe(true);
    expect(entity?.status).toBe("stale");
  });

  it("12. verifies SHA-256 audit chain integrity and detects tampering", async () => {
    const { db, route, keyA } = setupTestEnv();
    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "audit-1",
        entityName: "AuditOne",
        summary: "First audited graph entity.",
        edges: [],
      },
    });
    await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "audit-2",
        entityName: "AuditTwo",
        summary: "Second audited graph entity.",
        edges: [],
      },
    });

    const validCheck = await callRoute(route, {
      method: "GET",
      path: `${F28_API_BASE}/audit/verify`,
      apiKey: keyA,
    });
    expect(validCheck.res.status).toBe(200);
    expect(validCheck.res.jsonBody?.valid).toBe(true);
    expect(validCheck.res.jsonBody?.checkedCount).toBe(2);

    db.prepare(`UPDATE advance_grok_graph_sync_entities_f28 SET audit_checksum = 'tampered' WHERE idempotency_key = 'audit-2'`).run();

    const tamperedCheck = await callRoute(route, {
      method: "GET",
      path: `${F28_API_BASE}/audit/verify`,
      apiKey: keyA,
    });
    expect(tamperedCheck.res.status).toBe(200);
    expect(tamperedCheck.res.jsonBody?.valid).toBe(false);
    expect(tamperedCheck.res.jsonBody?.brokenAtId).toBeTruthy();
  });

  it("13. streams entity snapshot and edges over SSE", async () => {
    const { route, keyA } = setupTestEnv();
    const created = await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "sse-1",
        entityName: "StreamNode",
        summary: "SSE stream test node.",
        edges: [{ targetEntityName: "DownstreamNode", relationType: "feeds", weight: 1.0 }],
      },
    });
    const entityId = (created.res.jsonBody?.entity as GraphEntityRecord | undefined)?.id ?? "";

    const stream = await callRoute(route, {
      method: "GET",
      path: `${F28_API_BASE}/${entityId}/stream`,
      apiKey: keyA,
    });
    expect(stream.res.status).toBe(200);
    expect(stream.res.headers["content-type"]).toContain("text/event-stream");
    expect(stream.res.rawBody).toContain("event: entity.snapshot");
    expect(stream.res.rawBody).toContain("event: entity.edges");
    expect(stream.res.rawBody).toContain("event: stream.complete");
  });

  it("14. cascades edge deletion on DELETE while preserving immutable usage ledger", async () => {
    const { db, route, keyA } = setupTestEnv();
    const created = await callRoute(route, {
      method: "POST",
      path: F28_API_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "del-cascade-1",
        entityName: "DeleteRoot",
        summary: "Entity with edges to cascade delete.",
        edges: [
          { targetEntityName: "ChildA", relationType: "owns", weight: 1.0 },
          { targetEntityName: "ChildB", relationType: "owns", weight: 1.0 },
        ],
      },
    });
    const entityId = (created.res.jsonBody?.entity as GraphEntityRecord | undefined)?.id ?? "";
    const usageBefore = getTenantUsageTotal(db, "tenant_alpha", F28_FEATURE_ID);
    expect(usageBefore).toBe(3);

    const edgesBefore = db
      .prepare(`SELECT COUNT(*) AS cnt FROM advance_grok_f28_graph_edges WHERE source_entity_id = ?`)
      .get(entityId) as { cnt: number };
    expect(Number(edgesBefore.cnt)).toBe(2);

    const deleted = await callRoute(route, {
      method: "DELETE",
      path: `${F28_API_BASE}/${entityId}`,
      apiKey: keyA,
    });
    expect(deleted.res.status).toBe(200);
    expect(deleted.res.jsonBody?.deleted).toBe(true);

    const edgesAfter = db
      .prepare(`SELECT COUNT(*) AS cnt FROM advance_grok_f28_graph_edges WHERE source_entity_id = ?`)
      .get(entityId) as { cnt: number };
    expect(Number(edgesAfter.cnt)).toBe(0);

    const usageAfter = getTenantUsageTotal(db, "tenant_alpha", F28_FEATURE_ID);
    expect(usageAfter).toBe(usageBefore);
  });

  it("15. supports /api/v2/r15-f28 alias base path and passes unmatched routes", async () => {
    const { route, keyA } = setupTestEnv();

    const health = await callRoute(route, {
      method: "GET",
      path: `${F28_ALIAS_BASE}/healthz`,
      apiKey: keyA,
    });
    expect(health.res.status).toBe(200);
    expect(health.res.jsonBody?.featureId).toBe(F28_FEATURE_ID);

    const created = await callRoute(route, {
      method: "POST",
      path: F28_ALIAS_BASE,
      apiKey: keyA,
      body: {
        idempotencyKey: "alias-1",
        entityName: "AliasEntity",
        summary: "Created through short alias base route.",
        edges: [],
      },
    });
    expect(created.res.status).toBe(201);

    const unmatched = await callRoute(route, {
      method: "GET",
      path: "/api/v2/unrelated/endpoint",
      apiKey: keyA,
    });
    expect(unmatched.passed).toBe(true);
  });
});
