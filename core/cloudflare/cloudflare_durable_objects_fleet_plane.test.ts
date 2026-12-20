import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import {
  getTenantUsageTotal,
  openBatch2Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch2-runtime.ts";
import { createCloudflareFleetPlaneRoute } from "../../server/routes/cloudflare-durable-objects-fleet-plane.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F06_ALIAS_BASE,
  F06_API_BASE,
  F06_FEATURE_ID,
} from "./cloudflare_durable_objects_fleet_plane_schema.ts";
import {
  applyR22BitmapPrefilter,
  buildCostBasedQueryPlan,
  computeReciprocalRankFusion,
} from "./cloudflare_durable_objects_fleet_plane_service.ts";

interface CapturedResponse {
  status: number;
  body: unknown;
  rawText: string;
  headers: Map<string, string>;
}

function makeCtx(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): { ctx: RouteContext; captured: CapturedResponse } {
  const captured: CapturedResponse = {
    status: 200,
    body: undefined,
    rawText: "",
    headers: new Map<string, string>(),
  };
  const req = { headers } as unknown as IncomingMessage;
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string) {
      captured.headers.set(name.toLowerCase(), value);
    },
    end(chunk?: string) {
      captured.status = res.statusCode;
      if (typeof chunk === "string") captured.rawText += chunk;
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
    },
  } as unknown as ServerResponse;

  const parsedUrl = new URL(`http://localhost${path}`);
  const ctx: RouteContext = {
    req,
    res,
    url: parsedUrl,
    path: parsedUrl.pathname,
    method,
    auth: { kind: "loopback", scopes: ["client"] },
    json(_r, status, payload) {
      captured.status = status;
      captured.body = payload;
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
    },
    async readBody() {
      return body;
    },
  };
  return { ctx, captured };
}

