import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch7Db } from "../../server/prod/batch7-runtime.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { createAutonomousAgentV2Route } from "../../server/routes/self-optimizing-autonomous-domain-agent-v2.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F35_ALIAS_BASE, F35_API_BASE } from "./self_optimizing_autonomous_domain_agent_v2_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "f35-test-signing-secret-at-least-32-bytes-long",
};

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  bodyText: string;
  json(): Record<string, unknown>;
}

function createHarness(rateLimitCapacity = 60) {
  const db = openBatch7Db(":memory:");
  const keyA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-alpha",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-beta",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const handler = createAutonomousAgentV2Route({
    db,
    env: TEST_ENV,
    rateLimitCapacity,
  });

  async function request(options: {
    method: string;
    path: string;
    apiKey?: string;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  }): Promise<{ passed: boolean; res: MockResponse }> {
    const headers: Record<string, string> = {};
    if (options.apiKey) {
      headers.authorization = `Bearer ${options.apiKey}`;
    }
    if (options.extraHeaders) {
      for (const [k, v] of Object.entries(options.extraHeaders)) {
        headers[k.toLowerCase()] = v;
      }
    }

    const req = {
      method: options.method,
      url: options.path,
      headers,
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;

    const responseHeaders: Record<string, string> = {};
    let statusCode = 200;
    let bodyText = "";
    let ended = false;

    const resObj = {
      get statusCode() {
        return statusCode;
      },
      set statusCode(code: number) {
        statusCode = code;
      },
      get headersSent() {
        return ended;
      },
      get writableEnded() {
        return ended;
      },
      setHeader(name: string, value: string | number | readonly string[]) {
        responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      },
      getHeader(name: string) {
        return responseHeaders[name.toLowerCase()];
      },
      writeHead(code: number, hdrs?: Record<string, string>) {
        statusCode = code;
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) {
            responseHeaders[k.toLowerCase()] = String(v);
          }
        }
        return resObj;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          bodyText += chunk.toString();
        }
        ended = true;
        return resObj;
      },
    } as unknown as ServerResponse;

    const url = new URL(options.path, "http://localhost:3000");
    const ctx: RouteContext = {
      req,
      res: resObj,
      url,
      path: url.pathname,
      method: options.method,
      auth: { remote: "127.0.0.1", token: null } as unknown as RouteContext["auth"],
      json(target, code, payload) {
        target.statusCode = code;
        target.setHeader("Content-Type", "application/json; charset=utf-8");
        target.end(JSON.stringify(payload));
      },
      async readBody() {
        return options.body;
      },
    };

    const out = await handler(ctx);
    const mockRes: MockResponse = {
      get statusCode() {
        return statusCode;
      },
      headers: responseHeaders,
      get bodyText() {
        return bodyText;
      },
      json() {
        return JSON.parse(bodyText) as Record<string, unknown>;
      },
    };
    return { passed: out === PASS, res: mockRes };
  }

  return { db, keyA: keyA.rawKey, keyB: keyB.rawKey, request };
}

function validPlanPayload(idempotencyKey = "idem-f35-001") {
  return {
    schemaVersion: "internal.core.v1",
    idempotencyKey,
    domain: "devops",
    objective: "Diagnose and self-optimize rollout latency across regional nodes",
    maxSteps: 8,
    tokenBudget: 4000,
    planNodes: [
      { id: "n1", action: "plan", dependsOn: [], estimatedTokens: 200 },
      { id: "n2", action: "tool_call", dependsOn: ["n1"], estimatedTokens: 450 },
      { id: "n3", action: "observe", dependsOn: ["n2"], estimatedTokens: 300 },
      { id: "n4", action: "reflect", dependsOn: ["n3"], estimatedTokens: 350 },
      { id: "n5", action: "finalize", dependsOn: ["n4"], estimatedTokens: 200 },
    ],
  };
}

