import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  F64_ALIAS_BASE,
  F64_API_BASE,
} from "./autonomous_wcag_2_2_keyboard_flow_auditor_schema.ts";
import { createWcagKeyboardAuditorRoute } from "../../server/routes/autonomous-wcag-2-2-keyboard-flow-auditor.ts";
import { openBatch13Db } from "../../server/prod/batch13-runtime.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import type { RouteContext } from "../../server/routes/pass.ts";

const ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-batch13-f64-hmac-signing-key-7p4w",
};

async function invoke(
  handler: ReturnType<typeof createWcagKeyboardAuditorRoute>,
  input: {
    method: string;
    url: string;
    apiKey?: string;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  },
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = input.method;
  req.url = input.url;
  req.headers = {
    ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
    ...input.extraHeaders,
  };
  const res = new ServerResponse(req);
  let status = 200;
  let text = "";
  let jsonBody: Record<string, unknown> = {};
  res.writeHead = ((code: number) => {
    status = code;
    res.statusCode = code;
    return res;
  }) as typeof res.writeHead;
  res.write = ((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof res.write;
  res.end = ((chunk?: unknown) => {
    if (chunk !== undefined) text += String(chunk);
    return res;
  }) as typeof res.end;

  const parsedUrl = new URL(`http://127.0.0.1${input.url}`);
  const ctx: RouteContext = {
    req,
    res,
    url: parsedUrl,
    method: input.method,
    path: parsedUrl.pathname,
    auth: null as unknown as RouteContext["auth"],
    json: (_r: ServerResponse, code: number, payload: unknown) => {
      status = code;
      jsonBody = payload as Record<string, unknown>;
      text = JSON.stringify(payload);
    },
    readBody: async () => (input.body !== undefined ? JSON.stringify(input.body) : ""),
  } as unknown as RouteContext;

  await handler(ctx);
  if (!Object.keys(jsonBody).length && text.startsWith("{")) {
    jsonBody = JSON.parse(text) as Record<string, unknown>;
  }
  return { status, json: jsonBody, text };
}

const CLEAN_NODES = [
  { id: "nav-home", tag: "a", ariaLabel: "Home", tabIndex: 0, trapsFocus: false, focusVisible: true },
  { id: "btn-submit", tag: "button", ariaLabel: "Submit form", tabIndex: 0, trapsFocus: false, focusVisible: true },
  { id: "custom-toggle", tag: "div", role: "switch", ariaLabel: "Dark mode", tabIndex: 0, trapsFocus: false, focusVisible: true },
];

describe("R15-F64 Autonomous WCAG 2.2 Keyboard-Flow Auditor", () => {
  it("passes a clean WCAG 2.2 AA audit and verifies Tab/Shift+Tab/Enter/Escape traversal", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-clean-001",
        targetUrl: "https://staging.acme.test/checkout",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    expect(data.status).toBe("passed");
    expect(data.keyboardTrapsFound).toBe(0);
    expect(data.ariaViolationsFound).toBe(0);
    const result = data.result as Record<string, unknown>;
    expect(result.readOnlyEnforced).toBe(true);
    expect(result.nodesAudited).toBe(3);
    expect(result.supportedKeys).toEqual(["Tab", "Shift+Tab", "Enter", "Escape"]);
  });

  it("detects 100% of keyboard focus traps (WCAG 2.1.2)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-traps-001",
        targetUrl: "https://production.acme.test/modal",
        environment: "production",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: [
          { id: "modal-input", tag: "input", ariaLabel: "Email", trapsFocus: true, focusVisible: true },
          { id: "modal-close", tag: "button", ariaLabel: "Close", trapsFocus: true, focusVisible: true },
          { id: "footer-link", tag: "a", ariaLabel: "Privacy", trapsFocus: false, focusVisible: true },
        ],
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    expect(data.status).toBe("traps_detected");
    expect(data.keyboardTrapsFound).toBe(2);
    const findings = (data.result as Record<string, unknown>).uxCritiqueFindings as Array<Record<string, unknown>>;
    expect(findings.filter((f) => f.wcagCriterion === "2.1.2").length).toBe(2);
  });

  it("detects custom widget ARIA role and accessible name violations (WCAG 4.1.2)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-aria-001",
        targetUrl: "https://staging.acme.test/widgets",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: [
          { id: "bad-div", tag: "div", tabIndex: 0, focusVisible: true },
          { id: "bad-span", tag: "span", role: "button", tabIndex: 0, focusVisible: true },
        ],
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    expect(data.status).toBe("violations_found");
    // bad-div misses role + ariaLabel (2); bad-span misses ariaLabel (1) => 3 violations
    expect(data.ariaViolationsFound).toBe(3);
  });

  it("generates R38 screen-reader UX critique for missing focus visibility (WCAG 2.4.11/2.4.7)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-focus-001",
        targetUrl: "https://staging.acme.test/focus",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: [
          { id: "hidden-outline", tag: "button", ariaLabel: "Save", focusVisible: false },
        ],
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    expect(data.status).toBe("violations_found");
    const result = data.result as Record<string, unknown>;
    expect(result.focusVisibilityViolations).toBe(1);
    const findings = result.uxCritiqueFindings as Array<Record<string, unknown>>;
    expect(findings.some((f) => f.source === "R38" && f.category === "focus_visible")).toBe(true);
  });

  it("supports alias route /api/v2/r15-f64 identically to primary base", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });

    const health = await invoke(handler, {
      method: "GET",
      url: `${F64_ALIAS_BASE}/health`,
      apiKey: tenantA.rawKey,
    });
    expect(health.status).toBe(200);
    expect((health.json.data as Record<string, unknown>).featureId).toBe("R15-F64");

    const created = await invoke(handler, {
      method: "POST",
      url: F64_ALIAS_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-alias-001",
        targetUrl: "https://staging.acme.test/alias",
        environment: "staging",
        wcagLevel: "AAA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    expect(created.status).toBe(201);
    expect((created.json.data as Record<string, unknown>).wcagLevel).toBe("AAA");
  });

  it("verifies HMAC-SHA256 audit receipts (valid 200 and tampered 401)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-hmac-001",
        targetUrl: "https://staging.acme.test/receipt",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    const data = created.json.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      url: `${F64_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        targetUrl: "https://staging.acme.test/receipt",
        wcagLevel: "AA",
        auditReceiptHmac: data.auditReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F64_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        targetUrl: "https://staging.acme.test/receipt",
        wcagLevel: "AA",
        auditReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
    expect(bad.json.valid).toBe(false);
  });

  it("supports idempotency replay (200) and conflict (409)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });
    const body = {
      idempotencyKey: "f64-idem-001",
      targetUrl: "https://staging.acme.test/home",
      environment: "staging",
      wcagLevel: "AA",
      readOnlyConfirmed: true,
      focusableNodes: CLEAN_NODES,
    };

    const first = await invoke(handler, { method: "POST", url: F64_API_BASE, apiKey: tenantA.rawKey, body });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, { method: "POST", url: F64_API_BASE, apiKey: tenantA.rawKey, body });
    expect(replay.status).toBe(200);
    expect(replay.json.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...body, targetUrl: "https://staging.acme.test/changed" },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces optimistic locking (409) on PATCH", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-lock-001",
        targetUrl: "https://staging.acme.test/lock",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;

    const patchOk = await invoke(handler, {
      method: "PATCH",
      url: `${F64_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "remediated", remediationNotes: "Added aria-labels" },
    });
    expect(patchOk.status).toBe(200);
    expect((patchOk.json.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F64_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stale.status).toBe(409);
  });

  it("isolates tenants (404) and enforces RBAC (401/403) and rejects spoofable headers", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "a11y-2",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const readerOnly = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "reader-1",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });

    const unauth = await invoke(handler, { method: "GET", url: F64_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: readerOnly.rawKey,
      body: {
        idempotencyKey: "f64-rbac-001",
        targetUrl: "https://staging.acme.test/rbac",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    expect(forbidden.status).toBe(403);

    const spoof = await invoke(handler, {
      method: "GET",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(spoof.status).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-iso-001",
        targetUrl: "https://staging.acme.test/iso",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;

    const crossGet = await invoke(handler, {
      method: "GET",
      url: `${F64_API_BASE}/${id}`,
      apiKey: tenantB.rawKey,
    });
    expect(crossGet.status).toBe(404);
  });

  it("enforces rate limiting (429) and circuit breaker (503)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const limited = createWcagKeyboardAuditorRoute({ db, env: ENV, rateLimitCapacity: 1 });

    const first = await invoke(limited, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-rl-1",
        targetUrl: "https://staging.acme.test/a",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    expect(first.status).toBe(201);

    const second = await invoke(limited, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-rl-2",
        targetUrl: "https://staging.acme.test/b",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    expect(second.status).toBe(429);

    const cb = createWcagKeyboardAuditorRoute({ db, env: ENV, rateLimitCapacity: 20 });
    for (let i = 0; i < 5; i += 1) {
      const fail = await invoke(cb, {
        method: "POST",
        url: F64_API_BASE,
        apiKey: tenantA.rawKey,
        body: {
          idempotencyKey: `f64-cb-${i}`,
          targetUrl: "https://staging.acme.test/fail",
          environment: "staging",
          wcagLevel: "AA",
          readOnlyConfirmed: true,
          focusableNodes: CLEAN_NODES,
          simulateFailure: true,
        },
      });
      expect(fail.status).toBe(503);
    }
    const open = await invoke(cb, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-cb-open",
        targetUrl: "https://staging.acme.test/ok",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    expect(open.status).toBe(503);
    expect(open.json.error).toBe("WCAG_AUDITOR_CIRCUIT_OPEN");
  });

  it("streams SSE events, verifies/detects tampered audit chain, and cascades delete", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "a11y-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createWcagKeyboardAuditorRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      url: F64_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f64-sse-001",
        targetUrl: "https://staging.acme.test/stream",
        environment: "staging",
        wcagLevel: "AA",
        readOnlyConfirmed: true,
        focusableNodes: CLEAN_NODES,
      },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;

    const stream = await invoke(handler, {
      method: "GET",
      url: `${F64_API_BASE}/${id}/stream`,
      apiKey: tenantA.rawKey,
    });
    expect(stream.status).toBe(200);
    expect(stream.text).toContain("wcag_audit.completed");

    const auditOk = await invoke(handler, {
      method: "GET",
      url: `${F64_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditOk.json.data as Record<string, unknown>).valid).toBe(true);

    db.prepare(`UPDATE advance_grok_wcag_keyboard_auditor_f64 SET payload_hash = 'tampered' WHERE id = ?`).run(id);
    const auditBad = await invoke(handler, {
      method: "GET",
      url: `${F64_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditBad.json.data as Record<string, unknown>).valid).toBe(false);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F64_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
    });
    expect(del.status).toBe(200);

    const afterDel = await invoke(handler, {
      method: "GET",
      url: `${F64_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
    });
    expect(afterDel.status).toBe(404);
  });
});
