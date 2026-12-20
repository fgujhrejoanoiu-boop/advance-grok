import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  F65_ALIAS_BASE,
  F65_API_BASE,
} from "./nl_to_playwright_ci_test_gen_flake_healer_schema.ts";
import { createNlPlaywrightCiGenRoute } from "../../server/routes/nl-to-playwright-ci-test-gen-flake-healer.ts";
import { openBatch13Db } from "../../server/prod/batch13-runtime.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import type { RouteContext } from "../../server/routes/pass.ts";

const ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-batch13-f65-hmac-signing-key-7p4m",
};

async function invoke(
  handler: ReturnType<typeof createNlPlaywrightCiGenRoute>,
  opts: {
    method: string;
    path: string;
    apiKey?: string;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  },
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  req.method = opts.method;
  req.url = opts.path;
  req.headers = {
    ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
    ...opts.extraHeaders,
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

  const url = new URL(`http://127.0.0.1${opts.path}`);
  const ctx: RouteContext = {
    req,
    res,
    url,
    method: opts.method,
    auth: null as unknown as RouteContext["auth"],
    json: (_r: ServerResponse, code: number, payload: unknown) => {
      status = code;
      jsonBody = payload as Record<string, unknown>;
      text = JSON.stringify(payload);
    },
    readBody: async () => (opts.body !== undefined ? JSON.stringify(opts.body) : ""),
  } as unknown as RouteContext;

  await handler(ctx);
  if (!Object.keys(jsonBody).length && text.startsWith("{")) {
    jsonBody = JSON.parse(text) as Record<string, unknown>;
  }
  return { status, json: jsonBody, text };
}

describe("R15-F65 NL-to-Playwright CI Test Gen & Flake Healer", () => {
  it("synthesizes deterministic Playwright TypeScript spec from NL prompt and preview URL", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createNlPlaywrightCiGenRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-gen-001",
        repoSlug: "acme/web-app",
        prNumber: 142,
        previewUrl: "https://pr-142.preview.acme.test/checkout",
        nlPrompt: "Sign in and verify checkout order summary heading is visible",
        ciTokenScope: "repo:acme/web-app",
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("generated");
    expect(data.strictDiffEnforced).toBe(true);
    expect(Number(data.flakeReductionPct)).toBeGreaterThanOrEqual(75);
    expect(String(result.generatedSpec)).toContain(`import { test, expect } from "@playwright/test"`);
    expect(String(result.generatedSpec)).toContain("https://pr-142.preview.acme.test/checkout");
    expect(String(result.generatedSpec)).toContain("getByRole");
  });

  it("heals flaky waitForTimeout and nth-child patterns and achieves >= 75% flake reduction", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createNlPlaywrightCiGenRoute({ db, env: ENV });

    const flakySpec = [
      `import { test, expect } from "@playwright/test";`,
      `test("flaky checkout", async ({ page }) => {`,
      `  await page.goto("https://pr-200.preview.acme.test");`,
      `  await page.waitForTimeout(3000);`,
      `  await page.locator("div.card:nth-child(2)").click();`,
      `  await expect(page.getByRole("main")).toBeVisible();`,
      `});`,
    ].join("\n");

    const created = await invoke(handler, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-heal-001",
        repoSlug: "acme/web-app",
        prNumber: 200,
        previewUrl: "https://pr-200.preview.acme.test",
        nlPrompt: "Heal flaky checkout test selectors and sleeps",
        ciTokenScope: "ci:pr:200",
        existingFlakySpec: flakySpec,
        baselineFlakeRatePct: 48,
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("healed");
    expect(Number(data.flakeReductionPct)).toBeGreaterThanOrEqual(75);
    expect(String(result.generatedSpec)).not.toContain("waitForTimeout");
    expect(String(result.generatedSpec)).not.toContain(":nth-child(");
    expect(result.patternsHealed).toContain("waitForTimeout");
    expect(result.patternsHealed).toContain("nth-child");
  });

  it("enforces strict diff mode by flagging and tightening over-broad assertions", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createNlPlaywrightCiGenRoute({ db, env: ENV });

    const broadSpec = [
      `import { test, expect } from "@playwright/test";`,
      `test("broad assertion", async ({ page }) => {`,
      `  await page.goto("https://pr-201.preview.acme.test");`,
      `  expect(page.getByRole("button")).toBeTruthy();`,
      `});`,
    ].join("\n");

    const created = await invoke(handler, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-strict-001",
        repoSlug: "acme/web-app",
        prNumber: 201,
        previewUrl: "https://pr-201.preview.acme.test",
        nlPrompt: "Verify button visibility with strict assertions",
        ciTokenScope: "repo:acme/web-app",
        existingFlakySpec: broadSpec,
        strictDiffMode: true,
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(data.status).toBe("strict_diff_flagged");
    expect(data.strictDiffEnforced).toBe(true);
    expect((result.flaggedAssertions as string[]).length).toBeGreaterThan(0);
    expect(String(result.generatedSpec)).not.toContain("toBeTruthy()");
    expect(String(result.generatedSpec)).toContain("toBeVisible()");
  });

  it("rejects mismatched repo-scoped CI token scope with 403", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createNlPlaywrightCiGenRoute({ db, env: ENV });

    const denied = await invoke(handler, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-scope-deny",
        repoSlug: "acme/web-app",
        prNumber: 300,
        previewUrl: "https://pr-300.preview.acme.test",
        nlPrompt: "Run smoke test",
        ciTokenScope: "repo:other/unauthorized",
      },
    });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toBe("CI_TOKEN_SCOPE_MISMATCH");
  });

  it("verifies HMAC CI receipt (200 valid, 401 tampered)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createNlPlaywrightCiGenRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-hmac-001",
        repoSlug: "acme/web-app",
        prNumber: 155,
        previewUrl: "https://pr-155.preview.acme.test",
        nlPrompt: "Verify search returns results",
        ciTokenScope: "repo:acme/web-app",
      },
    });
    const data = created.json.data as Record<string, unknown>;

    const ok = await invoke(handler, {
      method: "POST",
      path: `${F65_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        repoSlug: data.repoSlug,
        specSha256: data.specSha256,
        ciReceiptHmac: data.ciReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      path: `${F65_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        repoSlug: data.repoSlug,
        specSha256: data.specSha256,
        ciReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("supports idempotency replay (200) and conflict (409)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createNlPlaywrightCiGenRoute({ db, env: ENV });
    const body = {
      idempotencyKey: "f65-idem-001",
      repoSlug: "acme/web-app",
      prNumber: 180,
      previewUrl: "https://pr-180.preview.acme.test",
      nlPrompt: "Verify form submit succeeds",
      ciTokenScope: "repo:acme/web-app",
    };

    const first = await invoke(handler, { method: "POST", path: F65_API_BASE, apiKey: tenantA.rawKey, body });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, { method: "POST", path: F65_API_BASE, apiKey: tenantA.rawKey, body });
    expect(replay.status).toBe(200);
    expect(replay.json.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...body, nlPrompt: "Different prompt payload" },
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces RBAC (401 unauthenticated, 403 missing write scope) and rejects spoofable headers", async () => {
    const db = openBatch13Db(":memory:");
    const readOnly = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "reader-1",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const handler = createNlPlaywrightCiGenRoute({ db, env: ENV });

    const unauth = await invoke(handler, { method: "GET", path: `${F65_API_BASE}/health` });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: readOnly.rawKey,
      body: {
        idempotencyKey: "f65-rbac-deny",
        repoSlug: "acme/web-app",
        prNumber: 11,
        previewUrl: "https://pr-11.preview.acme.test",
        nlPrompt: "Attempt write with read-only key",
        ciTokenScope: "repo:acme/web-app",
      },
    });
    expect(forbidden.status).toBe(403);

    const spoof = await invoke(handler, {
      method: "GET",
      path: F65_API_BASE,
      apiKey: readOnly.rawKey,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(spoof.status).toBe(403);
  });

  it("isolates records across tenants (404 on cross-tenant GET)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "ci-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createNlPlaywrightCiGenRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-iso-001",
        repoSlug: "acme/private",
        prNumber: 77,
        previewUrl: "https://pr-77.preview.acme.test",
        nlPrompt: "Verify dashboard loads",
        ciTokenScope: "repo:acme/private",
      },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;

    const cross = await invoke(handler, {
      method: "GET",
      path: `${F65_API_BASE}/${id}`,
      apiKey: tenantB.rawKey,
    });
    expect(cross.status).toBe(404);
  });

  it("handles alias route /api/v2/r15-f65, optimistic locking (409), SSE stream, audit verification, and delete", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createNlPlaywrightCiGenRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F65_ALIAS_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-alias-001",
        repoSlug: "acme/web-app",
        prNumber: 55,
        previewUrl: "https://pr-55.preview.acme.test",
        nlPrompt: "Verify navigation bar links",
        ciTokenScope: "repo:acme/web-app",
      },
    });
    expect(created.status).toBe(201);
    const id = (created.json.data as Record<string, unknown>).id as string;

    const patchOk = await invoke(handler, {
      method: "PATCH",
      path: `${F65_ALIAS_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "approved", reviewNotes: "CI green" },
    });
    expect(patchOk.status).toBe(200);
    expect((patchOk.json.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      path: `${F65_ALIAS_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stale.status).toBe(409);

    const stream = await invoke(handler, {
      method: "GET",
      path: `${F65_API_BASE}/${id}/stream`,
      apiKey: tenantA.rawKey,
    });
    expect(stream.status).toBe(200);
    expect(stream.text).toContain("nl_playwright.completed");

    const auditOk = await invoke(handler, {
      method: "GET",
      path: `${F65_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditOk.json.data as Record<string, unknown>).valid).toBe(true);

    db.prepare(`UPDATE advance_grok_nl_playwright_ci_gen_f65 SET payload_hash = 'tampered' WHERE id = ?`).run(id);
    const auditBad = await invoke(handler, {
      method: "GET",
      path: `${F65_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditBad.json.data as Record<string, unknown>).valid).toBe(false);

    const del = await invoke(handler, {
      method: "DELETE",
      path: `${F65_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
    });
    expect(del.status).toBe(200);

    const afterDel = await invoke(handler, {
      method: "GET",
      path: `${F65_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
    });
    expect(afterDel.status).toBe(404);
  });

  it("enforces per-tenant rate limiting (429) and circuit breaker (503)", async () => {
    const db = openBatch13Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "ci-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const limited = createNlPlaywrightCiGenRoute({ db, env: ENV, rateLimitCapacity: 1 });
    const first = await invoke(limited, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-rl-1",
        repoSlug: "acme/web-app",
        prNumber: 1,
        previewUrl: "https://pr-1.preview.acme.test",
        nlPrompt: "First run",
        ciTokenScope: "repo:acme/web-app",
      },
    });
    expect(first.status).toBe(201);

    const second = await invoke(limited, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-rl-2",
        repoSlug: "acme/web-app",
        prNumber: 2,
        previewUrl: "https://pr-2.preview.acme.test",
        nlPrompt: "Second run blocked by limiter",
        ciTokenScope: "repo:acme/web-app",
      },
    });
    expect(second.status).toBe(429);

    const cb = createNlPlaywrightCiGenRoute({ db, env: ENV, rateLimitCapacity: 20 });
    for (let i = 0; i < 5; i++) {
      const failed = await invoke(cb, {
        method: "POST",
        path: F65_API_BASE,
        apiKey: tenantA.rawKey,
        body: {
          idempotencyKey: `f65-cb-${i}`,
          repoSlug: "acme/web-app",
          prNumber: 10 + i,
          previewUrl: "https://pr-cb.preview.acme.test",
          nlPrompt: "Simulated failure",
          ciTokenScope: "repo:acme/web-app",
          simulateFailure: true,
        },
      });
      expect(failed.status).toBe(503);
    }

    const open = await invoke(cb, {
      method: "POST",
      path: F65_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f65-cb-open",
        repoSlug: "acme/web-app",
        prNumber: 99,
        previewUrl: "https://pr-99.preview.acme.test",
        nlPrompt: "Blocked while circuit is open",
        ciTokenScope: "repo:acme/web-app",
      },
    });
    expect(open.status).toBe(503);
    expect(open.json.error).toBe("NL_PLAYWRIGHT_CIRCUIT_OPEN");
  });
});
