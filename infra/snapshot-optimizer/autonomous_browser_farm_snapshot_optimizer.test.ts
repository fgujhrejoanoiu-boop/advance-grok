import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch16Db } from "../../server/prod/batch16-runtime.ts";
import { createSnapshotOptimizerRoute } from "../../server/routes/autonomous-browser-farm-snapshot-optimizer.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F78_ALIAS_BASE,
  F78_API_BASE,
} from "./autonomous_browser_farm_snapshot_optimizer_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f78-snapshot-optimizer-signing-key-0123456789abcdef",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createSnapshotOptimizerRoute>,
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

describe("R15-F78 Autonomous Browser-Farm Snapshot Optimizer", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch16Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f78-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f78-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f78-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createSnapshotOptimizerRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("tunes warm VM pool achieving >=80% fleet utilization SLA", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f78-util-001",
        poolName: "us-east-chromium-warm",
        activeSessions: 90,
        forecastSessions: 100,
        currentWarmVms: 140,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.poolName).toBe("us-east-chromium-warm");
    expect(Number(data.fleetUtilizationPct)).toBeGreaterThanOrEqual(80);
    expect(result.meetsUtilizationSla).toBe(true);
    expect(data.status).toBe("scaling_down");
    expect(Number(data.targetWarmVms)).toBeGreaterThan(0);
  });

  it("meets <500ms Firecracker snapshot wake latency SLA", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f78-wake-001",
        poolName: "eu-west-firefox-warm",
        activeSessions: 40,
        forecastSessions: 50,
        currentWarmVms: 50,
        wakeLatencyMs: 240,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(Number(data.wakeLatencyMs)).toBeLessThan(500);
    expect(result.meetsWakeLatencySla).toBe(true);
    expect(data.degradedFallbackUsed).toBe(false);
  });

  it("elevates burst buffer pool when spikeDetected is true", async () => {
    const { handler, tenantA } = setup();
    const steady = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f78-steady-001",
        poolName: "ap-south-pool",
        activeSessions: 50,
        forecastSessions: 60,
        currentWarmVms: 60,
        spikeDetected: false,
      },
    });
    const spike = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f78-spike-001",
        poolName: "ap-south-pool",
        activeSessions: 50,
        forecastSessions: 60,
        currentWarmVms: 60,
        spikeDetected: true,
      },
    });
    expect(steady.status).toBe(201);
    expect(spike.status).toBe(201);
    const steadyData = steady.body.data as Record<string, unknown>;
    const spikeData = spike.body.data as Record<string, unknown>;
    const spikeResult = spikeData.result as Record<string, unknown>;
    expect(Number(spikeData.burstBufferVms)).toBeGreaterThan(Number(steadyData.burstBufferVms));
    expect(spikeData.status).toBe("scaling_up");
    expect(spikeResult.snapshotTier).toBe("firecracker_nvme_burst_pinned");
    expect((spike.body.event as Record<string, unknown>).type).toBe(
      "ai.advancegrok.snapshot_optimizer.spike_buffered",
    );
  });

  it("supports the /api/v2/r15-f78 alias route", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F78_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f78-alias-001",
        poolName: "alias-pool",
        activeSessions: 25,
        forecastSessions: 30,
        currentWarmVms: 30,
      },
    });
    expect(res.status).toBe(201);
    expect((res.body.data as Record<string, unknown>).poolName).toBe("alias-pool");
  });

  it("verifies HMAC-SHA256 optimizer receipt (200) and rejects tampered signature (401)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f78-hmac-001",
        poolName: "hmac-pool",
        activeSessions: 30,
        forecastSessions: 40,
        currentWarmVms: 40,
      },
    });
    const record = created.body.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F78_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        poolName: "hmac-pool",
        targetWarmVms: record.targetWarmVms,
        optimizerReceiptHmac: record.optimizerReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F78_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        poolName: "hmac-pool",
        targetWarmVms: record.targetWarmVms,
        optimizerReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f78-idem-001",
      poolName: "idem-pool",
      activeSessions: 20,
      forecastSessions: 25,
      currentWarmVms: 25,
    };
    const first = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, forecastSessions: 80 },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces optimistic locking (409) on PATCH updates", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f78-optlock-001",
        poolName: "optlock-pool",
        activeSessions: 15,
        forecastSessions: 20,
        currentWarmVms: 20,
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const updated = await invoke(handler, {
      method: "PATCH",
      url: `${F78_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "tuned", notes: "Applied to K8s HPA" },
    });
    expect(updated.status).toBe(200);
    expect((updated.body.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F78_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "draining" },
    });
    expect(stale.status).toBe(409);
  });

  it("isolates records across tenants with 404", async () => {
    const { handler, tenantA, tenantB } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f78-iso-001",
        poolName: "isolated-pool",
        activeSessions: 10,
        forecastSessions: 12,
        currentWarmVms: 12,
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const crossTenant = await invoke(handler, {
      method: "GET",
      url: `${F78_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(crossTenant.status).toBe(404);
  });

  it("enforces RBAC (401 unauthenticated, 403 read-only write)", async () => {
    const { handler, tenantAReadOnly } = setup();
    const unauth = await invoke(handler, { method: "GET", url: F78_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f78-rbac-001",
        poolName: "rbac-pool",
        activeSessions: 10,
        forecastSessions: 15,
        currentWarmVms: 15,
      },
    });
    expect(forbidden.status).toBe(403);
  });

  it("enforces per-tenant rate limiting with 429", async () => {
    const { handler, tenantA } = setup(2);
    const makeBody = (k: string) => ({
      idempotencyKey: k,
      poolName: "rl-pool",
      activeSessions: 10,
      forecastSessions: 15,
      currentWarmVms: 15,
    });
    const first = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: makeBody("f78-rl-1"),
    });
    const second = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: makeBody("f78-rl-2"),
    });
    const third = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: makeBody("f78-rl-3"),
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(third.status).toBe(429);
  });

  it("streams SSE events, verifies audit chain, reports health, and deletes records", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f78-ops-001",
        poolName: "ops-pool",
        activeSessions: 60,
        forecastSessions: 80,
        currentWarmVms: 70,
        spikeDetected: true,
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const health = await invoke(handler, {
      method: "GET",
      url: `${F78_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);
    expect((health.body.data as Record<string, unknown>).featureId).toBe("R15-F78");

    const listed = await invoke(handler, {
      method: "GET",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(listed.status).toBe(200);
    expect((listed.body.data as unknown[]).length).toBe(1);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F78_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("snapshot_optimizer.spike_buffered");

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F78_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F78_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
  });

  it("rejects invalid JSON and malformed payloads with 400", async () => {
    const { handler, tenantA } = setup();
    const badValidation = await invoke(handler, {
      method: "POST",
      url: F78_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "ab",
        poolName: "x",
        activeSessions: -1,
        forecastSessions: 0,
        currentWarmVms: 0,
      },
    });
    expect(badValidation.status).toBe(400);
    expect(badValidation.body.error).toBe("VALIDATION_ERROR");
  });
});
