import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  openBatch3Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch3-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createHybridSearchAdapterRoute } from "../../server/routes/r24-hybrid-lexical-vector-search-adapter.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F14_ALIAS_BASE,
  F14_API_BASE,
  F14_EVENT_TYPE,
  F14_FEATURE_ID,
  type HybridSearchRecord,
} from "./r24_hybrid_lexical_vector_search_adapter_schema.ts";

interface MockResponseState {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; status: number; headers: Record<string, string>; body: unknown }> {
  const state: MockResponseState = {
    status: 0,
    headers: {},
    body: undefined,
  };

  const normalizedHeaders: Record<string, string> = {};
  if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      normalizedHeaders[key.toLowerCase()] = value;
    }
  }

  const req = {
    method: options.method,
    url: options.path,
    headers: normalizedHeaders,
  } as unknown as IncomingMessage;

  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      state.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return this;
    },
    getHeader(name: string) {
      return state.headers[name.toLowerCase()];
    },
  } as unknown as ServerResponse;

  const url = new URL(`http://127.0.0.1${options.path}`);

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: options.method,
    auth: { kind: "loopback", scopes: ["client"] },
    json(targetRes: ServerResponse, status: number, payload: unknown) {
      state.status = status;
      state.body = payload;
      (targetRes as unknown as { headersSent: boolean }).headersSent = true;
      (targetRes as unknown as { writableEnded: boolean }).writableEnded = true;
    },
    async readBody() {
      return options.body ?? {};
    },
  };

  const result = await handler(ctx);
  return {
    passed: result === PASS,
    status: state.status,
    headers: state.headers,
    body: state.body,
  };
}

function buildSampleSearchPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey: "f14-idem-0001",
    indexName: "kestrel-docs-v1",
    queryText: "hybrid lexical vector ranking",
    queryEmbedding: [1, 0, 0, 0],
    documents: [
      {
        docId: "doc-hybrid-top",
        text: "hybrid lexical vector search ranking with reciprocal rank fusion",
        embedding: [0.98, 0.1, 0, 0],
      },
      {
        docId: "doc-lexical-only",
        text: "hybrid lexical bm25 term frequency overlap",
        embedding: [0, 1, 0, 0],
      },
      {
        docId: "doc-vector-only",
        text: "semantic dense retrieval neural representation",
        embedding: [0.99, 0.05, 0, 0],
      },
      {
        docId: "doc-unrelated",
        text: "unrelated weather forecast sunny afternoon",
        embedding: [0, 0, 0, 1],
      },
    ],
    topK: 3,
    lexicalWeight: 0.5,
    ...overrides,
  };
}

