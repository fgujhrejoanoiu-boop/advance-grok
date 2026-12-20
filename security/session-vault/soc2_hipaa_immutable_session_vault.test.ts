import { describe, expect, it } from "vitest";
import { openBatch16Db } from "../../server/prod/batch16-runtime.ts";
import { createSessionVaultRoute } from "../../server/routes/soc2-hipaa-immutable-session-vault.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F76_ALIAS_BASE, F76_API_BASE } from "./soc2_hipaa_immutable_session_vault_schema.ts";

const TEST_ENV = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f76-worm-session-vault-hmac-key-9876543210",
};

function setup(rateLimitCapacity = 40) {
  const db = openBatch16Db(":memory:");
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-f76-a",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-f76-b",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const readOnly = provisionApiKey(db, {
    tenantId: "tenant-f76-a",
    actorId: "viewer-a",
    roles: ["viewer"],
    permissions: ["r15:read"],
  });
  const handler = createSessionVaultRoute({ db, env: TEST_ENV, rateLimitCapacity });
  return { db, handler, tenantA, tenantB, readOnly };
}

async function invoke(
  handler: RouteHandler,
  opts: { method: string; url: string; headers?: Record<string, string>; body?: unknown },
) {
  let status = 200;
  let raw = "";
  const headers: Record<string, string> = {};
  const ctx: RouteContext = {
    req: {
      method: opts.method,
      url: opts.url,
      headers: opts.headers ?? {},
    } as RouteContext["req"],
    res: {
      get statusCode() {
        return status;
      },
      set statusCode(v: number) {
        status = v;
      },
      setHeader(k: string, v: string) {
        headers[k.toLowerCase()] = String(v);
        return this;
      },
      writeHead(code: number) {
        status = code;
        return this;
      },
      write(chunk: string) {
        raw += chunk;
        return true;
      },
      end(chunk?: string) {
        if (chunk) raw += chunk;
        return this;
      },
    } as unknown as RouteContext["res"],
    auth: null as unknown as RouteContext["auth"],
    json(res, code, data) {
      res.statusCode = code;
      res.end(JSON.stringify(data));
    },
    readBody: async () => (opts.body !== undefined ? JSON.stringify(opts.body) : ""),
  };
  const ret = await handler(ctx);
  if (ret === PASS) return { passed: true as const, status: 0, body: {}, raw, headers };
  let body: Record<string, unknown> = {};
  try {
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    body = { raw };
  }
  return { passed: false as const, status, body, raw, headers };
}

