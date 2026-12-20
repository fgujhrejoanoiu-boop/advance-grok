import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch15Db } from "../../server/prod/batch15-runtime.ts";
import { createFairSharePoolRoute } from "../../server/routes/multi-tenant-fair-share-pool-preemption.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F73_ALIAS_BASE,
  F73_API_BASE,
} from "./multi_tenant_fair_share_pool_preemption_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f73-fair-share-pool-signing-key-0123456789abcdef",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createFairSharePoolRoute>,
  input: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<InvokeResult> {
  let status = 200;
  let body: Record<string, unknown> = {};
  let rawText = "";
  const req = {
    method: input.method,
    url: input.url,
    headers: input.headers ?? {},
  } as unknown as IncomingMessage;
  const res = {
    setHeader() {
      return this;
    },
    writeHead(code: number) {
      status = code;
      return this;
    },
    write(chunk: string | Buffer) {
      rawText += chunk.toString();
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) rawText += chunk.toString();
    },
  } as unknown as ServerResponse;

  const parsedUrl = new URL(`http://127.0.0.1${input.url}`);
  const ctx: RouteContext = {
    req,
    res,
    url: parsedUrl,
    path: parsedUrl.pathname,
    method: input.method,
    auth: null as unknown as RouteContext["auth"],
    json(_r, code, payload) {
      status = code;
      body = payload as Record<string, unknown>;
    },
    async readBody() {
      return input.body === undefined ? "" : JSON.stringify(input.body);
    },
  };

  await handler(ctx);
  return { status, body, rawText };
}

describe("R15-F73 Multi-Tenant Fair-Share Pool & Preemption", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch15Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f73-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f73-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f73-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createFairSharePoolRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("schedules interactive workload within the <500ms P99 boot latency SLA", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f73-interactive-001",
        workloadClass: "interactive",
        requestedSlots: 2,
        poolQuotaSlots: 8,
        activeClusterUtilizationPct: 45,
        tenantWeight: 2,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.workloadClass).toBe("interactive");
    expect(data.status).toBe("scheduled");
    expect(Number(data.bootLatencyMs)).toBeLessThan(500);
    expect(result.within500msSla).toBe(true);
    expect(data.preemptedCheckpointId).toBeNull();
    expect(result.schedulerAlgorithm).toBe("weighted_deficit_round_robin");
  });

  it("preempts a lower-priority batch run to an F60 checkpoint under >=85% utilization", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f73-preempt-001",
        workloadClass: "interactive",
        requestedSlots: 3,
        poolQuotaSlots: 10,
        activeClusterUtilizationPct: 92,
        tenantWeight: 3,
        preemptibleBatchRunId: "batch-run-77",
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("scheduled");
    expect(String(data.preemptedCheckpointId)).toMatch(/^chk-f60-/);
    expect(result.preemptionTriggered).toBe(true);
    expect(result.checkpointHandoffFeature).toBe("R15-F60");
    expect(Number(data.bootLatencyMs)).toBeLessThan(500);
  });

  it("queues batch workload when pool quota is saturated", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f73-batch-queued-001",
        workloadClass: "batch",
        requestedSlots: 12,
        poolQuotaSlots: 4,
        activeClusterUtilizationPct: 80,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("queued");
    expect(data.degradedFallbackUsed).toBe(true);
    expect(result.quotaExceeded).toBe(true);
    expect(result.allocatedSlots).toBe(0);
  });

  it("supports the /api/v2/r15-f73 alias route", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F73_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f73-alias-001",
        workloadClass: "interactive",
        requestedSlots: 1,
        poolQuotaSlots: 4,
        activeClusterUtilizationPct: 30,
      },
    });
    expect(res.status).toBe(201);
    expect((res.body.data as Record<string, unknown>).workloadClass).toBe("interactive");
  });

  it("verifies HMAC-SHA256 scheduler receipt (200) and rejects tampered signature (401)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f73-hmac-001",
        workloadClass: "interactive",
        requestedSlots: 2,
        poolQuotaSlots: 6,
        activeClusterUtilizationPct: 50,
      },
    });
    const record = created.body.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F73_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        workloadClass: "interactive",
        poolQuotaSlots: 6,
        schedulerReceiptHmac: record.schedulerReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F73_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        workloadClass: "interactive",
        poolQuotaSlots: 6,
        schedulerReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f73-idem-001",
      workloadClass: "interactive",
      requestedSlots: 2,
      poolQuotaSlots: 8,
      activeClusterUtilizationPct: 40,
    };
    const first = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, requestedSlots: 5 },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces optimistic locking (409) on PATCH updates", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f73-optlock-001",
        workloadClass: "batch",
        requestedSlots: 2,
        poolQuotaSlots: 6,
        activeClusterUtilizationPct: 50,
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const updated = await invoke(handler, {
      method: "PATCH",
      url: `${F73_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "running", notes: "Promoted from pool" },
    });
    expect(updated.status).toBe(200);
    expect((updated.body.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F73_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "cancelled" },
    });
    expect(stale.status).toBe(409);
  });

  it("isolates records across tenants with 404", async () => {
    const { handler, tenantA, tenantB } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f73-iso-001",
        workloadClass: "interactive",
        requestedSlots: 1,
        poolQuotaSlots: 4,
        activeClusterUtilizationPct: 25,
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const crossTenant = await invoke(handler, {
      method: "GET",
      url: `${F73_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(crossTenant.status).toBe(404);
  });

  it("enforces RBAC (401 unauthenticated, 403 read-only write)", async () => {
    const { handler, tenantAReadOnly } = setup();
    const unauth = await invoke(handler, { method: "GET", url: F73_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f73-rbac-001",
        workloadClass: "interactive",
        requestedSlots: 1,
        poolQuotaSlots: 4,
        activeClusterUtilizationPct: 20,
      },
    });
    expect(forbidden.status).toBe(403);
  });

  it("streams SSE events, verifies audit chain, reports health, and deletes records", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f73-ops-001",
        workloadClass: "interactive",
        requestedSlots: 2,
        poolQuotaSlots: 8,
        activeClusterUtilizationPct: 88,
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const health = await invoke(handler, {
      method: "GET",
      url: `${F73_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);
    expect((health.body.data as Record<string, unknown>).featureId).toBe("R15-F73");

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F73_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("fair_share.preempted");

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F73_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F73_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
  });

  it("enforces per-tenant rate limiting with 429", async () => {
    const { handler, tenantA } = setup(2);
    const makeBody = (k: string) => ({
      idempotencyKey: k,
      workloadClass: "interactive",
      requestedSlots: 1,
      poolQuotaSlots: 4,
      activeClusterUtilizationPct: 30,
    });
    const first = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: makeBody("f73-rl-1"),
    });
    const second = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: makeBody("f73-rl-2"),
    });
    const third = await invoke(handler, {
      method: "POST",
      url: F73_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: makeBody("f73-rl-3"),
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(third.status).toBe(429);
  });
});
