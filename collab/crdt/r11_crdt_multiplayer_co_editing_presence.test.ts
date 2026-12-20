import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { getTenantUsageTotal, openBatch5Db } from "../../server/prod/batch5-runtime.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { createCrdtCollabRoute } from "../../server/routes/r11-crdt-multiplayer-co-editing-presence.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F22_ALIAS_BASE,
  F22_API_BASE,
  F22_FEATURE_ID,
  type CrdtOperation,
} from "./r11_crdt_multiplayer_co_editing_presence_schema.ts";
import {
  CrdtCollabService,
  mergeCrdtOperations,
} from "./r11_crdt_multiplayer_co_editing_presence_service.ts";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  bodyText: string;
  bodyJson: unknown;
  returnedPass: boolean;
}

async function invokeRoute(
  handler: ReturnType<typeof createCrdtCollabRoute>,
  input: {
    method: string;
    urlPath: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<MockResponse> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }

  let statusCode = 200;
  const responseHeaders: Record<string, string> = {};
  let bodyText = "";
  let bodyJson: unknown = null;

  const req = {
    method: input.method,
    url: input.urlPath,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const resObj = {
    statusCode,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    getHeader(name: string) {
      return responseHeaders[name.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      resObj.statusCode = code;
      resObj.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          responseHeaders[k.toLowerCase()] = String(v);
        }
      }
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        bodyText = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      statusCode = resObj.statusCode;
      resObj.headersSent = true;
      (resObj as { writableEnded: boolean }).writableEnded = true;
      if (bodyText.length > 0 && (responseHeaders["content-type"] ?? "").includes("application/json")) {
        try {
          bodyJson = JSON.parse(bodyText) as unknown;
        } catch {
          bodyJson = null;
        }
      }
    },
  };

  const res = resObj as unknown as ServerResponse;
  const url = new URL(`http://127.0.0.1${input.urlPath}`);
  const rawBody = input.body === undefined ? "" : JSON.stringify(input.body);

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: input.method,
    auth: {
      ok: false,
      mode: "token",
      loopback: false,
    } as unknown as RouteContext["auth"],
    readBody: async () => rawBody,
    json(targetRes: ServerResponse, code: number, payload: unknown) {
      targetRes.statusCode = code;
      targetRes.setHeader("Content-Type", "application/json; charset=utf-8");
      targetRes.end(JSON.stringify(payload));
    },
  };

  const out = await handler(ctx);
  return {
    statusCode,
    headers: responseHeaders,
    bodyText,
    bodyJson,
    returnedPass: out === PASS,
  };
}

function setupHarness(options?: { rateLimitCapacity?: number }): {
  db: DatabaseSync;
  handler: ReturnType<typeof createCrdtCollabRoute>;
  keyA: string;
  keyB: string;
} {
  const db = openBatch5Db(":memory:");
  const keyA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;
  const handler = createCrdtCollabRoute({
    db,
    rateLimitCapacity: options?.rateLimitCapacity,
  });
  return { db, handler, keyA, keyB };
}

