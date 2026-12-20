import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch16Db } from "../../server/prod/batch16-runtime.ts";
import { createNlAiExecutionRoute } from "../../server/routes/autonomous-natural-language-ai-execution.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F80_ALIAS_BASE,
  F80_API_BASE,
  F80_FEATURE_ID,
} from "./autonomous_natural_language_ai_execution_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f80-signing-key-0123456789abcdef9876543210",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createNlAiExecutionRoute>,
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

describe("R15-F80 Autonomous Natural-Language AI Execution", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch16Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f80-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f80-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f80-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createNlAiExecutionRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { db, handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("decomposes a natural language goal into deterministic DAG steps with rollback checkpoints", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-dag-001",
        naturalLanguageGoal:
          "Open billing portal then export Q4 invoices and then verify CSV row count",
        targetOrigin: "https://billing.example.com",
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    const steps = result.steps as Array<Record<string, unknown>>;
    expect(data.guardrailStatus).toBe("approved");
    expect(data.status).toBe("planned");
    expect(Number(data.plannedSteps)).toBe(3);
    expect(steps[0].stepId).toBe("step_01");
    expect(steps[0].dependsOn).toEqual([]);
    expect(steps[1].dependsOn).toEqual(["step_01"]);
    expect(steps[2].dependsOn).toEqual(["step_02"]);
    expect(String(steps[0].checkpointId)).toMatch(/^chk_[0-9a-f]{12}$/);
    expect((result.rollbackCheckpoints as string[]).length).toBe(3);
  });

  it("flags destructive verbs for HITL approval (guardrailStatus: approval_required)", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-guardrail-001",
        naturalLanguageGoal:
          "Open admin console then delete expired tenants and then terminate stale workers",
        targetOrigin: "https://admin.example.com",
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.guardrailStatus).toBe("approval_required");
    expect(data.status).toBe("approval_required");
    expect(result.hitlApprovalRequired).toBe(true);
    expect(result.destructiveVerbsDetected).toEqual(["delete", "terminate"]);
  });

  it("detects drop and wire transfer verbs and allows override when requireApprovalForDestructive is false", async () => {
    const { handler, tenantA } = setup();
    const flagged = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-wire-001",
        naturalLanguageGoal: "Prepare wire transfer batch then drop staging table",
        targetOrigin: "https://treasury.example.com",
      },
    });
    expect(flagged.status).toBe(201);
    const flaggedData = flagged.body.data as Record<string, unknown>;
    expect(flaggedData.guardrailStatus).toBe("approval_required");
    expect((flaggedData.result as Record<string, unknown>).destructiveVerbsDetected).toEqual([
      "wire transfer",
      "drop",
    ]);

    const overridden = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-wire-override-001",
        naturalLanguageGoal: "Prepare wire transfer batch then drop staging table",
        targetOrigin: "https://treasury.example.com",
        requireApprovalForDestructive: false,
      },
    });
    expect(overridden.status).toBe(201);
    expect((overridden.body.data as Record<string, unknown>).guardrailStatus).toBe("approved");
  });

  it("supports dryRun mode and marks steps as simulated", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-dryrun-001",
        naturalLanguageGoal: "Inspect active subscriptions then verify renewal dates",
        targetOrigin: "https://app.example.com",
        dryRun: true,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    const steps = result.steps as Array<Record<string, unknown>>;
    expect(data.status).toBe("dry_run");
    expect(result.dryRun).toBe(true);
    expect(steps.every((s) => s.dryRunSimulated === true)).toBe(true);
  });

  it("supports alias route /api/v2/r15-f80", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F80_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-alias-001",
        naturalLanguageGoal: "List open pull requests then verify CI checks",
        targetOrigin: "https://git.example.com",
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    expect(data.goalSummary).toContain("List open pull requests");
    expect(Number(data.plannedSteps)).toBeGreaterThanOrEqual(2);
  });

  it("verifies HMAC-SHA256 execution receipt (200) and rejects tampered signature (401)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-hmac-001",
        naturalLanguageGoal: "Check service dashboard then verify latency SLA",
        targetOrigin: "https://ops.example.com",
      },
    });
    const record = created.body.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F80_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        goalSummary: record.goalSummary,
        plannedSteps: record.plannedSteps,
        executionReceiptHmac: record.executionReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F80_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        goalSummary: record.goalSummary,
        plannedSteps: record.plannedSteps,
        executionReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
    expect(bad.body.valid).toBe(false);
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f80-idem-001",
      naturalLanguageGoal: "Open settings page then verify webhook URL",
      targetOrigin: "https://console.example.com",
    };

    const first = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, targetOrigin: "https://different.example.com" },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces optimistic locking on PATCH (200 -> 409)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-lock-001",
        naturalLanguageGoal: "Inspect audit log then export summary",
        targetOrigin: "https://audit.example.com",
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const updated = await invoke(handler, {
      method: "PATCH",
      url: `${F80_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "executing", notes: "Approved by operator" },
    });
    expect(updated.status).toBe(200);
    expect((updated.body.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F80_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "cancelled" },
    });
    expect(stale.status).toBe(409);
  });

  it("enforces cross-tenant isolation (404) across GET, PATCH, DELETE", async () => {
    const { handler, tenantA, tenantB } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-iso-001",
        naturalLanguageGoal: "Open private ledger then verify balance",
        targetOrigin: "https://ledger.example.com",
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const getOther = await invoke(handler, {
      method: "GET",
      url: `${F80_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(getOther.status).toBe(404);

    const patchOther = await invoke(handler, {
      method: "PATCH",
      url: `${F80_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
      body: { expectedVersion: 1, status: "cancelled" },
    });
    expect(patchOther.status).toBe(404);

    const delOther = await invoke(handler, {
      method: "DELETE",
      url: `${F80_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(delOther.status).toBe(404);
  });

  it("enforces RBAC (401 unauthenticated, 403 read-only)", async () => {
    const { handler, tenantAReadOnly } = setup();
    const unauth = await invoke(handler, { method: "GET", url: F80_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f80-ro-001",
        naturalLanguageGoal: "Read dashboard metrics",
        targetOrigin: "https://metrics.example.com",
      },
    });
    expect(forbidden.status).toBe(403);
  });

  it("streams SSE event and verifies audit chain integrity", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-sse-001",
        naturalLanguageGoal: "Navigate to analytics then export weekly KPI report",
        targetOrigin: "https://analytics.example.com",
      },
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F80_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("nl_ai_execution.planned");
    expect(sse.rawText).toContain(F80_FEATURE_ID);

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F80_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);
    expect((audit.body.data as Record<string, unknown>).checkedCount).toBe(1);
  });

  it("supports health, list, delete, and rate limit 429", async () => {
    const { handler, tenantA } = setup(2);
    const health = await invoke(handler, {
      method: "GET",
      url: `${F80_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);
    expect((health.body.data as Record<string, unknown>).featureId).toBe(F80_FEATURE_ID);

    const first = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-rl-001",
        naturalLanguageGoal: "Check first service endpoint",
        targetOrigin: "https://svc1.example.com",
      },
    });
    expect(first.status).toBe(201);
    const id = String((first.body.data as Record<string, unknown>).id);

    const list = await invoke(handler, {
      method: "GET",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(list.status).toBe(200);
    expect((list.body.data as unknown[]).length).toBe(1);

    const second = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-rl-002",
        naturalLanguageGoal: "Check second service endpoint",
        targetOrigin: "https://svc2.example.com",
      },
    });
    expect(second.status).toBe(201);

    const limited = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-rl-003",
        naturalLanguageGoal: "Check third service endpoint",
        targetOrigin: "https://svc3.example.com",
      },
    });
    expect(limited.status).toBe(429);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F80_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
    expect(del.body.deletedId).toBe(id);
  });

  it("rejects short naturalLanguageGoal with 400 validation error", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F80_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f80-bad-001",
        naturalLanguageGoal: "go",
        targetOrigin: "https://example.com",
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("VALIDATION_ERROR");
  });
});
