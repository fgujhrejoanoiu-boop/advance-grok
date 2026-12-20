import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, it } from "vitest";
import { openBatch10Db } from "../../server/prod/batch10-runtime.ts";
import { createSignedActionProofRoute } from "../../server/routes/signed-action-proof-replay-verifier.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F47_ALIAS_BASE, F47_API_BASE } from "./signed_action_proof_replay_verifier_schema.ts";

const SIGNING_ENV: Record<string, string | undefined> = {
  ADVANCE_GROK_SIGNING_SECRET: "kestrel-f47-signing-key-2026-01",
};

function sha(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

async function invoke(
  handler: ReturnType<typeof createSignedActionProofRoute>,
  method: string,
  path: string,
  options?: {
    body?: unknown;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; json: Record<string, unknown>; rawBody: string }> {
  const url = new URL(`http://127.0.0.1${path}`);
  const headerMap: Record<string, string> = {};
  if (options?.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      headerMap[k.toLowerCase()] = v;
    }
  }
  const req = {
    method,
    url: `${url.pathname}${url.search}`,
    headers: headerMap,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const resState: MockResponse = { statusCode: 200, headers: {}, body: "" };
  const res = {
    setHeader(name: string, value: string | string[]) {
      resState.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      resState.statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          resState.headers[k.toLowerCase()] = v;
        }
      }
      return res;
    },
    write(chunk: string | Buffer) {
      resState.body += chunk.toString();
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk) resState.body += chunk.toString();
      return res;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res,
    url,
    method,
    path: url.pathname,
    auth: null as unknown as RouteContext["auth"],
    readBody: async () => (options?.body !== undefined ? JSON.stringify(options.body) : ""),
    json: (targetRes, code, data) => {
      targetRes.writeHead(code, { "content-type": "application/json" });
      targetRes.end(JSON.stringify(data));
    },
  };

  await handler(ctx);
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(resState.body) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  return { status: resState.statusCode, json: parsed, rawBody: resState.body };
}

function setup(rateLimitCapacity = 60) {
  const db = openBatch10Db(":memory:");
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-alpha",
    roles: ["r15:read", "r15:write"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-beta",
    roles: ["r15:read", "r15:write"],
    permissions: ["r15:read", "r15:write"],
  });
  const handler = createSignedActionProofRoute({
    db,
    env: SIGNING_ENV,
    rateLimitCapacity,
  });
  return { db, tenantA, tenantB, handler };
}

function samplePayload(idempotencyKey = "proof-idem-0001") {
  return {
    idempotencyKey,
    runId: "run-checkout-001",
    keyframeHashes: [sha("kf-1"), sha("kf-2"), sha("kf-3")],
    harDigests: [sha("har-1"), sha("har-2")],
    rrwebEventHashes: [sha("rr-1")],
    rawVideoBytesDropped: 18_432_000,
  };
}