describe("R15-F35 Self-Optimizing Autonomous Domain Agent v2", () => {
  it("returns PASS for unrelated routes", async () => {
    const h = createHarness();
    const out = await h.request({ method: "GET", path: "/api/v2/unrelated", apiKey: h.keyA });
    expect(out.passed).toBe(true);
  });

  it("reports healthy status on /health and /healthz", async () => {
    const h = createHarness();
    const res1 = await h.request({ method: "GET", path: `${F35_API_BASE}/health`, apiKey: h.keyA });
    expect(res1.res.statusCode).toBe(200);
    expect(res1.res.json().featureId).toBe("R15-F35");
    expect(res1.res.json().boundedReactGraphFlag).toBe(true);

    const res2 = await h.request({ method: "GET", path: `${F35_API_BASE}/healthz`, apiKey: h.keyA });
    expect(res2.res.statusCode).toBe(200);
    expect(res2.res.json().status).toBe("ok");
  });

  it("executes full SQLite CRUD lifecycle", async () => {
    const h = createHarness();
    const createRes = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: validPlanPayload("idem-crud-1"),
    });
    expect(createRes.res.statusCode).toBe(201);
    const created = createRes.res.json().run as Record<string, unknown>;
    const runId = String(created.id);
    expect(created.version).toBe(1);
    expect(created.status).toBe("completed");

    const listRes = await h.request({ method: "GET", path: F35_API_BASE, apiKey: h.keyA });
    expect(listRes.res.statusCode).toBe(200);
    expect(listRes.res.json().count).toBe(1);

    const getRes = await h.request({ method: "GET", path: `${F35_API_BASE}/${runId}`, apiKey: h.keyA });
    expect(getRes.res.statusCode).toBe(200);
    expect((getRes.res.json().run as Record<string, unknown>).id).toBe(runId);

    const patchRes = await h.request({
      method: "PATCH",
      path: `${F35_API_BASE}/${runId}`,
      apiKey: h.keyA,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(patchRes.res.statusCode).toBe(200);
    expect((patchRes.res.json().run as Record<string, unknown>).version).toBe(2);
    expect((patchRes.res.json().run as Record<string, unknown>).status).toBe("archived");

    const delRes = await h.request({ method: "DELETE", path: `${F35_API_BASE}/${runId}`, apiKey: h.keyA });
    expect(delRes.res.statusCode).toBe(200);
    expect(delRes.res.json().deleted).toBe(true);

    const afterDel = await h.request({ method: "GET", path: `${F35_API_BASE}/${runId}`, apiKey: h.keyA });
    expect(afterDel.res.statusCode).toBe(404);
  });

  it("performs topological ReAct graph execution with deterministic reward scoring", async () => {
    const h = createHarness();
    const payload = {
      ...validPlanPayload("idem-topo-1"),
      planNodes: [
        { id: "finalize", action: "finalize", dependsOn: ["reflect"], estimatedTokens: 150 },
        { id: "reflect", action: "reflect", dependsOn: ["observe"], estimatedTokens: 250 },
        { id: "observe", action: "observe", dependsOn: ["tool"], estimatedTokens: 200 },
        { id: "tool", action: "tool_call", dependsOn: ["plan"], estimatedTokens: 400 },
        { id: "plan", action: "plan", dependsOn: [], estimatedTokens: 150 },
      ],
    };
    const res = await h.request({ method: "POST", path: F35_API_BASE, apiKey: h.keyA, body: payload });
    expect(res.res.statusCode).toBe(201);
    const run = res.res.json().run as {
      stepCount: number;
      rewardScore: number;
      result: { executionOrder: string[]; totalEstimatedTokens: number };
    };
    expect(run.result.executionOrder).toEqual(["plan", "tool", "observe", "reflect", "finalize"]);
    expect(run.stepCount).toBe(5);
    expect(run.result.totalEstimatedTokens).toBe(1150);
    expect(run.rewardScore).toBeGreaterThan(0);
    expect(run.rewardScore).toBeLessThanOrEqual(1);
  });

  it("rejects cyclic plan graphs with 400 PLAN_GRAPH_CYCLE_DETECTED", async () => {
    const h = createHarness();
    const cyclic = {
      ...validPlanPayload("idem-cycle-1"),
      planNodes: [
        { id: "a", action: "plan", dependsOn: ["b"], estimatedTokens: 100 },
        { id: "b", action: "tool_call", dependsOn: ["a"], estimatedTokens: 100 },
      ],
    };
    const res = await h.request({ method: "POST", path: F35_API_BASE, apiKey: h.keyA, body: cyclic });
    expect(res.res.statusCode).toBe(400);
    expect(res.res.json().code).toBe("PLAN_GRAPH_CYCLE_DETECTED");
  });

  it("enforces tokenBudget ceilings with 400 TOKEN_BUDGET_EXCEEDED", async () => {
    const h = createHarness();
    const overBudget = {
      ...validPlanPayload("idem-budget-1"),
      tokenBudget: 300,
      planNodes: [
        { id: "n1", action: "plan", dependsOn: [], estimatedTokens: 200 },
        { id: "n2", action: "tool_call", dependsOn: ["n1"], estimatedTokens: 200 },
      ],
    };
    const res = await h.request({ method: "POST", path: F35_API_BASE, apiKey: h.keyA, body: overBudget });
    expect(res.res.statusCode).toBe(400);
    expect(res.res.json().code).toBe("TOKEN_BUDGET_EXCEEDED");
  });

  it("satisfies < 1500ms sandbox spin-up SLA", async () => {
    const h = createHarness();
    const res = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: validPlanPayload("idem-sla-1"),
    });
    expect(res.res.statusCode).toBe(201);
    const run = res.res.json().run as { spinupMs: number; result: { slaPassed: boolean } };
    expect(run.spinupMs).toBeLessThan(1500);
    expect(run.result.slaPassed).toBe(true);
  });

  it("returns 409 on optimistic locking version conflict", async () => {
    const h = createHarness();
    const createRes = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: validPlanPayload("idem-lock-1"),
    });
    const runId = String((createRes.res.json().run as Record<string, unknown>).id);
    const conflict = await h.request({
      method: "PATCH",
      path: `${F35_API_BASE}/${runId}`,
      apiKey: h.keyA,
      body: { expectedVersion: 9, status: "paused" },
    });
    expect(conflict.res.statusCode).toBe(409);
    expect(conflict.res.json().code).toBe("VERSION_CONFLICT");
  });

  it("replays identical idempotency keys and rejects conflicting payloads with 409", async () => {
    const h = createHarness();
    const payload = validPlanPayload("idem-replay-1");
    const first = await h.request({ method: "POST", path: F35_API_BASE, apiKey: h.keyA, body: payload });
    expect(first.res.statusCode).toBe(201);
    expect(first.res.json().idempotentReplay).toBe(false);

    const second = await h.request({ method: "POST", path: F35_API_BASE, apiKey: h.keyA, body: payload });
    expect(second.res.statusCode).toBe(200);
    expect(second.res.json().idempotentReplay).toBe(true);

    const mismatch = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: { ...payload, objective: "Different conflicting objective" },
    });
    expect(mismatch.res.statusCode).toBe(409);
    expect(mismatch.res.json().code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("prevents cross-tenant IDOR access with 404", async () => {
    const h = createHarness();
    const createRes = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: validPlanPayload("idem-idor-1"),
    });
    const runId = String((createRes.res.json().run as Record<string, unknown>).id);
    const crossRead = await h.request({
      method: "GET",
      path: `${F35_API_BASE}/${runId}`,
      apiKey: h.keyB,
    });
    expect(crossRead.res.statusCode).toBe(404);
  });

  it("rejects spoofed identity headers with 403", async () => {
    const h = createHarness();
    const res = await h.request({
      method: "GET",
      path: F35_API_BASE,
      apiKey: h.keyA,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(res.res.statusCode).toBe(403);
  });

  it("enforces tenant rate limit with 429", async () => {
    const h = createHarness(1);
    const first = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: validPlanPayload("idem-rate-1"),
    });
    expect(first.res.statusCode).toBe(201);

    const second = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: validPlanPayload("idem-rate-2"),
    });
    expect(second.res.statusCode).toBe(429);
    expect(second.res.json().code).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("returns [SES-2] degraded fallback envelope when sandbox is degraded", async () => {
    const h = createHarness();
    const res = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: { ...validPlanPayload("idem-degraded-1"), simulateSandboxDegraded: true },
    });
    expect(res.res.statusCode).toBe(201);
    const body = res.res.json();
    const run = body.run as { status: string; degradedFallbackUsed: boolean };
    const env = body.ses2Envelope as { code: string; degraded_fallback_used: boolean; retryable: boolean };
    expect(run.status).toBe("degraded");
    expect(run.degradedFallbackUsed).toBe(true);
    expect(env.code).toBe("CORE_F35_PROVIDER_UNAVAILABLE");
    expect(env.degraded_fallback_used).toBe(true);
    expect(env.retryable).toBe(true);
  });

  it("detects SQLite audit checksum tampering via /audit/verify", async () => {
    const h = createHarness();
    const createRes = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: validPlanPayload("idem-audit-1"),
    });
    const runId = String((createRes.res.json().run as Record<string, unknown>).id);

    const okAudit = await h.request({
      method: "GET",
      path: `${F35_API_BASE}/audit/verify`,
      apiKey: h.keyA,
    });
    expect(okAudit.res.statusCode).toBe(200);
    expect(okAudit.res.json().valid).toBe(true);

    h.db
      .prepare("UPDATE advance_grok_autonomous_agent_runs_f35 SET audit_checksum = 'tampered' WHERE id = ?")
      .run(runId);

    const tamperedAudit = await h.request({
      method: "GET",
      path: `${F35_API_BASE}/audit/verify`,
      apiKey: h.keyA,
    });
    expect(tamperedAudit.res.statusCode).toBe(409);
    expect(tamperedAudit.res.json().valid).toBe(false);
    expect(tamperedAudit.res.json().brokenAtId).toBe(runId);
  });

  it("streams bounded ReAct execution frames over SSE", async () => {
    const h = createHarness();
    const createRes = await h.request({
      method: "POST",
      path: F35_API_BASE,
      apiKey: h.keyA,
      body: validPlanPayload("idem-sse-1"),
    });
    const runId = String((createRes.res.json().run as Record<string, unknown>).id);
    const sse = await h.request({
      method: "GET",
      path: `${F35_API_BASE}/${runId}/stream`,
      apiKey: h.keyA,
    });
    expect(sse.res.statusCode).toBe(200);
    expect(sse.res.headers["content-type"]).toContain("text/event-stream");
    expect(sse.res.bodyText).toContain("event: run.started");
    expect(sse.res.bodyText).toContain("event: step.executed");
    expect(sse.res.bodyText).toContain("event: run.completed");
  });

  it("supports the /api/v2/r15-f35 alias route", async () => {
    const h = createHarness();
    const createRes = await h.request({
      method: "POST",
      path: F35_ALIAS_BASE,
      apiKey: h.keyA,
      body: validPlanPayload("idem-alias-1"),
    });
    expect(createRes.res.statusCode).toBe(201);
    const runId = String((createRes.res.json().run as Record<string, unknown>).id);

    const getRes = await h.request({
      method: "GET",
      path: `${F35_ALIAS_BASE}/${runId}`,
      apiKey: h.keyA,
    });
    expect(getRes.res.statusCode).toBe(200);
    expect((getRes.res.json().run as Record<string, unknown>).id).toBe(runId);
  });
});
