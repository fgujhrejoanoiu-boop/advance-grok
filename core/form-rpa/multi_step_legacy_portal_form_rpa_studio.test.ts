import { createDecipheriv, createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch14Db } from "../../server/prod/batch14-runtime.ts";
import { createLegacyFormRpaRoute } from "../../server/routes/multi-step-legacy-portal-form-rpa-studio.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F68_ALIAS_BASE, F68_API_BASE } from "./multi_step_legacy_portal_form_rpa_studio_schema.ts";

const TEST_SIGNING_SECRET = "kestrel-f68-legacy-form-rpa-signing-key-0123456789abcdef";
const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: TEST_SIGNING_SECRET,
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createLegacyFormRpaRoute>,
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
    setHeader() { return this; },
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

function sampleWorkflowPayload(idempotencyKey: string, overrides?: Record<string, unknown>) {
  return {
    idempotencyKey,
    portalName: "GovTaxLegacyPortal",
    portalUrl: "https://legacy-tax.example.gov/filing/start",
    r03TriggerTopic: "r03.tax.filing_compiled",
    steps: [
      {
        stepIndex: 0,
        pageTitle: "Applicant Identity",
        fields: [
          {
            selector: "#taxpayer_name",
            label: "Full Name",
            semanticKey: "applicant.full_name",
            value: "Ada Lovelace",
          },
          {
            selector: "#ssn_input",
            label: "SSN",
            semanticKey: "applicant.ssn",
            value: "123-45-6789",
            isPii: true,
          },
        ],
      },
      {
        stepIndex: 1,
        pageTitle: "Bank Settlement",
        fields: [
          {
            selector: "#routing_num",
            label: "Routing Number",
            semanticKey: "bank.routing",
            value: "021000021",
          },
          {
            selector: "#acct_num",
            label: "Account Number",
            semanticKey: "bank.account",
            value: "987654321012",
            isPii: true,
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe("R15-F68 Multi-Step Legacy Portal Form-RPA Studio", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch14Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f68-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f68-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f68-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createLegacyFormRpaRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { db, handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("compiles multi-page form steps into deterministic F42 DAG and R03 CloudEvent trigger", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-dag-001"),
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    const dag = result.f42Dag as Record<string, unknown>;
    const nodes = dag.nodes as Array<Record<string, unknown>>;
    const edges = dag.edges as Array<Record<string, unknown>>;
    const r03 = result.r03Trigger as Record<string, unknown>;

    expect(data.stepCount).toBe(2);
    expect(data.status).toBe("compiled");
    expect(dag.engine).toBe("F42");
    expect(nodes).toHaveLength(2);
    expect(edges).toHaveLength(1);
    expect(edges[0].from).toBe("f42-step-0");
    expect(edges[0].to).toBe("f42-step-1");
    expect(r03.engine).toBe("R03");
    expect(r03.topic).toBe("r03.tax.filing_compiled");
    expect(String(data.dagSha256)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("seals isPii fields with real AES-256-GCM and never stores plaintext PII in payload_json", async () => {
    const { db, handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-pii-001"),
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const id = String(data.id);

    const storedRow = db
      .prepare("SELECT payload_json, pii_ciphertext_b64 FROM advance_grok_legacy_form_rpa_f68 WHERE id = ?")
      .get(id) as unknown as { payload_json: string; pii_ciphertext_b64: string };

    expect(storedRow.payload_json).not.toContain("123-45-6789");
    expect(storedRow.payload_json).not.toContain("987654321012");
    expect(storedRow.payload_json).toContain("[R08_VAULT_SEALED]");

    // Verify AES-256-GCM envelope decrypts cleanly with SHA-256 derived secret
    const envelope = JSON.parse(
      Buffer.from(storedRow.pii_ciphertext_b64, "base64").toString("utf8"),
    ) as { alg: string; vault: string; iv: string; tag: string; ct: string };
    expect(envelope.alg).toBe("aes-256-gcm");
    expect(envelope.vault).toBe("R08");

    const key = createHash("sha256").update(TEST_SIGNING_SECRET).digest();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.ct, "base64")),
      decipher.final(),
    ]).toString("utf8");
    const parsedEntries = JSON.parse(decrypted) as Array<{ semanticKey: string; value: string }>;
    expect(parsedEntries).toHaveLength(2);
    expect(parsedEntries[0].value).toBe("123-45-6789");
    expect(parsedEntries[1].value).toBe("987654321012");
  });

  it("parses inline validation errors into structured remediation hints and sets paused_validation", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-err-001", {
        steps: [
          {
            stepIndex: 0,
            pageTitle: "Filing Details",
            fields: [
              { selector: "#ein", label: "EIN", semanticKey: "entity.ein", value: "" },
            ],
            inlineValidationErrors: [
              "Field EIN is required and cannot be blank",
              "Invalid date format expected YYYY-MM-DD",
              "CSRF session expired please log in again",
            ],
          },
        ],
      }),
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    const hints = result.remediationHints as Array<{ category: string; remediationHint: string }>;
    expect(data.status).toBe("paused_validation");
    expect(data.inlineErrorsParsed).toBe(3);
    expect(hints.map((h) => h.category)).toEqual(["required", "format", "auth_or_expired"]);
  });

  it("serves identical CRUD operations on alias route /api/v2/r15-f68", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F68_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-alias-001"),
    });
    expect(created.status).toBe(201);
    const id = String((created.body.data as Record<string, unknown>).id);

    const fetched = await invoke(handler, {
      method: "GET",
      url: `${F68_ALIAS_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(fetched.status).toBe(200);
    expect((fetched.body.data as Record<string, unknown>).id).toBe(id);
  });

  it("verifies HMAC-SHA256 receipt and rejects tampered signature with 401", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-hmac-001"),
    });
    const record = created.body.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F68_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        portalName: record.portalName,
        dagSha256: record.dagSha256,
        rpaReceiptHmac: record.rpaReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const tampered = await invoke(handler, {
      method: "POST",
      url: `${F68_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        portalName: record.portalName,
        dagSha256: record.dagSha256,
        rpaReceiptHmac: "f".repeat(64),
      },
    });
    expect(tampered.status).toBe(401);
    expect(tampered.body.valid).toBe(false);
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = sampleWorkflowPayload("f68-idem-001");

    const first = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, portalName: "DifferentPortal" },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces optimistic locking (409) on PATCH", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-optlock-001"),
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const patched = await invoke(handler, {
      method: "PATCH",
      url: `${F68_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "ready", notes: "QA verified selectors" },
    });
    expect(patched.status).toBe(200);
    expect((patched.body.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F68_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stale.status).toBe(409);
  });

  it("enforces cross-tenant isolation (404) and RBAC (401/403)", async () => {
    const { handler, tenantA, tenantAReadOnly, tenantB } = setup();
    const unauth = await invoke(handler, { method: "GET", url: F68_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: sampleWorkflowPayload("f68-ro-001"),
    });
    expect(forbidden.status).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-iso-001"),
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const crossGet = await invoke(handler, {
      method: "GET",
      url: `${F68_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(crossGet.status).toBe(404);
  });

  it("enforces per-tenant rate limiting (429)", async () => {
    const { handler, tenantA } = setup(2);
    const r1 = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-rl-1"),
    });
    const r2 = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-rl-2"),
    });
    const r3 = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-rl-3"),
    });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(429);
  });

  it("streams SSE updates via GET /:id/stream and exposes GET /health", async () => {
    const { handler, tenantA } = setup();
    const health = await invoke(handler, {
      method: "GET",
      url: `${F68_API_BASE}/health`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(health.status).toBe(200);
    expect((health.body.data as Record<string, unknown>).featureId).toBe("R15-F68");

    const created = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-sse-001"),
    });
    const id = String((created.body.data as Record<string, unknown>).id);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F68_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("legacy_form_rpa.compiled");
    expect(sse.rawText).toContain("GovTaxLegacyPortal");
  });

  it("verifies immutable audit chain across records and after PATCH, and handles cascading delete", async () => {
    const { handler, tenantA } = setup();
    const first = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-audit-001"),
    });
    const second = await invoke(handler, {
      method: "POST",
      url: F68_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: sampleWorkflowPayload("f68-audit-002"),
    });
    const firstId = String((first.body.data as Record<string, unknown>).id);
    const secondId = String((second.body.data as Record<string, unknown>).id);

    await invoke(handler, {
      method: "PATCH",
      url: `${F68_API_BASE}/${firstId}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "submitted" },
    });

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F68_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);
    expect((audit.body.data as Record<string, unknown>).checkedCount).toBe(2);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F68_API_BASE}/${secondId}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
    expect(del.body.deletedId).toBe(secondId);

    const afterDel = await invoke(handler, {
      method: "GET",
      url: `${F68_API_BASE}/${secondId}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(afterDel.status).toBe(404);
  });
});
