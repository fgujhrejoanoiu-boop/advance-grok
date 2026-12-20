import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  F56_ALIAS_BASE,
  F56_API_BASE,
} from "./cross_browser_visual_qa_matrix_schema.ts";
import { createCrossBrowserQaMatrixRoute } from "../../server/routes/cross-browser-visual-qa-matrix.ts";
import { openBatch12Db } from "../../server/prod/batch12-runtime.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import type { RouteContext } from "../../server/routes/pass.ts";

const ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-batch12-f56-hmac-signing-key-9x1c",
};

async function invoke(
  handler: ReturnType<typeof createCrossBrowserQaMatrixRoute>,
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
    path: url.pathname,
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

const THREE_ENGINES_PASS = [
  { engine: "chromium", ephemeralRunnerId: "run-cr-1", durationMs: 12_000, ssimScore: 0.99, layoutShiftCls: 0.01, fontBundleDigest: "sha256:fonts-v1" },
  { engine: "webkit", ephemeralRunnerId: "run-wk-1", durationMs: 18_500, ssimScore: 0.98, layoutShiftCls: 0.02, fontBundleDigest: "sha256:fonts-v1" },
  { engine: "firefox", ephemeralRunnerId: "run-ff-1", durationMs: 16_200, ssimScore: 0.99, layoutShiftCls: 0.01, fontBundleDigest: "sha256:fonts-v1" },
];

describe("R15-F56 Cross-Browser Visual QA Matrix", () => {
  it("runs 3-engine matrix under 45s SLA and verifies HMAC receipt", async () => {
    const db = openBatch12Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "qa-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCrossBrowserQaMatrixRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F56_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f56-pass-001",
        targetUrl: "https://staging.acme.test/checkout",
        containerImageDigest: "sha256:playwright-fonts-locked-1",
        engines: THREE_ENGINES_PASS,
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    expect(data.status).toBe("passed");
    expect(data.enginesCount).toBe(3);
    expect(data.totalDurationMs).toBe(18_500);
    expect(data.regressionsFound).toBe(0);
    expect((data.result as Record<string, unknown>).matrixSlaMet).toBe(true);

    const ok = await invoke(handler, {
      method: "POST",
      path: `${F56_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        targetUrl: "https://staging.acme.test/checkout",
        fontLockHash: data.fontLockHash,
        matrixReceiptHmac: data.matrixReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      path: `${F56_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        targetUrl: "https://staging.acme.test/checkout",
        fontLockHash: data.fontLockHash,
        matrixReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("rejects mismatched font container digests (400) and detects Safari/WebKit layout regressions", async () => {
    const db = openBatch12Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "qa-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCrossBrowserQaMatrixRoute({ db, env: ENV });

    const mismatch = await invoke(handler, {
      method: "POST",
      path: F56_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f56-font-mismatch",
        targetUrl: "https://staging.acme.test/pricing",
        containerImageDigest: "sha256:playwright-fonts-locked-1",
        engines: [
          THREE_ENGINES_PASS[0],
          { ...THREE_ENGINES_PASS[1], fontBundleDigest: "sha256:fonts-v2-drift" },
        ],
      },
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error).toBe("FONT_CONTAINER_MISMATCH");

    const reg = await invoke(handler, {
      method: "POST",
      path: F56_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f56-webkit-reg",
        targetUrl: "https://staging.acme.test/pricing",
        containerImageDigest: "sha256:playwright-fonts-locked-1",
        engines: [
          THREE_ENGINES_PASS[0],
          { ...THREE_ENGINES_PASS[1], ssimScore: 0.78, layoutShiftCls: 0.32 },
          THREE_ENGINES_PASS[2],
        ],
      },
    });
    expect(reg.status).toBe(201);
    const data = reg.json.data as Record<string, unknown>;
    expect(data.status).toBe("regression_detected");
    expect(data.regressionsFound).toBe(1);
  });

  it("supports idempotency replay (200) and conflict (409)", async () => {
    const db = openBatch12Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "qa-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCrossBrowserQaMatrixRoute({ db, env: ENV });
    const body = {
      idempotencyKey: "f56-idem-1",
      targetUrl: "https://staging.acme.test/home",
      containerImageDigest: "sha256:playwright-fonts-locked-1",
      engines: THREE_ENGINES_PASS,
    };
    const first = await invoke(handler, { method: "POST", path: F56_API_BASE, apiKey: tenantA.rawKey, body });
    expect(first.status).toBe(201);
    const replay = await invoke(handler, { method: "POST", path: F56_API_BASE, apiKey: tenantA.rawKey, body });
    expect(replay.status).toBe(200);
    expect(replay.json.replayed).toBe(true);
    const conflict = await invoke(handler, {
      method: "POST",
      path: F56_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...body, targetUrl: "https://staging.acme.test/other" },
    });
    expect(conflict.status).toBe(409);
  });

  it("rejects spoofable headers (403) and isolates tenants (404)", async () => {
    const db = openBatch12Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "qa-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "qa-2",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCrossBrowserQaMatrixRoute({ db, env: ENV });

    const spoof = await invoke(handler, {
      method: "GET",
      path: F56_API_BASE,
      apiKey: tenantA.rawKey,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(spoof.status).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      path: F56_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f56-iso-1",
        targetUrl: "https://staging.acme.test/iso",
        containerImageDigest: "sha256:playwright-fonts-locked-1",
        engines: THREE_ENGINES_PASS,
      },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;
    const cross = await invoke(handler, { method: "GET", path: `${F56_API_BASE}/${id}`, apiKey: tenantB.rawKey });
    expect(cross.status).toBe(404);
  });

  it("handles optimistic locking (409), SSE stream, audit tamper check, delete, and alias route", async () => {
    const db = openBatch12Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "qa-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createCrossBrowserQaMatrixRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F56_ALIAS_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f56-alias-1",
        targetUrl: "https://staging.acme.test/alias",
        containerImageDigest: "sha256:playwright-fonts-locked-1",
        engines: THREE_ENGINES_PASS,
      },
    });
    expect(created.status).toBe(201);
    const id = (created.json.data as Record<string, unknown>).id as string;

    const patchOk = await invoke(handler, {
      method: "PATCH",
      path: `${F56_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "triaged", triageNotes: "Verified clean" },
    });
    expect(patchOk.status).toBe(200);
    expect((patchOk.json.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      path: `${F56_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stale.status).toBe(409);

    const stream = await invoke(handler, {
      method: "GET",
      path: `${F56_API_BASE}/${id}/stream`,
      apiKey: tenantA.rawKey,
    });
    expect(stream.status).toBe(200);
    expect(stream.text).toContain("qa_matrix.completed");

    const auditOk = await invoke(handler, {
      method: "GET",
      path: `${F56_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditOk.json.data as Record<string, unknown>).valid).toBe(true);

    db.prepare(`UPDATE advance_grok_cross_browser_qa_matrix_f56 SET payload_hash = 'tampered' WHERE id = ?`).run(id);
    const auditBad = await invoke(handler, {
      method: "GET",
      path: `${F56_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditBad.json.data as Record<string, unknown>).valid).toBe(false);

    const del = await invoke(handler, {
      method: "DELETE",
      path: `${F56_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
    });
    expect(del.status).toBe(200);
  });

  it("enforces rate limiting (429) and circuit breaker (503)", async () => {
    const db = openBatch12Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "qa-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const limited = createCrossBrowserQaMatrixRoute({ db, env: ENV, rateLimitCapacity: 1 });
    const first = await invoke(limited, {
      method: "POST",
      path: F56_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f56-rl-1",
        targetUrl: "https://staging.acme.test/a",
        containerImageDigest: "sha256:playwright-fonts-locked-1",
        engines: THREE_ENGINES_PASS,
      },
    });
    expect(first.status).toBe(201);
    const second = await invoke(limited, {
      method: "POST",
      path: F56_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f56-rl-2",
        targetUrl: "https://staging.acme.test/b",
        containerImageDigest: "sha256:playwright-fonts-locked-1",
        engines: THREE_ENGINES_PASS,
      },
    });
    expect(second.status).toBe(429);

    const cb = createCrossBrowserQaMatrixRoute({ db, env: ENV, rateLimitCapacity: 20 });
    for (let i = 0; i < 5; i++) {
      const f = await invoke(cb, {
        method: "POST",
        path: F56_API_BASE,
        apiKey: tenantA.rawKey,
        body: {
          idempotencyKey: `f56-cb-${i}`,
          targetUrl: "https://staging.acme.test/fail",
          containerImageDigest: "sha256:playwright-fonts-locked-1",
          engines: THREE_ENGINES_PASS,
          simulateFailure: true,
        },
      });
      expect(f.status).toBe(503);
    }
    const open = await invoke(cb, {
      method: "POST",
      path: F56_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f56-cb-open",
        targetUrl: "https://staging.acme.test/ok",
        containerImageDigest: "sha256:playwright-fonts-locked-1",
        engines: THREE_ENGINES_PASS,
      },
    });
    expect(open.status).toBe(503);
    expect(open.json.error).toBe("QA_MATRIX_CIRCUIT_OPEN");
  });
});
