import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch14Db } from "../../server/prod/batch14-runtime.ts";
import { createGeoEgressRoute } from "../../server/routes/sovereign-geo-pinned-dedicated-ip-egress.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F66_ALIAS_BASE, F66_API_BASE } from "./sovereign_geo_pinned_dedicated_ip_egress_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-batch14-f66-signing-key-0123456789abcdef",
};

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  rawText: string;
}

async function invoke(
  handler: ReturnType<typeof createGeoEgressRoute>,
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

describe("R15-F66 Sovereign Geo-Pinned & Dedicated-IP Egress", () => {
  function setup(rateLimitCapacity = 30) {
    const db = openBatch14Db(":memory:");
    const tenantA = provisionApiKey(db, {
      tenantId: "tenant-f66-a",
      actorId: "actor-a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const tenantAReadOnly = provisionApiKey(db, {
      tenantId: "tenant-f66-a",
      actorId: "actor-ro",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const tenantB = provisionApiKey(db, {
      tenantId: "tenant-f66-b",
      actorId: "actor-b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    });
    const handler = createGeoEgressRoute({ db, env: TEST_ENV, rateLimitCapacity });
    return { handler, tenantA, tenantAReadOnly, tenantB };
  }

  it("provisions static geo-pinned VPC NAT egress with X25519 WireGuard pubkey <50ms", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f66-eu-001",
        regionCode: "eu-central-1",
        targetPortalHost: "erp.bundesbank.example",
        corporateAllowlistCidrs: ["10.42.0.0/16"],
        preferDirectVpcNat: true,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const result = data.result as Record<string, unknown>;
    expect(String(data.staticEgressIp)).toMatch(/^203\.0\.\d+\.\d+$/);
    expect(data.vpcNatDirect).toBe(true);
    expect(String(data.wireguardPubkey).length).toBeGreaterThan(20);
    expect(result.within50msSla).toBe(true);
  });

  it("supports residential proxy fallback via /api/v2/r15-f66 alias", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F66_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f66-proxy-001",
        regionCode: "ap-south-1",
        targetPortalHost: "gst.gov.example",
        corporateAllowlistCidrs: ["172.16.0.0/12"],
        preferDirectVpcNat: true,
        requireResidentialProxyFallback: true,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    expect(data.vpcNatDirect).toBe(false);
    expect(data.degradedFallbackUsed).toBe(true);
  });

  it("enforces idempotency replay (200) and conflict (409)", async () => {
    const { handler, tenantA } = setup();
    const payload = {
      idempotencyKey: "f66-idem-001",
      regionCode: "us-east-1",
      targetPortalHost: "portal.acme.test",
      corporateAllowlistCidrs: ["10.0.0.0/8"],
    };
    const first = await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...payload, regionCode: "eu-west-2" },
    });
    expect(conflict.status).toBe(409);
  });

  it("verifies HMAC-SHA256 egress receipt and rejects tampered signature with 401", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f66-hmac-001",
        regionCode: "eu-west-2",
        targetPortalHost: "hmrc.gov.example",
        corporateAllowlistCidrs: ["10.1.0.0/16"],
      },
    });
    const record = created.body.data as Record<string, unknown>;
    const ok = await invoke(handler, {
      method: "POST",
      url: `${F66_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        regionCode: "eu-west-2",
        staticEgressIp: record.staticEgressIp,
        egressReceiptHmac: record.egressReceiptHmac,
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);

    const bad = await invoke(handler, {
      method: "POST",
      url: `${F66_API_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        regionCode: "eu-west-2",
        staticEgressIp: record.staticEgressIp,
        egressReceiptHmac: "0".repeat(64),
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces RBAC (401/403), tenant isolation (404), optimistic lock (409), SSE, audit chain, delete, and rate limit (429)", async () => {
    const { handler, tenantA, tenantAReadOnly, tenantB } = setup(3);
    const unauth = await invoke(handler, { method: "GET", url: F66_API_BASE });
    expect(unauth.status).toBe(401);

    const forbidden = await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantAReadOnly.rawKey}` },
      body: {
        idempotencyKey: "f66-ro-1",
        regionCode: "us-east-1",
        targetPortalHost: "portal.acme.test",
        corporateAllowlistCidrs: ["10.0.0.0/8"],
      },
    });
    expect(forbidden.status).toBe(403);

    const created = await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f66-crud-1",
        regionCode: "us-east-1",
        targetPortalHost: "portal.acme.test",
        corporateAllowlistCidrs: ["10.0.0.0/8"],
      },
    });
    expect(created.status).toBe(201);
    const id = String((created.body.data as Record<string, unknown>).id);

    const crossTenant = await invoke(handler, {
      method: "GET",
      url: `${F66_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(crossTenant.status).toBe(404);

    const patched = await invoke(handler, {
      method: "PATCH",
      url: `${F66_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "rotated", operatorNotes: "Quarterly WG rotation" },
    });
    expect(patched.status).toBe(200);

    const stale = await invoke(handler, {
      method: "PATCH",
      url: `${F66_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "draining" },
    });
    expect(stale.status).toBe(409);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F66_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.status).toBe(200);
    expect(sse.rawText).toContain("geo_egress.provisioned");

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F66_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect((audit.body.data as Record<string, unknown>).valid).toBe(true);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F66_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);

    await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f66-rl-2", regionCode: "us-east-1", targetPortalHost: "a.test", corporateAllowlistCidrs: ["10.0.0.0/8"] },
    });
    await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f66-rl-3", regionCode: "us-east-1", targetPortalHost: "b.test", corporateAllowlistCidrs: ["10.0.0.0/8"] },
    });
    const rl = await invoke(handler, {
      method: "POST",
      url: F66_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { idempotencyKey: "f66-rl-4", regionCode: "us-east-1", targetPortalHost: "c.test", corporateAllowlistCidrs: ["10.0.0.0/8"] },
    });
    expect(rl.status).toBe(429);
  });
});