describe("R15-F22: R11 CRDT Multiplayer Co-Editing & Presence", () => {
  it("supports full SQLite CRUD lifecycle and cursor pagination", async () => {
    const { handler, keyA } = setupHarness();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const health = await invokeRoute(handler, {
      method: "GET",
      urlPath: `${F22_API_BASE}/health`,
      headers: authHeaders,
    });
    expect(health.statusCode).toBe(200);
    expect((health.bodyJson as { featureId: string; status: string }).featureId).toBe(F22_FEATURE_ID);

    const created1 = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "crud-snap-001",
        docId: "doc-alpha",
        operations: [{ clientId: "ed-1", clock: 1, key: "title", value: "Spec v1" }],
      },
    });
    expect(created1.statusCode).toBe(201);
    const snap1 = created1.bodyJson as { id: string; version: number; resolvedValues: Record<string, unknown> };
    expect(snap1.version).toBe(1);
    expect(snap1.resolvedValues.title).toBe("Spec v1");

    const created2 = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "crud-snap-002",
        docId: "doc-alpha",
        operations: [{ clientId: "ed-1", clock: 2, key: "title", value: "Spec v2" }],
      },
    });
    expect(created2.statusCode).toBe(201);

    const fetched = await invokeRoute(handler, {
      method: "GET",
      urlPath: `${F22_API_BASE}/${snap1.id}`,
      headers: authHeaders,
    });
    expect(fetched.statusCode).toBe(200);
    expect((fetched.bodyJson as { id: string }).id).toBe(snap1.id);

    const listed = await invokeRoute(handler, {
      method: "GET",
      urlPath: `${F22_API_BASE}?limit=1`,
      headers: authHeaders,
    });
    expect(listed.statusCode).toBe(200);
    const page1 = listed.bodyJson as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(page1.items.length).toBe(1);
    expect(page1.nextCursor).not.toBeNull();

    const deleted = await invokeRoute(handler, {
      method: "DELETE",
      urlPath: `${F22_API_BASE}/${snap1.id}`,
      headers: authHeaders,
    });
    expect(deleted.statusCode).toBe(200);
    expect((deleted.bodyJson as { deleted: boolean }).deleted).toBe(true);
  });

  it("converges commutatively, associatively, and idempotently with deterministic tie-breaking", () => {
    const opsForward: CrdtOperation[] = [
      { clientId: "client-a", clock: 5, key: "heading", value: "Alpha" },
      { clientId: "client-z", clock: 5, key: "heading", value: "Zulu" },
      { clientId: "client-b", clock: 3, key: "body", value: "Old Body" },
      { clientId: "client-c", clock: 7, key: "body", value: "New Body" },
      { clientId: "client-a", clock: 2, key: "flag", value: true },
    ];
    const opsReversed = [...opsForward].reverse();
    const opsDuplicated = [...opsForward, ...opsReversed, opsForward[0] as CrdtOperation];

    const m1 = mergeCrdtOperations({}, {}, opsForward);
    const m2 = mergeCrdtOperations({}, {}, opsReversed);
    const m3 = mergeCrdtOperations({}, {}, opsDuplicated);

    expect(m1.snapshotDigest).toBe(m2.snapshotDigest);
    expect(m1.snapshotDigest).toBe(m3.snapshotDigest);
    expect(m1.resolvedValues.heading).toBe("Zulu"); // same clock 5 -> client-z > client-a
    expect(m1.resolvedValues.body).toBe("New Body"); // higher clock 7 > 3
    expect(m1.resolvedValues.flag).toBe(true);
  });

  it("computes minimal missing delta via state-vector sync", async () => {
    const { handler, keyA } = setupHarness();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const created = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "sync-delta-001",
        docId: "doc-sync",
        operations: [
          { clientId: "ed-1", clock: 1, key: "a", value: 1 },
          { clientId: "ed-1", clock: 2, key: "b", value: 2 },
          { clientId: "ed-2", clock: 4, key: "c", value: 3 },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const snapId = (created.bodyJson as { id: string }).id;

    const syncRes = await invokeRoute(handler, {
      method: "POST",
      urlPath: `${F22_API_BASE}/${snapId}/sync`,
      headers: authHeaders,
      body: {
        remoteStateVector: { "ed-1": 2, "ed-2": 1 },
      },
    });
    expect(syncRes.statusCode).toBe(200);
    const syncBody = syncRes.bodyJson as {
      missingCount: number;
      missingOperations: CrdtOperation[];
      serverStateVector: Record<string, number>;
    };
    expect(syncBody.missingCount).toBe(1);
    expect(syncBody.missingOperations[0]?.key).toBe("c");
    expect(syncBody.serverStateVector["ed-2"]).toBe(4);
  });

  it("handles 25 concurrent editors with identical convergence and < 40ms P95 propagation SLA", () => {
    const db = openBatch5Db(":memory:");
    const service = new CrdtCollabService(db);
    const editorOps: CrdtOperation[] = Array.from({ length: 25 }, (_, i) => ({
      clientId: `editor-${String(i + 1).padStart(2, "0")}`,
      clock: i + 1,
      key: i % 5 === 0 ? "shared-conflict" : `field-${i}`,
      value: `val-${i + 1}`,
    }));

    const latencies: number[] = [];
    for (let trial = 0; trial < 25; trial++) {
      const rotated = [...editorOps.slice(trial), ...editorOps.slice(0, trial)];
      const t0 = performance.now();
      const merged = mergeCrdtOperations({}, {}, rotated);
      latencies.push(performance.now() - t0);
      expect(merged.resolvedValues["shared-conflict"]).toBe("val-21");
    }

    const digests = [
      mergeCrdtOperations({}, {}, editorOps).snapshotDigest,
      mergeCrdtOperations({}, {}, [...editorOps].reverse()).snapshotDigest,
    ];
    expect(digests[0]).toBe(digests[1]);

    const sorted = [...latencies].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
    expect(p95).toBeLessThan(40);

    const stored = service.createSnapshot("tenant-perf", {
      schemaVersion: "contracts.collab.yjs.ws.v1",
      idempotencyKey: "perf-25-editors",
      docId: "doc-25",
      operations: editorOps,
    });
    expect(stored.ok).toBe(true);
    expect(stored.snapshot?.snapshotDigest).toBe(digests[0]);
  });

  it("tracks presence heartbeats and evicts expired TTL sessions", async () => {
    const { db, handler, keyA } = setupHarness();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const created = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "presence-snap-001",
        docId: "doc-presence",
        operations: [{ clientId: "ed-1", clock: 1, key: "k", value: "v" }],
      },
    });
    const snapId = (created.bodyJson as { id: string }).id;

    const p1 = await invokeRoute(handler, {
      method: "POST",
      urlPath: `${F22_API_BASE}/presence`,
      headers: authHeaders,
      body: {
        snapshotId: snapId,
        docId: "doc-presence",
        editorId: "ed-active",
        cursor: { line: 10, col: 4, selectionLen: 6 },
        ttlSec: 60,
      },
    });
    expect(p1.statusCode).toBe(200);

    const p2 = await invokeRoute(handler, {
      method: "POST",
      urlPath: `${F22_API_BASE}/presence`,
      headers: authHeaders,
      body: {
        snapshotId: snapId,
        docId: "doc-presence",
        editorId: "ed-expired",
        cursor: { line: 1, col: 1, selectionLen: 0 },
        ttlSec: 5,
      },
    });
    expect(p2.statusCode).toBe(200);

    // Force ed-expired to be past TTL in SQLite
    db.prepare(
      `UPDATE advance_grok_f22_presence_sessions
       SET expires_at = ?
       WHERE tenant_id = ? AND editor_id = ?`,
    ).run("2020-01-01T00:00:00.000Z", "tenant-alpha", "ed-expired");

    const listed = await invokeRoute(handler, {
      method: "GET",
      urlPath: `${F22_API_BASE}/presence?docId=doc-presence`,
      headers: authHeaders,
    });
    expect(listed.statusCode).toBe(200);
    const body = listed.bodyJson as {
      evictedCount: number;
      activeCount: number;
      sessions: Array<{ editorId: string }>;
    };
    expect(body.evictedCount).toBe(1);
    expect(body.activeCount).toBe(1);
    expect(body.sessions[0]?.editorId).toBe("ed-active");
  });

  it("enforces optimistic locking 409 on stale PATCH expectedVersion", async () => {
    const { handler, keyA } = setupHarness();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const created = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "lock-snap-001",
        docId: "doc-lock",
        operations: [{ clientId: "ed-1", clock: 1, key: "k", value: "v1" }],
      },
    });
    const snapId = (created.bodyJson as { id: string }).id;

    const updated = await invokeRoute(handler, {
      method: "PATCH",
      urlPath: `${F22_API_BASE}/${snapId}`,
      headers: authHeaders,
      body: {
        expectedVersion: 1,
        operations: [{ clientId: "ed-1", clock: 2, key: "k", value: "v2" }],
      },
    });
    expect(updated.statusCode).toBe(200);
    expect((updated.bodyJson as { version: number }).version).toBe(2);

    const stale = await invokeRoute(handler, {
      method: "PATCH",
      urlPath: `${F22_API_BASE}/${snapId}`,
      headers: authHeaders,
      body: {
        expectedVersion: 1,
        operations: [{ clientId: "ed-1", clock: 3, key: "k", value: "v3" }],
      },
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.bodyJson as { code: string }).code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("replays identical idempotency keys (200) and rejects mismatched payloads (409)", async () => {
    const { handler, keyA } = setupHarness();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const first = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "idem-001",
        docId: "doc-idem",
        operations: [{ clientId: "ed-1", clock: 1, key: "k", value: "same" }],
      },
    });
    expect(first.statusCode).toBe(201);

    const replay = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "idem-001",
        docId: "doc-idem",
        operations: [{ clientId: "ed-1", clock: 1, key: "k", value: "same" }],
      },
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.bodyJson as { replayed: boolean; id: string }).replayed).toBe(true);
    expect((replay.bodyJson as { id: string }).id).toBe((first.bodyJson as { id: string }).id);

    const conflict = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "idem-001",
        docId: "doc-idem",
        operations: [{ clientId: "ed-1", clock: 1, key: "k", value: "DIFFERENT" }],
      },
    });
    expect(conflict.statusCode).toBe(409);
    expect((conflict.bodyJson as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("prevents cross-tenant IDOR access (404)", async () => {
    const { handler, keyA, keyB } = setupHarness();

    const created = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        idempotencyKey: "idor-snap-001",
        docId: "doc-idor",
        operations: [{ clientId: "ed-1", clock: 1, key: "secret", value: "alpha-only" }],
      },
    });
    const snapId = (created.bodyJson as { id: string }).id;

    const getOther = await invokeRoute(handler, {
      method: "GET",
      urlPath: `${F22_API_BASE}/${snapId}`,
      headers: { authorization: `Bearer ${keyB}` },
    });
    expect(getOther.statusCode).toBe(404);

    const patchOther = await invokeRoute(handler, {
      method: "PATCH",
      urlPath: `${F22_API_BASE}/${snapId}`,
      headers: { authorization: `Bearer ${keyB}` },
      body: {
        expectedVersion: 1,
        operations: [{ clientId: "ed-b", clock: 9, key: "secret", value: "hijacked" }],
      },
    });
    expect(patchOther.statusCode).toBe(404);

    const delOther = await invokeRoute(handler, {
      method: "DELETE",
      urlPath: `${F22_API_BASE}/${snapId}`,
      headers: { authorization: `Bearer ${keyB}` },
    });
    expect(delOther.statusCode).toBe(404);
  });

  it("rejects spoofed identity headers with 403", async () => {
    const { handler, keyA } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "GET",
      urlPath: F22_API_BASE,
      headers: {
        authorization: `Bearer ${keyA}`,
        "x-tenant-id": "tenant-evil",
      },
    });
    expect(res.statusCode).toBe(403);
  });

  it("returns 429 with Retry-After when tenant rate limit is exceeded", async () => {
    const { handler, keyA } = setupHarness({ rateLimitCapacity: 1 });
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const first = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "rl-snap-001",
        docId: "doc-rl",
        operations: [{ clientId: "ed-1", clock: 1, key: "k", value: 1 }],
      },
    });
    expect(first.statusCode).toBe(201);

    const second = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "rl-snap-002",
        docId: "doc-rl",
        operations: [{ clientId: "ed-1", clock: 2, key: "k", value: 2 }],
      },
    });
    expect(second.statusCode).toBe(429);
    expect(second.headers["retry-after"]).toBeDefined();
  });

  it("emits [SES-2] OWN06_PROVIDER_UNAVAILABLE envelope when WS relay is degraded", async () => {
    const { handler, keyA } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        idempotencyKey: "degraded-snap-001",
        docId: "doc-degraded",
        simulateWsDegraded: true,
        operations: [{ clientId: "ed-1", clock: 1, key: "k", value: "fallback" }],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.bodyJson as {
      degradedFallbackUsed: boolean;
      status: string;
      errorEnvelope?: { code: string; degraded_fallback_used: boolean };
    };
    expect(body.degradedFallbackUsed).toBe(true);
    expect(body.status).toBe("degraded_local_sync");
    expect(body.errorEnvelope?.code).toBe("OWN06_PROVIDER_UNAVAILABLE");
    expect(body.errorEnvelope?.degraded_fallback_used).toBe(true);
  });

  it("verifies audit chain integrity and detects tampering (409)", async () => {
    const { db, handler, keyA } = setupHarness();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "audit-snap-001",
        docId: "doc-audit",
        operations: [{ clientId: "ed-1", clock: 1, key: "k", value: "v1" }],
      },
    });
    await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "audit-snap-002",
        docId: "doc-audit",
        operations: [{ clientId: "ed-1", clock: 2, key: "k", value: "v2" }],
      },
    });

    const okVerify = await invokeRoute(handler, {
      method: "GET",
      urlPath: `${F22_API_BASE}/audit/verify`,
      headers: authHeaders,
    });
    expect(okVerify.statusCode).toBe(200);
    expect((okVerify.bodyJson as { ok: boolean; checkedCount: number }).ok).toBe(true);
    expect((okVerify.bodyJson as { checkedCount: number }).checkedCount).toBe(2);

    db.prepare(
      `UPDATE advance_grok_collab_crdt_snapshots_f22
       SET audit_checksum = 'deadbeef'
       WHERE tenant_id = ? AND idempotency_key = ?`,
    ).run("tenant-alpha", "audit-snap-002");

    const tampered = await invokeRoute(handler, {
      method: "GET",
      urlPath: `${F22_API_BASE}/audit/verify`,
      headers: authHeaders,
    });
    expect(tampered.statusCode).toBe(409);
    expect((tampered.bodyJson as { ok: boolean }).ok).toBe(false);
  });

  it("streams CRDT state and active presence via SSE", async () => {
    const { handler, keyA } = setupHarness();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const created = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "sse-snap-001",
        docId: "doc-sse",
        operations: [{ clientId: "ed-1", clock: 1, key: "k", value: "streamed" }],
      },
    });
    const snapId = (created.bodyJson as { id: string }).id;

    const stream = await invokeRoute(handler, {
      method: "GET",
      urlPath: `${F22_API_BASE}/${snapId}/stream`,
      headers: authHeaders,
    });
    expect(stream.statusCode).toBe(200);
    expect(stream.headers["content-type"]).toContain("text/event-stream");
    expect(stream.bodyText).toContain("com.kestrel.r15.r11_crdt_multiplayer_co_editing_presence.v1");
    expect(stream.bodyText).toContain("event: presence");
  });

  it("cascades delete to presence sessions while keeping usage ledger immutable", async () => {
    const { db, handler, keyA } = setupHarness();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const created = await invokeRoute(handler, {
      method: "POST",
      urlPath: F22_API_BASE,
      headers: authHeaders,
      body: {
        idempotencyKey: "cascade-snap-001",
        docId: "doc-cascade",
        operations: [
          { clientId: "ed-1", clock: 1, key: "a", value: 1 },
          { clientId: "ed-1", clock: 2, key: "b", value: 2 },
        ],
      },
    });
    const snapId = (created.bodyJson as { id: string }).id;

    await invokeRoute(handler, {
      method: "POST",
      urlPath: `${F22_API_BASE}/presence`,
      headers: authHeaders,
      body: {
        snapshotId: snapId,
        docId: "doc-cascade",
        editorId: "ed-1",
        cursor: { line: 0, col: 0, selectionLen: 0 },
      },
    });

    const beforeDeleteUsage = getTenantUsageTotal(db, "tenant-alpha", F22_FEATURE_ID);
    expect(beforeDeleteUsage).toBe(2);

    const del = await invokeRoute(handler, {
      method: "DELETE",
      urlPath: `${F22_API_BASE}/${snapId}`,
      headers: authHeaders,
    });
    expect(del.statusCode).toBe(200);

    const remainingPresence = db
      .prepare(`SELECT COUNT(*) AS cnt FROM advance_grok_f22_presence_sessions WHERE snapshot_id = ?`)
      .get(snapId) as { cnt: number } | undefined;
    expect(Number(remainingPresence?.cnt ?? -1)).toBe(0);

    const afterDeleteUsage = getTenantUsageTotal(db, "tenant-alpha", F22_FEATURE_ID);
    expect(afterDeleteUsage).toBeGreaterThanOrEqual(beforeDeleteUsage);
  });

  it("supports /api/v2/r15-f22 alias base and returns PASS on unmatched routes", async () => {
    const { handler, keyA } = setupHarness();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const aliasHealth = await invokeRoute(handler, {
      method: "GET",
      urlPath: `${F22_ALIAS_BASE}/healthz`,
      headers: authHeaders,
    });
    expect(aliasHealth.statusCode).toBe(200);
    expect((aliasHealth.bodyJson as { featureId: string }).featureId).toBe(F22_FEATURE_ID);

    const unmatched = await invokeRoute(handler, {
      method: "GET",
      urlPath: "/api/v2/unrelated-endpoint",
      headers: authHeaders,
    });
    expect(unmatched.returnedPass).toBe(true);
  });
});