describe("Feature R15-F14: R24 Hybrid Lexical-Vector Search Adapter", () => {
  it("executes full live SQLite CRUD lifecycle and health check", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-alpha",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const handler = createHybridSearchAdapterRoute({ db });
    const headers = { "x-api-key": key.rawKey };

    const health = await invokeRoute(handler, {
      method: "GET",
      path: `${F14_API_BASE}/health`,
      headers,
    });
    expect(health.passed).toBe(false);
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({
      featureId: F14_FEATURE_ID,
      status: "ok",
      circuitState: "closed",
    });

    const created = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: buildSampleSearchPayload(),
    });
    expect(created.status).toBe(201);
    const createdBody = created.body as {
      replayed: boolean;
      record: HybridSearchRecord;
      event: { type: string; specversion: string };
    };
    expect(createdBody.replayed).toBe(false);
    expect(createdBody.record.tenantId).toBe("tenant-alpha");
    expect(createdBody.record.version).toBe(1);
    expect(createdBody.record.status).toBe("completed");
    expect(createdBody.event.type).toBe(F14_EVENT_TYPE);
    expect(createdBody.event.specversion).toBe("1.0");

    const rowCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM advance_grok_hybrid_search_f14 WHERE tenant_id = ?")
      .get("tenant-alpha") as unknown as { cnt: number };
    expect(Number(rowCount.cnt)).toBe(1);

    const listed = await invokeRoute(handler, {
      method: "GET",
      path: `${F14_API_BASE}?indexName=kestrel-docs-v1`,
      headers,
    });
    expect(listed.status).toBe(200);
    expect((listed.body as { count: number }).count).toBe(1);

    const fetched = await invokeRoute(handler, {
      method: "GET",
      path: `${F14_API_BASE}/${createdBody.record.id}`,
      headers,
    });
    expect(fetched.status).toBe(200);
    expect((fetched.body as { record: HybridSearchRecord }).record.id).toBe(createdBody.record.id);

    const patched = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F14_API_BASE}/${createdBody.record.id}`,
      headers,
      body: {
        expectedVersion: 1,
        status: "archived",
        notes: "Reviewed by search quality audit",
      },
    });
    expect(patched.status).toBe(200);
    const patchedRecord = (patched.body as { record: HybridSearchRecord }).record;
    expect(patchedRecord.version).toBe(2);
    expect(patchedRecord.status).toBe("archived");
    expect(patchedRecord.result.notes).toBe("Reviewed by search quality audit");

    const deleted = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F14_API_BASE}/${createdBody.record.id}`,
      headers,
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ deleted: true, id: createdBody.record.id });

    const afterDelete = await invokeRoute(handler, {
      method: "GET",
      path: `${F14_API_BASE}/${createdBody.record.id}`,
      headers,
    });
    expect(afterDelete.status).toBe(404);
  });

  it("ranks documents with BM25 lexical + cosine vector weighted RRF fusion", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-rank",
      actorId: "actor-rank",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const handler = createHybridSearchAdapterRoute({ db });

    const res = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers: { "x-api-key": key.rawKey },
      body: buildSampleSearchPayload({ idempotencyKey: "f14-rank-001", topK: 4 }),
    });
    expect(res.status).toBe(201);
    const record = (res.body as { record: HybridSearchRecord }).record;
    expect(record.result.mode).toBe("hybrid_rrf");
    expect(record.result.degradedFallbackUsed).toBe(false);
    expect(record.result.hits).toHaveLength(4);
    expect(record.result.hits[0]?.docId).toBe("doc-hybrid-top");
    expect(record.result.hits[0]?.vectorScore).not.toBeNull();
    expect(record.result.hits[0]?.lexicalScore).toBeGreaterThan(0);
    expect(record.result.hits[3]?.docId).toBe("doc-unrelated");
  });

  it("falls back automatically to lexical-only BM25 when pool is degraded or circuit is open", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-fallback",
      actorId: "actor-fallback",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const breaker = new SlidingWindowCircuitBreaker(1, 30_000, 60_000);
    const handler = createHybridSearchAdapterRoute({ db, breaker });
    const headers = { "x-api-key": key.rawKey };

    const degradedRes = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: buildSampleSearchPayload({
        idempotencyKey: "f14-degraded-001",
        simulatePoolDegraded: true,
        topK: 4,
      }),
    });
    expect(degradedRes.status).toBe(201);
    const degradedRec = (degradedRes.body as { record: HybridSearchRecord }).record;
    expect(degradedRec.status).toBe("degraded_fallback");
    expect(degradedRec.degradedFallbackUsed).toBe(true);
    expect(degradedRec.result.mode).toBe("lexical_only_fallback");
    expect(degradedRec.result.vectorWeight).toBe(0);
    expect(degradedRec.result.hits.every((hit) => hit.vectorScore === null)).toBe(true);
    expect(degradedRec.result.hits[0]?.docId).toBe("doc-hybrid-top");
    expect(degradedRec.result.hits[1]?.docId).toBe("doc-lexical-only");

    const health = await invokeRoute(handler, {
      method: "GET",
      path: `${F14_API_BASE}/health`,
      headers,
    });
    expect(health.body).toMatchObject({ status: "degraded", circuitState: "open" });

    const openCircuitRes = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: buildSampleSearchPayload({
        idempotencyKey: "f14-degraded-002",
        simulatePoolDegraded: false,
      }),
    });
    expect(openCircuitRes.status).toBe(201);
    const openRec = (openCircuitRes.body as { record: HybridSearchRecord }).record;
    expect(openRec.degradedFallbackUsed).toBe(true);
    expect(openRec.result.mode).toBe("lexical_only_fallback");
  });

  it("replays identical idempotency key with 200 and rejects mutated payload with 409", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-idem",
      actorId: "actor-idem",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const handler = createHybridSearchAdapterRoute({ db });
    const headers = { "x-api-key": key.rawKey };
    const payload = buildSampleSearchPayload({ idempotencyKey: "f14-idem-replay" });

    const first = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: payload,
    });
    expect(first.status).toBe(201);
    const firstId = (first.body as { record: HybridSearchRecord }).record.id;

    const replay = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect((replay.body as { replayed: boolean; record: HybridSearchRecord }).replayed).toBe(true);
    expect((replay.body as { record: HybridSearchRecord }).record.id).toBe(firstId);

    const conflict = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: { ...payload, queryText: "mutated query text" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("enforces optimistic locking and returns 409 on stale expectedVersion", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-lock",
      actorId: "actor-lock",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const handler = createHybridSearchAdapterRoute({ db });
    const headers = { "x-api-key": key.rawKey };

    const created = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: buildSampleSearchPayload({ idempotencyKey: "f14-lock-001" }),
    });
    const id = (created.body as { record: HybridSearchRecord }).record.id;

    const firstPatch = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F14_API_BASE}/${id}`,
      headers,
      body: { expectedVersion: 1, status: "flagged" },
    });
    expect(firstPatch.status).toBe(200);

    const stalePatch = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F14_API_BASE}/${id}`,
      headers,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.body).toMatchObject({
      code: "OPTIMISTIC_LOCK_CONFLICT",
      currentVersion: 2,
    });
  });

  it("blocks cross-tenant IDOR across GET, PATCH, DELETE, and list endpoints", async () => {
    const db = openBatch3Db(":memory:");
    const keyA = provisionApiKey(db, {
      tenantId: "tenant-a",
      actorId: "actor-a",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const keyB = provisionApiKey(db, {
      tenantId: "tenant-b",
      actorId: "actor-b",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const handler = createHybridSearchAdapterRoute({ db });

    const created = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers: { "x-api-key": keyA.rawKey },
      body: buildSampleSearchPayload({ idempotencyKey: "f14-idor-001" }),
    });
    const id = (created.body as { record: HybridSearchRecord }).record.id;

    const getByB = await invokeRoute(handler, {
      method: "GET",
      path: `${F14_API_BASE}/${id}`,
      headers: { "x-api-key": keyB.rawKey },
    });
    expect(getByB.status).toBe(404);

    const patchByB = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F14_API_BASE}/${id}`,
      headers: { "x-api-key": keyB.rawKey },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(patchByB.status).toBe(404);

    const deleteByB = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F14_API_BASE}/${id}`,
      headers: { "x-api-key": keyB.rawKey },
    });
    expect(deleteByB.status).toBe(404);

    const listByB = await invokeRoute(handler, {
      method: "GET",
      path: F14_API_BASE,
      headers: { "x-api-key": keyB.rawKey },
    });
    expect(listByB.status).toBe(200);
    expect((listByB.body as { count: number }).count).toBe(0);
  });

  it("rejects spoofed identity headers with 403 and unauthenticated requests with 401", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-sec",
      actorId: "actor-sec",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const handler = createHybridSearchAdapterRoute({ db });

    const spoofed = await invokeRoute(handler, {
      method: "GET",
      path: F14_API_BASE,
      headers: {
        "x-api-key": key.rawKey,
        "x-tenant-id": "tenant-spoofed",
      },
    });
    expect(spoofed.status).toBe(403);
    expect(spoofed.body).toMatchObject({ code: "SPOOFABLE_IDENTITY_HEADER_REJECTED" });

    const unauth = await invokeRoute(handler, {
      method: "GET",
      path: F14_API_BASE,
    });
    expect(unauth.status).toBe(401);
  });

  it("returns 429 RATE_LIMITED with Retry-After header when tenant bucket is exhausted", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-rate",
      actorId: "actor-rate",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const limiter = new TenantTokenBucketLimiter(1, 0.01);
    const handler = createHybridSearchAdapterRoute({ db, limiter });
    const headers = { "x-api-key": key.rawKey };

    const first = await invokeRoute(handler, {
      method: "GET",
      path: F14_API_BASE,
      headers,
    });
    expect(first.status).toBe(200);

    const second = await invokeRoute(handler, {
      method: "GET",
      path: F14_API_BASE,
      headers,
    });
    expect(second.status).toBe(429);
    expect(second.body).toMatchObject({ code: "RATE_LIMITED" });
    expect(Number(second.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("preserves immutable usage ledger entries after DELETE", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-usage",
      actorId: "actor-usage",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const handler = createHybridSearchAdapterRoute({ db });
    const headers = { "x-api-key": key.rawKey };

    const created = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: buildSampleSearchPayload({ idempotencyKey: "f14-usage-001" }),
    });
    expect(created.status).toBe(201);
    const id = (created.body as { record: HybridSearchRecord }).record.id;

    const usageAfterCreate = getTenantUsageTotal(db, "tenant-usage", F14_FEATURE_ID);
    expect(usageAfterCreate).toBe(4);

    const deleted = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F14_API_BASE}/${id}`,
      headers,
    });
    expect(deleted.status).toBe(200);

    const usageAfterDelete = getTenantUsageTotal(db, "tenant-usage", F14_FEATURE_ID);
    expect(usageAfterDelete).toBe(5);
  });

  it("supports /api/v2/r15-f14 alias base and returns PASS for unmatched paths/methods", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-alias",
      actorId: "actor-alias",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const handler = createHybridSearchAdapterRoute({ db });
    const headers = { "x-api-key": key.rawKey };

    const aliasHealth = await invokeRoute(handler, {
      method: "GET",
      path: `${F14_ALIAS_BASE}/health`,
      headers,
    });
    expect(aliasHealth.passed).toBe(false);
    expect(aliasHealth.status).toBe(200);

    const aliasCreate = await invokeRoute(handler, {
      method: "POST",
      path: F14_ALIAS_BASE,
      headers,
      body: buildSampleSearchPayload({ idempotencyKey: "f14-alias-001" }),
    });
    expect(aliasCreate.status).toBe(201);
    const id = (aliasCreate.body as { record: HybridSearchRecord }).record.id;

    const aliasGet = await invokeRoute(handler, {
      method: "GET",
      path: `${F14_ALIAS_BASE}/${id}`,
      headers,
    });
    expect(aliasGet.status).toBe(200);

    const unmatchedPath = await invokeRoute(handler, {
      method: "GET",
      path: "/api/v2/r15-f99/other",
      headers,
    });
    expect(unmatchedPath.passed).toBe(true);

    const unmatchedMethod = await invokeRoute(handler, {
      method: "PUT",
      path: F14_ALIAS_BASE,
      headers,
    });
    expect(unmatchedMethod.passed).toBe(true);
  });

  it("returns 400 VALIDATION_ERROR on invalid schema inputs and chains SHA-256 audit checksums", async () => {
    const db = openBatch3Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant-chain",
      actorId: "actor-chain",
      roles: ["operator"],
      permissions: ["read", "execute"],
    });
    const handler = createHybridSearchAdapterRoute({ db });
    const headers = { "x-api-key": key.rawKey };

    const invalid = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: {
        schemaVersion: "wrong.v0",
        idempotencyKey: "ab",
        indexName: "x",
        queryText: "",
        documents: [],
      },
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ code: "VALIDATION_ERROR" });

    const first = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: buildSampleSearchPayload({ idempotencyKey: "f14-chain-001" }),
    });
    const firstRec = (first.body as { record: HybridSearchRecord }).record;
    expect(firstRec.prevChecksum).toBe(GENESIS_CHECKSUM);
    expect(firstRec.auditChecksum).toHaveLength(64);

    const second = await invokeRoute(handler, {
      method: "POST",
      path: F14_API_BASE,
      headers,
      body: buildSampleSearchPayload({ idempotencyKey: "f14-chain-002" }),
    });
    const secondRec = (second.body as { record: HybridSearchRecord }).record;
    expect(secondRec.prevChecksum).toBe(firstRec.auditChecksum);
    expect(secondRec.auditChecksum).not.toBe(firstRec.auditChecksum);
  });
});