describe("R15-F47 Signed Action-Proof & Replay Verifier", () => {
  it("creates a signed action proof and verifies it with real Ed25519", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload(),
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.ok, true);
    assert.equal(created.json.replayed, false);
    const data = created.json.data as Record<string, unknown>;
    assert.equal(typeof data.merkleRootSha256, "string");
    assert.equal((data.merkleRootSha256 as string).length, 64);
    assert.equal(typeof data.ed25519SignatureB64, "string");
    assert.equal(typeof data.publicKeySpkiB64, "string");
    assert.equal(data.keyframeCount, 3);
    assert.equal(data.status, "verified");

    const verified = await invoke(handler, "POST", `${F47_API_BASE}/proof/verify`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        merkleRootSha256: data.merkleRootSha256,
        ed25519SignatureB64: data.ed25519SignatureB64,
        publicKeySpkiB64: data.publicKeySpkiB64,
      },
    });
    assert.equal(verified.status, 200);
    assert.equal(verified.json.valid, true);
  });

  it("rejects a tampered Merkle root with 401", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-tamper-merkle"),
    });
    assert.equal(created.status, 201);
    const data = created.json.data as Record<string, unknown>;

    const tampered = await invoke(handler, "POST", `${F47_API_BASE}/proof/verify`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        merkleRootSha256: sha("forged-merkle-root"),
        ed25519SignatureB64: data.ed25519SignatureB64,
        publicKeySpkiB64: data.publicKeySpkiB64,
      },
    });
    assert.equal(tampered.status, 401);
    assert.equal(tampered.json.valid, false);
  });

  it("rejects a corrupted Ed25519 signature with 401", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-tamper-sig"),
    });
    assert.equal(created.status, 201);
    const data = created.json.data as Record<string, unknown>;
    const badSigBytes = Buffer.from(data.ed25519SignatureB64 as string, "base64");
    badSigBytes[0] ^= 0xff;

    const tampered = await invoke(handler, "POST", `${F47_API_BASE}/proof/verify`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        merkleRootSha256: data.merkleRootSha256,
        ed25519SignatureB64: badSigBytes.toString("base64"),
        publicKeySpkiB64: data.publicKeySpkiB64,
      },
    });
    assert.equal(tampered.status, 401);
    assert.equal(tampered.json.valid, false);
  });

  it("replays idempotent requests with 200 and returns same record", async () => {
    const { handler, tenantA } = setup();
    const payload = samplePayload("proof-idem-replay");
    const first = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    assert.equal(first.status, 201);

    const second = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: payload,
    });
    assert.equal(second.status, 200);
    assert.equal(second.json.replayed, true);
    assert.equal(
      (second.json.data as Record<string, unknown>).id,
      (first.json.data as Record<string, unknown>).id,
    );
  });

  it("rejects idempotency key reuse with a different payload (409)", async () => {
    const { handler, tenantA } = setup();
    const first = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-idem-conflict"),
    });
    assert.equal(first.status, 201);

    const conflict = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { ...samplePayload("proof-idem-conflict"), runId: "run-different-999" },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error, "IDEMPOTENCY_KEY_CONFLICT");
  });

  it("enforces cross-tenant isolation (404)", async () => {
    const { handler, tenantA, tenantB } = setup();
    const created = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-tenant-iso"),
    });
    assert.equal(created.status, 201);
    const id = (created.json.data as Record<string, unknown>).id as string;

    const getRes = await invoke(handler, "GET", `${F47_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    assert.equal(getRes.status, 404);

    const patchRes = await invoke(handler, "PATCH", `${F47_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    assert.equal(patchRes.status, 404);

    const delRes = await invoke(handler, "DELETE", `${F47_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantB.rawKey}` },
    });
    assert.equal(delRes.status, 404);
  });

  it("rejects spoofable identity headers with 403", async () => {
    const { handler, tenantA } = setup();
    const res = await invoke(handler, "GET", `${F47_API_BASE}/health`, {
      headers: {
        authorization: `Bearer ${tenantA.rawKey}`,
        "x-tenant-id": "tenant-evil",
      },
    });
    assert.equal(res.status, 403);
  });

  it("enforces WORM semantics and optimistic locking on PATCH (400/409)", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-worm-lock"),
    });
    assert.equal(created.status, 201);
    const data = created.json.data as Record<string, unknown>;
    const id = data.id as string;

    const mutateProof = await invoke(handler, "PATCH", `${F47_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        expectedVersion: 1,
        status: "flagged_tamper",
        merkleRootSha256: sha("overwrite-attempt"),
      },
    });
    assert.equal(mutateProof.status, 400);

    const validPatch = await invoke(handler, "PATCH", `${F47_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: {
        expectedVersion: 1,
        status: "archived",
        verificationNotes: "Archived after compliance replay",
      },
    });
    assert.equal(validPatch.status, 200);
    const updated = validPatch.json.data as Record<string, unknown>;
    assert.equal(updated.status, "archived");
    assert.equal(updated.version, 2);
    assert.equal(updated.merkleRootSha256, data.merkleRootSha256);
    assert.equal(updated.ed25519SignatureB64, data.ed25519SignatureB64);

    const stalePatch = await invoke(handler, "PATCH", `${F47_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: { expectedVersion: 1, status: "flagged_tamper" },
    });
    assert.equal(stalePatch.status, 409);
    assert.equal(stalePatch.json.error, "VERSION_CONFLICT");
  });

  it("verifies chronological audit chain integrity", async () => {
    const { handler, tenantA } = setup();
    await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-audit-1"),
    });
    await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-audit-2"),
    });

    const audit = await invoke(handler, "GET", `${F47_API_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    assert.equal(audit.status, 200);
    const auditData = audit.json.data as Record<string, unknown>;
    assert.equal(auditData.valid, true);
    assert.equal(auditData.count, 2);
    assert.equal(auditData.brokenAtId, null);
  });

  it("enforces tenant rate limiting with 429", async () => {
    const { handler, tenantA } = setup(1);
    const first = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-rl-1"),
    });
    assert.equal(first.status, 201);

    const second = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-rl-2"),
    });
    assert.equal(second.status, 429);
    assert.equal(second.json.error, "RATE_LIMIT_EXCEEDED");
  });

  it("opens circuit breaker after repeated failures (503)", async () => {
    const { handler, tenantA } = setup();
    for (let i = 0; i < 5; i += 1) {
      const failRes = await invoke(handler, "POST", F47_API_BASE, {
        headers: { authorization: `Bearer ${tenantA.rawKey}` },
        body: { ...samplePayload(`proof-cb-fail-${i}`), simulateFailure: true },
      });
      assert.equal(failRes.status, 503);
      assert.equal(failRes.json.error, "ACTION_PROOF_SIGNING_FAILED");
    }

    const openRes = await invoke(handler, "POST", F47_API_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-cb-after-open"),
    });
    assert.equal(openRes.status, 503);
    assert.equal(openRes.json.error, "ACTION_PROOF_SIGNER_CIRCUIT_OPEN");
  });

  it("serves requests and SSE stream on alias route /api/v2/r15-f47", async () => {
    const { handler, tenantA } = setup();
    const created = await invoke(handler, "POST", F47_ALIAS_BASE, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
      body: samplePayload("proof-alias-001"),
    });
    assert.equal(created.status, 201);
    const id = (created.json.data as Record<string, unknown>).id as string;

    const stream = await invoke(handler, "GET", `${F47_ALIAS_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${tenantA.rawKey}` },
    });
    assert.equal(stream.status, 200);
    assert.ok(stream.rawBody.includes("event: action_proof.verified"));
    assert.ok(stream.rawBody.includes("R15-F47"));
  });
});
