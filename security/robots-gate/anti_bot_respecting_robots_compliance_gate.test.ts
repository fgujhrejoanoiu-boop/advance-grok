import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  F51_ALIAS_BASE,
  F51_API_BASE,
} from "./anti_bot_respecting_robots_compliance_gate_schema.ts";
import { createRobotsComplianceGateRoute } from "../../server/routes/anti-bot-respecting-robots-compliance-gate.ts";
import { openBatch11Db } from "../../server/prod/batch11-runtime.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import type { RouteContext } from "../../server/routes/pass.ts";

const ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-batch11-f51-hmac-signing-key-4k8n",
};

async function invoke(
  handler: ReturnType<typeof createRobotsComplianceGateRoute>,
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

describe("R15-F51 Anti-Bot-Respecting & Robots Compliance Gate", () => {
  it("allows authorized domain respecting robots.txt & crawl-delay, and verifies HMAC receipt", async () => {
    const db = openBatch11Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "bot-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createRobotsComplianceGateRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F51_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f51-allow-001",
        targetDomain: "portal.acme.test",
        targetPath: "/catalog/items",
        authorizedDomains: ["portal.acme.test"],
        robotsTxt: "User-agent: *\nDisallow: /admin\nCrawl-delay: 2\n",
        requestedRps: 5,
        tosAutomatedAccessAllowed: true,
      },
    });
    expect(created.status).toBe(201);
    const data = created.json.data as Record<string, unknown>;
    expect(data.allowed).toBe(true);
    expect(data.status).toBe("allowed");
    expect(data.enforcedRps).toBe(0.5);

    const ok = await invoke(handler, {
      method: "POST",
      path: `${F51_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        targetDomain: "portal.acme.test",
        targetPath: "/catalog/items",
        allowed: true,
        gateReceiptHmac: data.gateReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.json.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      path: `${F51_API_BASE}/receipt/verify`,
      apiKey: tenantA.rawKey,
      body: {
        targetDomain: "portal.acme.test",
        targetPath: "/catalog/items",
        allowed: true,
        gateReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("blocks unauthorized domains and robots.txt disallowed paths with human-auth flow", async () => {
    const db = openBatch11Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "bot-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createRobotsComplianceGateRoute({ db, env: ENV });

    const unauthDomain = await invoke(handler, {
      method: "POST",
      path: F51_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f51-unauth-domain",
        targetDomain: "rogue.external.test",
        targetPath: "/public",
        authorizedDomains: ["portal.acme.test"],
        robotsTxt: "",
      },
    });
    expect(unauthDomain.status).toBe(201);
    const d1 = unauthDomain.json.data as Record<string, unknown>;
    expect(d1.allowed).toBe(false);
    expect(d1.status).toBe("blocked_unauthorized_domain");
    expect(d1.humanAuthRequired).toBe(true);

    const disallowed = await invoke(handler, {
      method: "POST",
      path: F51_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f51-robots-deny",
        targetDomain: "portal.acme.test",
        targetPath: "/admin/billing",
        authorizedDomains: ["portal.acme.test"],
        robotsTxt: "User-agent: *\nDisallow: /admin\n",
      },
    });
    expect(disallowed.status).toBe(201);
    const d2 = disallowed.json.data as Record<string, unknown>;
    expect(d2.allowed).toBe(false);
    expect(d2.status).toBe("blocked_robots");
    expect(d2.humanAuthRequired).toBe(true);
  });

  it("supports idempotency replay (200) and conflict (409)", async () => {
    const db = openBatch11Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "bot-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createRobotsComplianceGateRoute({ db, env: ENV });
    const body = {
      idempotencyKey: "f51-idem-1",
      targetDomain: "portal.acme.test",
      targetPath: "/docs",
      authorizedDomains: ["portal.acme.test"],
    };
    const first = await invoke(handler, { method: "POST", path: F51_API_BASE, apiKey: tenantA.rawKey, body });
    expect(first.status).toBe(201);
    const replay = await invoke(handler, { method: "POST", path: F51_API_BASE, apiKey: tenantA.rawKey, body });
    expect(replay.status).toBe(200);
    expect(replay.json.replayed).toBe(true);
    const conflict = await invoke(handler, {
      method: "POST",
      path: F51_API_BASE,
      apiKey: tenantA.rawKey,
      body: { ...body, targetPath: "/other" },
    });
    expect(conflict.status).toBe(409);
  });

  it("rejects spoofable headers (403) and isolates tenants (404)", async () => {
    const db = openBatch11Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "bot-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "bot-2",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createRobotsComplianceGateRoute({ db, env: ENV });

    const spoof = await invoke(handler, {
      method: "GET",
      path: F51_API_BASE,
      apiKey: tenantA.rawKey,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(spoof.status).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      path: F51_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f51-iso-1",
        targetDomain: "portal.acme.test",
        targetPath: "/docs",
        authorizedDomains: ["portal.acme.test"],
      },
    });
    const id = (created.json.data as Record<string, unknown>).id as string;
    const cross = await invoke(handler, { method: "GET", path: `${F51_API_BASE}/${id}`, apiKey: tenantB.rawKey });
    expect(cross.status).toBe(404);
  });

  it("handles optimistic locking (409), SSE stream, audit tamper check, delete, and alias route", async () => {
    const db = openBatch11Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "bot-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createRobotsComplianceGateRoute({ db, env: ENV });

    const created = await invoke(handler, {
      method: "POST",
      path: F51_ALIAS_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f51-alias-1",
        targetDomain: "portal.acme.test",
        targetPath: "/reports",
        authorizedDomains: ["portal.acme.test"],
      },
    });
    expect(created.status).toBe(201);
    const id = (created.json.data as Record<string, unknown>).id as string;

    const patchOk = await invoke(handler, {
      method: "PATCH",
      path: `${F51_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "override_approved", complianceNotes: "Legal signed off" },
    });
    expect(patchOk.status).toBe(200);
    expect((patchOk.json.data as Record<string, unknown>).version).toBe(2);

    const stale = await invoke(handler, {
      method: "PATCH",
      path: `${F51_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "blocked_robots" },
    });
    expect(stale.status).toBe(409);

    const stream = await invoke(handler, {
      method: "GET",
      path: `${F51_API_BASE}/${id}/stream`,
      apiKey: tenantA.rawKey,
    });
    expect(stream.status).toBe(200);
    expect(stream.text).toContain("robots_gate.evaluated");

    const auditOk = await invoke(handler, {
      method: "GET",
      path: `${F51_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditOk.json.data as Record<string, unknown>).valid).toBe(true);

    db.prepare(`UPDATE advance_grok_robots_compliance_gates_f51 SET payload_hash = 'tampered' WHERE id = ?`).run(id);
    const auditBad = await invoke(handler, {
      method: "GET",
      path: `${F51_API_BASE}/audit/verify`,
      apiKey: tenantA.rawKey,
    });
    expect((auditBad.json.data as Record<string, unknown>).valid).toBe(false);

    const del = await invoke(handler, {
      method: "DELETE",
      path: `${F51_API_BASE}/${id}`,
      apiKey: tenantA.rawKey,
    });
    expect(del.status).toBe(200);
  });

  it("enforces rate limiting (429) and circuit breaker (503)", async () => {
    const db = openBatch11Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "bot-1",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const limited = createRobotsComplianceGateRoute({ db, env: ENV, rateLimitCapacity: 1 });
    const first = await invoke(limited, {
      method: "POST",
      path: F51_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f51-rl-1",
        targetDomain: "portal.acme.test",
        targetPath: "/a",
        authorizedDomains: ["portal.acme.test"],
      },
    });
    expect(first.status).toBe(201);
    const second = await invoke(limited, {
      method: "POST",
      path: F51_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f51-rl-2",
        targetDomain: "portal.acme.test",
        targetPath: "/b",
        authorizedDomains: ["portal.acme.test"],
      },
    });
    expect(second.status).toBe(429);

    const cb = createRobotsComplianceGateRoute({ db, env: ENV, rateLimitCapacity: 20 });
    for (let i = 0; i < 5; i++) {
      const f = await invoke(cb, {
        method: "POST",
        path: F51_API_BASE,
        apiKey: tenantA.rawKey,
        body: {
          idempotencyKey: `f51-cb-${i}`,
          targetDomain: "portal.acme.test",
          targetPath: "/fail",
          authorizedDomains: ["portal.acme.test"],
          simulateFailure: true,
        },
      });
      expect(f.status).toBe(503);
    }
    const open = await invoke(cb, {
      method: "POST",
      path: F51_API_BASE,
      apiKey: tenantA.rawKey,
      body: {
        idempotencyKey: "f51-cb-open",
        targetDomain: "portal.acme.test",
        targetPath: "/ok",
        authorizedDomains: ["portal.acme.test"],
      },
    });
    expect(open.status).toBe(503);
    expect(open.json.error).toBe("ROBOTS_GATE_CIRCUIT_OPEN");
  });
});