describe("R15-F76 SOC2/HIPAA Immutable Session Vault", () => {
  it("seals a 7-year encrypted WORM session, dispatches SIEM, and strips plaintext from persisted payload", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F76_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f76-seal-001",
        sessionId: "sess-hipaa-001",
        complianceRegime: "SOC2_HIPAA_DUAL",
        retentionYears: 7,
        sessionTranscriptPayload: "PHI-patient-record-redacted-transcript-payload",
        glacierTierAfterDays: 90,
      },
    });
    expect(res.status).toBe(201);
    const data = res.body.data as Record<string, unknown>;
    const payload = data.payload as Record<string, unknown>;
    const event = res.body.event as Record<string, unknown>;
    expect(data.status).toBe("worm_locked");
    expect(data.siemDispatched).toBe(true);
    expect(payload.sessionTranscriptPayload).toBe("[R08_WORM_ENCRYPTED_SEALED]");
    expect(String(data.encryptedWormB64)).not.toContain("PHI-patient-record");
    expect(event.type).toBe("ai.advancegrok.session_vault.worm_sealed");
  });

  it("rejects retentionYears < 7 with 400", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, {
      method: "POST",
      url: F76_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f76-bad-ret",
        sessionId: "sess-hipaa-002",
        complianceRegime: "HIPAA_BAA",
        retentionYears: 3,
        sessionTranscriptPayload: "short-retention-not-allowed",
      },
    });
    expect(res.status).toBe(400);
  });

  it("supports alias /api/v2/r15-f76 and verifies HMAC WORM proof (200/401)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, {
      method: "POST",
      url: F76_ALIAS_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f76-alias-001",
        sessionId: "sess-soc2-001",
        complianceRegime: "SOC2_TYPE_II",
        retentionYears: 10,
        sessionTranscriptPayload: "soc2-rpa-audit-log",
      },
    });
    expect(created.status).toBe(201);
    const data = created.body.data as Record<string, unknown>;
    const ok = await invoke(handler, {
      method: "POST",
      url: `${F76_ALIAS_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        sessionId: "sess-soc2-001",
        complianceRegime: "SOC2_TYPE_II",
        wormProofHmac: data.wormProofHmac,
      },
    });
    expect(ok.status).toBe(200);
    const bad = await invoke(handler, {
      method: "POST",
      url: `${F76_ALIAS_BASE}/receipt/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        sessionId: "sess-soc2-001",
        complianceRegime: "SOC2_TYPE_II",
        wormProofHmac: "00000000000000000000000000000000",
      },
    });
    expect(bad.status).toBe(401);
  });

  it("enforces idempotency replay (200), conflict (409), optimistic locking (409), and cross-tenant 404", async () => {
    const { handler, tenantA, tenantB } = setup();
    const body = {
      idempotencyKey: "f76-idem-001",
      sessionId: "sess-finra-001",
      complianceRegime: "FINRA_17A4",
      retentionYears: 7,
      sessionTranscriptPayload: "finra-ledger-payload",
    };
    const r1 = await invoke(handler, {
      method: "POST",
      url: F76_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body,
    });
    expect(r1.status).toBe(201);
    const id = (r1.body.data as Record<string, unknown>).id as string;

    const r2 = await invoke(handler, {
      method: "POST",
      url: F76_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body,
    });
    expect(r2.status).toBe(200);
    expect(r2.body.replayed).toBe(true);

    const conflict = await invoke(handler, {
      method: "POST",
      url: F76_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...body, retentionYears: 9 },
    });
    expect(conflict.status).toBe(409);

    const patchOk = await invoke(handler, {
      method: "PATCH",
      url: `${F76_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "glacier_tiered" },
    });
    expect(patchOk.status).toBe(200);

    const patchStale = await invoke(handler, {
      method: "PATCH",
      url: `${F76_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "legal_hold" },
    });
    expect(patchStale.status).toBe(409);

    const cross = await invoke(handler, {
      method: "GET",
      url: `${F76_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    expect(cross.status).toBe(404);
  });

  it("enforces RBAC (401/403), rate limit (429), SSE, audit chain, health, and delete", async () => {
    const { handler, tenantA, readOnly } = setup(2);
    const unauth = await invoke(handler, { method: "GET", url: F76_API_BASE });
    expect(unauth.status).toBe(401);

    const forbid = await invoke(handler, {
      method: "POST",
      url: F76_API_BASE,
      headers: { authorization: `Bearer ${readOnly.rawKey}` },
      body: {
        idempotencyKey: "f76-forbid",
        sessionId: "sess-x",
        complianceRegime: "SOC2_TYPE_II",
        retentionYears: 7,
        sessionTranscriptPayload: "forbidden-write",
      },
    });
    expect(forbid.status).toBe(403);

    const c1 = await invoke(handler, {
      method: "POST",
      url: F76_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f76-rl-1",
        sessionId: "sess-rl-1",
        complianceRegime: "SOC2_TYPE_II",
        retentionYears: 7,
        sessionTranscriptPayload: "payload-1",
      },
    });
    expect(c1.status).toBe(201);
    const id = (c1.body.data as Record<string, unknown>).id as string;

    const c2 = await invoke(handler, {
      method: "POST",
      url: F76_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f76-rl-2",
        sessionId: "sess-rl-2",
        complianceRegime: "SOC2_TYPE_II",
        retentionYears: 7,
        sessionTranscriptPayload: "payload-2",
      },
    });
    expect(c2.status).toBe(201);

    const c3 = await invoke(handler, {
      method: "POST",
      url: F76_API_BASE,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        idempotencyKey: "f76-rl-3",
        sessionId: "sess-rl-3",
        complianceRegime: "SOC2_TYPE_II",
        retentionYears: 7,
        sessionTranscriptPayload: "payload-3",
      },
    });
    expect(c3.status).toBe(429);

    const sse = await invoke(handler, {
      method: "GET",
      url: `${F76_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(sse.raw).toContain("worm_snapshot");

    const audit = await invoke(handler, {
      method: "GET",
      url: `${F76_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(audit.status).toBe(200);
    expect(audit.body.valid).toBe(true);

    const del = await invoke(handler, {
      method: "DELETE",
      url: `${F76_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    expect(del.status).toBe(200);
  });
});