describe("R15-F06 Cloudflare Durable Objects Fleet Plane (100% Issue #6 production parity)", () => {
  it("computes deterministic Reciprocal Rank Fusion scores", () => {
    const fused = computeReciprocalRankFusion(["doc-a", "doc-b"], ["doc-b", "doc-c"]);
    expect(fused[0]?.docId).toBe("doc-b");
    expect(fused.map((e) => e.docId)).toEqual(["doc-b", "doc-a", "doc-c"]);
  });

  it("plans predicate pushdown, spill-to-disk partitions, and R22 bitmap pre-filter intersection", () => {
    const plan = buildCostBasedQueryPlan(
      [
        { field: "region", op: "eq", value: "us-east" },
        { field: "status", op: "in", value: "active,warm" },
        { field: "body", op: "contains", value: "checkout" },
      ],
      10_000_000,
      450,
    );
    expect(plan.pushedDownPredicates).toHaveLength(2);
    expect(plan.residualPredicates).toHaveLength(1);
    expect(plan.spillToDiskRequired).toBe(true);
    expect(plan.spillPartitions).toBeGreaterThanOrEqual(2);
    expect(plan.hardMemoryCeilingMb).toBe(512);

    const pre = applyR22BitmapPrefilter(
      ["doc-1", "doc-secret", "doc-2"],
      ["doc-secret", "doc-2", "doc-3"],
      ["doc-1", "doc-2"],
    );
    expect(pre.lexicalFiltered).toEqual(["doc-1", "doc-2"]);
    expect(pre.vectorFiltered).toEqual(["doc-2"]);
    expect(pre.stats.applied).toBe(true);
    expect(pre.stats.filteredOutCount).toBe(2);
  });

  it("persists fleet query plans in SQLite, enforces R22 bitmap pre-filter, cursor pagination, SSE stream, optimistic locking, idempotency, alias route, and immutable usage ledger", async () => {
    const db = openBatch2Db(":memory:");
    const keyA = provisionApiKey(db, {
      tenantId: "tenant_a",
      actorId: "op_a",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    });
    const keyB = provisionApiKey(db, {
      tenantId: "tenant_b",
      actorId: "op_b",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    });
    const route = createCloudflareFleetPlaneRoute({ db });

    const payload = {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "idem-f06-0001",
      shardKey: "shard-us-east-1",
      queryText: "find active browser isolates",
      filters: [
        { field: "region", op: "eq", value: "us-east" },
        { field: "summary", op: "contains", value: "active" },
      ],
      lexicalRanking: ["doc-1", "doc-forbidden", "doc-2"],
      vectorRanking: ["doc-forbidden", "doc-2", "doc-3"],
      authorizedDocIds: ["doc-1", "doc-2"],
      estimatedCorpusSize: 10_000_000,
      memoryBudgetMb: 256,
    };

    const createCall = makeCtx(
      "POST",
      F06_API_BASE,
      { authorization: `Bearer ${keyA.rawKey}` },
      payload,
    );
    await route(createCall.ctx);
    expect(createCall.captured.status).toBe(201);
    const created = createCall.captured.body as {
      id: string;
      version: number;
      fusedResults: Array<{ docId: string }>;
      queryPlan: { pushedDownPredicates: unknown[]; residualPredicates: unknown[] };
      bitmapPrefilter: { applied: boolean; filteredOutCount: number };
      event: { type: string };
    };
    expect(created.id).toMatch(/^f06_/);
    expect(created.fusedResults.map((r) => r.docId)).toEqual(["doc-2", "doc-1"]);
    expect(created.queryPlan.pushedDownPredicates).toHaveLength(1);
    expect(created.queryPlan.residualPredicates).toHaveLength(1);
    expect(created.bitmapPrefilter.applied).toBe(true);
    expect(created.bitmapPrefilter.filteredOutCount).toBe(2);
    expect(created.event.type).toBe("com.kestrel.r15.cloudflare_durable_objects_fleet_plane.v1");

    // SSE progress stream (FR02)
    const sseCall = makeCtx("GET", `${F06_API_BASE}/${created.id}/stream`, {
      authorization: `Bearer ${keyA.rawKey}`,
    });
    await route(sseCall.ctx);
    expect(sseCall.captured.status).toBe(200);
    expect(sseCall.captured.headers.get("content-type")).toContain("text/event-stream");
    expect(sseCall.captured.rawText).toContain("event: query.planned");
    expect(sseCall.captured.rawText).toContain("event: r22.bitmap_prefilter");

    // /healthz alias
    const healthz = makeCtx("GET", `${F06_ALIAS_BASE}/healthz`, {
      authorization: `Bearer ${keyA.rawKey}`,
    });
    await route(healthz.ctx);
    expect(healthz.captured.status).toBe(200);
    expect((healthz.captured.body as { bufferedSpans: number }).bufferedSpans).toBeGreaterThanOrEqual(1);

    // Idempotent replay -> 200
    const replayCall = makeCtx(
      "POST",
      F06_ALIAS_BASE,
      { authorization: `Bearer ${keyA.rawKey}` },
      payload,
    );
    await route(replayCall.ctx);
    expect(replayCall.captured.status).toBe(200);
    expect((replayCall.captured.body as { id: string }).id).toBe(created.id);

    // Divergent payload -> 409
    const conflictCall = makeCtx(
      "POST",
      F06_API_BASE,
      { authorization: `Bearer ${keyA.rawKey}` },
      { ...payload, queryText: "mutated query" },
    );
    await route(conflictCall.ctx);
    expect(conflictCall.captured.status).toBe(409);

    // Cross-tenant IDOR -> 404
    const idorGet = makeCtx("GET", `${F06_API_BASE}/${created.id}`, {
      authorization: `Bearer ${keyB.rawKey}`,
    });
    await route(idorGet.ctx);
    expect(idorGet.captured.status).toBe(404);

    // Optimistic locking PATCH -> 200 then stale 409
    const patchOk = makeCtx(
      "PATCH",
      `${F06_API_BASE}/${created.id}`,
      { authorization: `Bearer ${keyA.rawKey}` },
      { expectedVersion: 1, status: "completed", notes: "verified" },
    );
    await route(patchOk.ctx);
    expect(patchOk.captured.status).toBe(200);
    expect((patchOk.captured.body as { version: number }).version).toBe(2);

    const patchStale = makeCtx(
      "PATCH",
      `${F06_API_BASE}/${created.id}`,
      { authorization: `Bearer ${keyA.rawKey}` },
      { expectedVersion: 1, status: "cancelled" },
    );
    await route(patchStale.ctx);
    expect(patchStale.captured.status).toBe(409);

    // DELETE keeps immutable usage ledger intact
    const usageBefore = getTenantUsageTotal(db, "tenant_a", F06_FEATURE_ID);
    expect(usageBefore).toBeGreaterThan(0);

    const delCall = makeCtx("DELETE", `${F06_ALIAS_BASE}/${created.id}`, {
      authorization: `Bearer ${keyA.rawKey}`,
    });
    await route(delCall.ctx);
    expect(delCall.captured.status).toBe(200);
    expect(getTenantUsageTotal(db, "tenant_a", F06_FEATURE_ID)).toBe(usageBefore);
  });

  it("supports cursor pagination, audit chain tamper detection, and P95 < 120ms complex query SLA", async () => {
    const db = openBatch2Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant_sla",
      actorId: "op_sla",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    });
    const route = createCloudflareFleetPlaneRoute({
      db,
      limiter: new TenantTokenBucketLimiter(100, 100),
    });

    const latencies: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const start = performance.now();
      const res = makeCtx(
        "POST",
        F06_API_BASE,
        { authorization: `Bearer ${key.rawKey}` },
        {
          schemaVersion: "internal.core.v1",
          idempotencyKey: `idem-sla-${i}`,
          shardKey: `shard-${i % 4}`,
          queryText: `complex federated query ${i}`,
          filters: [{ field: "region", op: "eq", value: "eu-west" }],
          lexicalRanking: ["d1", "d2", "d3"],
          vectorRanking: ["d2", "d4", "d1"],
          authorizedDocIds: ["d1", "d2", "d4"],
          estimatedCorpusSize: 10_000_000,
          memoryBudgetMb: 256,
        },
      );
      await route(res.ctx);
      expect(res.captured.status).toBe(201);
      latencies.push(performance.now() - start);
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
    expect(p95).toBeLessThan(120);

    // Cursor pagination (page 1 -> page 2)
    const page1 = makeCtx("GET", `${F06_API_BASE}?limit=5`, {
      authorization: `Bearer ${key.rawKey}`,
    });
    await route(page1.ctx);
    const p1Body = page1.captured.body as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(p1Body.items).toHaveLength(5);
    expect(p1Body.nextCursor).toBeTruthy();

    const page2 = makeCtx("GET", `${F06_API_BASE}?limit=5&cursor=${p1Body.nextCursor}`, {
      authorization: `Bearer ${key.rawKey}`,
    });
    await route(page2.ctx);
    const p2Body = page2.captured.body as { items: Array<{ id: string }>; nextCursor: string | null };
    expect(p2Body.items).toHaveLength(5);
    expect(p2Body.items[0]?.id).not.toBe(p1Body.items[0]?.id);

    // Audit chain valid -> tamper row -> invalid
    const auditOk = makeCtx("GET", `${F06_API_BASE}/audit/verify`, {
      authorization: `Bearer ${key.rawKey}`,
    });
    await route(auditOk.ctx);
    expect((auditOk.captured.body as { valid: boolean }).valid).toBe(true);

    db.prepare(`UPDATE advance_grok_core_f06_state_f06 SET audit_checksum = 'tampered' WHERE id = ?`).run(
      p1Body.items[0]?.id ?? "",
    );
    const auditBad = makeCtx("GET", `${F06_API_BASE}/audit/verify`, {
      authorization: `Bearer ${key.rawKey}`,
    });
    await route(auditBad.ctx);
    expect((auditBad.captured.body as { valid: boolean }).valid).toBe(false);
  });

  it("rejects spoofed headers (403), missing auth (401), >512MB ceiling (400), and enforces 429 + SES-2 fallback envelope", async () => {
    const db = openBatch2Db(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant_sec",
      actorId: "op_sec",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    });
    const route = createCloudflareFleetPlaneRoute({
      db,
      limiter: new TenantTokenBucketLimiter(2, 0.001),
      breaker: new SlidingWindowCircuitBreaker(2, 30_000, 15_000),
    });

    // Unauthenticated -> 401
    const unauth = makeCtx("GET", F06_API_BASE, {});
    await route(unauth.ctx);
    expect(unauth.captured.status).toBe(401);

    // Spoofed header -> 403
    const spoofed = makeCtx("GET", F06_API_BASE, {
      authorization: `Bearer ${key.rawKey}`,
      "x-tenant-id": "victim_tenant",
    });
    await route(spoofed.ctx);
    expect(spoofed.captured.status).toBe(403);

    // Exceeds hard 512 MB memory ceiling -> 400
    const oomPayload = makeCtx(
      "POST",
      F06_API_BASE,
      { authorization: `Bearer ${key.rawKey}` },
      {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-oom-1",
        shardKey: "shard-oom",
        queryText: "too much memory",
        memoryBudgetMb: 1024,
      },
    );
    await route(oomPayload.ctx);
    expect(oomPayload.captured.status).toBe(400);

    // Degraded fallback emits SES-2 envelope
    const fallbackCall = makeCtx(
      "POST",
      F06_API_BASE,
      { authorization: `Bearer ${key.rawKey}` },
      {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-deg-1",
        shardKey: "shard-1",
        queryText: "fallback query",
        lexicalRanking: ["d1"],
        vectorRanking: ["d2"],
        simulatePoolDegraded: true,
      },
    );
    await route(fallbackCall.ctx);
    expect(fallbackCall.captured.status).toBe(201);
    const fb = fallbackCall.captured.body as {
      degradedFallbackUsed: boolean;
      fallbackEnvelope?: { code: string; degraded_fallback_used: boolean; correlation_id: string };
    };
    expect(fb.degradedFallbackUsed).toBe(true);
    expect(fb.fallbackEnvelope?.code).toBe("OWN07_PROVIDER_UNAVAILABLE");
    expect(fb.fallbackEnvelope?.degraded_fallback_used).toBe(true);
    expect(fb.fallbackEnvelope?.correlation_id).toMatch(/^corr_/);

    // Second call succeeds, third hits 429
    const ok2 = makeCtx(
      "POST",
      F06_API_BASE,
      { authorization: `Bearer ${key.rawKey}` },
      {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-deg-2",
        shardKey: "shard-1",
        queryText: "second query",
      },
    );
    await route(ok2.ctx);
    expect(ok2.captured.status).toBe(201);

    const limited = makeCtx(
      "POST",
      F06_API_BASE,
      { authorization: `Bearer ${key.rawKey}` },
      {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "idem-deg-3",
        shardKey: "shard-1",
        queryText: "third query",
      },
    );
    await route(limited.ctx);
    expect(limited.captured.status).toBe(429);
    expect(limited.captured.headers.get("retry-after")).toBeTruthy();

    // Unmatched route returns PASS
    const unmatched = makeCtx("GET", "/api/v2/unrelated", {});
    expect(await route(unmatched.ctx)).toBe(PASS);
  });
});
