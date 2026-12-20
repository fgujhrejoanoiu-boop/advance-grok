import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch16Db } from "../../server/prod/batch16-runtime.ts";
import { createOpenWeightModelsRoute } from "../../server/routes/open-weight-browser-actuation-gui-grounding.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F79_ALIAS_BASE,
  F79_API_BASE,
  F79_FEATURE_ID,
} from "./open_weight_browser_actuation_gui_grounding_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f79-batch16-signing-key-0123456789abcdef",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createOpenWeightModelsRoute>,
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

describe("R15-F79 Open-Weight AI Models: Autonomous Browser Actuation & GUI Grounding", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch16Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f79-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f79-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f79-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createOpenWeightModelsRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("approves a commercially permissive model meeting >=85% grounding and <=400ms P95 latency", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-approve-001",
        modelId: "os-gui-grounder-7b",
        licenseSpdx: "Apache-2.0",
        quantization: "bf16",
        groundingAccuracyPct: 92.4,
        p95LatencyMs: 210,
        vramGb: 48,
        sovereignOfflineReady: true,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("approved");
    expect(result.commercialLicensePermitted).toBe(true);
    expect(result.groundingMeetsThreshold).toBe(true);
    expect(result.latencyMeetsThreshold).toBe(true);
    expect(result.recommendedQuantization).toBe("bf16");
    expect(String(data.benchmarkReceiptHmac)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects non-permissive Qwen-Research license even when benchmarks pass", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-license-001",
        modelId: "qwen-gui-research-7b",
        licenseSpdx: "Qwen-Research",
        quantization: "fp16",
        groundingAccuracyPct: 94.0,
        p95LatencyMs: 180,
        vramGb: 24,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("rejected");
    expect(result.commercialLicensePermitted).toBe(false);
    expect(result.rejectionReasons).toEqual(["non_permissive_license:Qwen-Research"]);
  });

  it("rejects grounding accuracy below 85% and recommends optimal quantization tier", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-acc-001",
        modelId: "lite-grounder-3b",
        licenseSpdx: "MIT",
        quantization: "gguf-q4",
        groundingAccuracyPct: 79.5,
        p95LatencyMs: 150,
        vramGb: 12,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("rejected");
    expect(result.groundingMeetsThreshold).toBe(false);
    expect(result.recommendedQuantization).toBe("gguf-q4");
  });

  it("rejects P95 latency above 400ms and recommends int8/awq-4bit quantization", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-lat-001",
        modelId: "heavy-grounder-32b",
        licenseSpdx: "BSD-3-Clause",
        quantization: "fp16",
        groundingAccuracyPct: 91.0,
        p95LatencyMs: 620,
        vramGb: 20,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("rejected");
    expect(result.latencyMeetsThreshold).toBe(false);
    expect(result.recommendedQuantization).toBe("awq-4bit");
  });

  it("supports the /api/v2/r15-f79 alias route", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F79_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-alias-001",
        modelId: "alias-grounder-8b",
        licenseSpdx: "MIT",
        quantization: "int8",
        groundingAccuracyPct: 88.5,
        p95LatencyMs: 310,
        vramGb: 24,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    expect(data.status).toBe("approved");
    expect((data.result as Record<string, unknown>).recommendedQuantization).toBe("int8");
  });

  it("verifies HMAC-SHA256 benchmark receipt (200) and rejects tampered receipt (401)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-hmac-001",
        modelId: "signed-grounder-7b",
        licenseSpdx: "Apache-2.0",
        quantization: "awq-4bit",
        groundingAccuracyPct: 89.2,
        p95LatencyMs: 240,
        vramGb: 16,
      },
    });
    const record = created.body.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F79_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        modelId: record.modelId,
        quantization: record.quantization,
        benchmarkReceiptHmac: record.benchmarkReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F79_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        modelId: record.modelId,
        quantization: record.quantization,
        benchmarkReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
    expect(bad.body.valid).toBe(false);
  });

  it("enforces idempotency replay (200) and payload conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f79-idem-001",
      modelId: "idem-grounder-7b",
      licenseSpdx: "Apache-2.0",
      quantization: "int8",
      groundingAccuracyPct: 87.0,
      p95LatencyMs: 290,
      vramGb: 24,
    };
    const first = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, groundingAccuracyPct: 95.0 },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces optimistic locking on PATCH (200 then 409 on stale version)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-opt-001",
        modelId: "lock-grounder-7b",
        licenseSpdx: "MIT",
        quantization: "int8",
        groundingAccuracyPct: 86.5,
        p95LatencyMs: 300,
        vramGb: 24,
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const patched = await invoke(handler, {
      method: "PATCH",
      url: `${F79_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "deprecated", notes: "Superseded by v2" },
    });
    expect(patched.status).toBe(200);
    expect((patched.body.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F79_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stale.status).toBe(409);
  });

  it("enforces cross-tenant isolation returning 404", async () => {
    const { handler, tenantA, tenantB } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-iso-001",
        modelId: "private-grounder-7b",
        licenseSpdx: "Apache-2.0",
        quantization: "bf16",
        groundingAccuracyPct: 90.0,
        p95LatencyMs: 220,
        vramGb: 48,
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const getOther = await invoke(handler, {
      method: "GET",
      url: `${F79_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(getOther.status).toBe(404);

    const delOther = await invoke(handler, {
      method: "DELETE",
      url: `${F79_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(delOther.status).toBe(404);
  });

  it("enforces RBAC returning 401 for unauthenticated and 403 for read-only key on POST", async () => {
    const { handler, tenantAReadOnly } = setup();
    const unauth = await invoke(handler, { method: "GET", url: F79_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f79-ro-001",
        modelId: "blocked-grounder-7b",
        licenseSpdx: "Apache-2.0",
        quantization: "int8",
        groundingAccuracyPct: 89.0,
        p95LatencyMs: 250,
        vramGb: 24,
      },
    });
    expect(forbidden.status).toBe(403);
  });

  it("enforces per-tenant rate limiting returning 429 when bucket exhausted", async () => {
    const { handler, tenantA } = setup(2);
    const r1 = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-rl-1",
        modelId: "rl-model-1",
        licenseSpdx: "Apache-2.0",
        quantization: "int8",
        groundingAccuracyPct: 88,
        p95LatencyMs: 250,
        vramGb: 24,
      },
    });
    const r2 = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-rl-2",
        modelId: "rl-model-2",
        licenseSpdx: "MIT",
        quantization: "int8",
        groundingAccuracyPct: 89,
        p95LatencyMs: 260,
        vramGb: 24,
      },
    });
    const r3 = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-rl-3",
        modelId: "rl-model-3",
        licenseSpdx: "BSD-3-Clause",
        quantization: "int8",
        groundingAccuracyPct: 90,
        p95LatencyMs: 270,
        vramGb: 24,
      },
    });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(429);
  });

  it("streams SSE evaluation events, verifies audit chain, reports health, and deletes records", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-ops-001",
        modelId: "ops-grounder-1",
        licenseSpdx: "Apache-2.0",
        quantization: "int8",
        groundingAccuracyPct: 90.0,
        p95LatencyMs: 280,
        vramGb: 24,
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    await invoke(handler, {
      method: "POST",
      url: F79_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f79-ops-002",
        modelId: "ops-grounder-2",
        licenseSpdx: "MIT",
        quantization: "awq-4bit",
        groundingAccuracyPct: 86.0,
        p95LatencyMs: 220,
        vramGb: 16,
      },
    });

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F79_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("open_weight_models.evaluated");

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F79_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);
    expect((audit.body.data as Record<string, unknown>).checkedCount).toBe(2);

    const health = await invoke(handler, {
      method: "GET",
      url: `${F79_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);
    expect((health.body.data as Record<string, unknown>).featureId).toBe(F79_FEATURE_ID);
    expect((health.body.data as Record<string, unknown>).status).toBe("healthy");

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F79_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
    expect(del.body.deletedId).toBe(id);

    const afterDel = await invoke(handler, {
      method: "GET",
      url: `${F79_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(afterDel.status).toBe(404);
  });
});
