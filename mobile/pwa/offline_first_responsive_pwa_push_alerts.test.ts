import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { json, readBody } from "../../server/harness/http.ts";
import { openBatch7Db } from "../../server/prod/batch7-runtime.ts";
import { createOfflinePwaRoute } from "../../server/routes/offline-first-responsive-pwa-push-alerts.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F34_ALIAS_BASE,
  F34_API_BASE,
  type PwaSyncRecord,
  type PwaSyncResult,
  type SignedPushAlert,
} from "./offline_first_responsive_pwa_push_alerts_schema.ts";
import {
  computeLighthousePwaScore,
  OfflinePwaService,
  reconcileOfflineMutations,
} from "./offline_first_responsive_pwa_push_alerts_service.ts";

const TEST_ENV: Record<string, string | undefined> = {
  ADVANCE_GROK_SIGNING_SECRET: "f34-test-signing-secret-with-plenty-of-entropy-0123456789",
};

interface MockCallResult {
  passed: boolean;
  status: number;
  headers: Record<string, string | string[] | number>;
  rawBody: string;
  jsonBody: unknown;
}

function makeTestHarness(rateLimitCapacity = 30): {
  db: DatabaseSync;
  handler: ReturnType<typeof createOfflinePwaRoute>;
  keyA: string;
  keyB: string;
  call: (
    method: string,
    path: string,
    opts?: { token?: string; body?: unknown; headers?: Record<string, string> },
  ) => Promise<MockCallResult>;
} {
  const db = openBatch7Db(":memory:");
  const keyA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;
  const keyB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  }).rawKey;

  const handler = createOfflinePwaRoute({
    db,
    env: TEST_ENV,
    rateLimitCapacity,
  });

  const call = async (
    method: string,
    targetPath: string,
    opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<MockCallResult> => {
    const serialized = opts.body === undefined ? "" : JSON.stringify(opts.body);
    const req = Readable.from(serialized ? [Buffer.from(serialized, "utf8")] : []) as IncomingMessage;
    const reqHeaders: Record<string, string> = {
      "content-type": "application/json",
    };
    if (opts.token) {
      reqHeaders.authorization = `Bearer ${opts.token}`;
    }
    if (opts.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        reqHeaders[k.toLowerCase()] = v;
      }
    }
    req.headers = reqHeaders;
    req.method = method;
    req.url = targetPath;
    Object.defineProperty(req, "socket", {
      value: { remoteAddress: "127.0.0.1" },
      configurable: true,
    });

    const resHeaders: Record<string, string | string[] | number> = {};
    const chunks: Buffer[] = [];
    const res = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      setHeader(name: string, value: string | string[] | number) {
        resHeaders[name.toLowerCase()] = value;
      },
      getHeader(name: string) {
        return resHeaders[name.toLowerCase()];
      },
      writeHead(status: number, headers?: Record<string, string | string[] | number>) {
        (res as unknown as { statusCode: number }).statusCode = status;
        (res as unknown as { headersSent: boolean }).headersSent = true;
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            resHeaders[k.toLowerCase()] = v;
          }
        }
        return this;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        }
        (res as unknown as { headersSent: boolean }).headersSent = true;
        (res as unknown as { writableEnded: boolean }).writableEnded = true;
        return this;
      },
    } as unknown as ServerResponse;

    const url = new URL(`http://127.0.0.1${targetPath}`);
    const ctx: RouteContext = {
      req,
      res,
      url,
      path: url.pathname,
      method,
      auth: { mode: "none" } as unknown as RouteContext["auth"],
      json,
      readBody,
    };

    const out = await handler(ctx);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let jsonBody: unknown = null;
    if (rawBody.length > 0 && String(resHeaders["content-type"] ?? "").includes("application/json")) {
      jsonBody = JSON.parse(rawBody) as unknown;
    }
    return {
      passed: out === PASS,
      status: res.statusCode,
      headers: resHeaders,
      rawBody,
      jsonBody,
    };
  };

  return { db, handler, keyA, keyB, call };
}

describe("R15-F34 Offline-First Responsive PWA & Push Alerts", () => {
  it("1. passes non-matching paths with PASS", async () => {
    const h = makeTestHarness();
    const res = await h.call("GET", "/api/v2/other-route", { token: h.keyA });
    expect(res.passed).toBe(true);
  });

  it("2. returns healthy status on /health and /healthz", async () => {
    const h = makeTestHarness();
    const r1 = await h.call("GET", `${F34_API_BASE}/health`, { token: h.keyA });
    expect(r1.status).toBe(200);
    expect((r1.jsonBody as { status: string; featureId: string }).status).toBe("ok");
    expect((r1.jsonBody as { featureId: string }).featureId).toBe("R15-F34");

    const r2 = await h.call("GET", `${F34_API_BASE}/healthz`, { token: h.keyA });
    expect(r2.status).toBe(200);
  });

  it("3. reconciles offline mutations with deduplication and deterministic highest clientSeq conflict resolution", () => {
    const out = reconcileOfflineMutations(
      [
        { mutationId: "m1", clientSeq: 1, op: "upsert", entityKey: "note:1", payload: { v: 1 } },
        { mutationId: "m1", clientSeq: 1, op: "upsert", entityKey: "note:1", payload: { v: 1 } },
        { mutationId: "m2", clientSeq: 5, op: "upsert", entityKey: "note:1", payload: { v: 5 } },
        { mutationId: "m3", clientSeq: 3, op: "delete", entityKey: "note:2", payload: {} },
      ],
      10,
    );
    expect(out.receivedCount).toBe(4);
    expect(out.deduplicatedCount).toBe(1);
    expect(out.conflictCount).toBe(1);
    expect(out.appliedCount).toBe(2);
    expect(out.syncCursor).toBe(12);
    const note1 = out.resolvedWrites.find((w) => w.entityKey === "note:1");
    expect(note1?.mutationId).toBe("m2");
    expect(note1?.payload).toEqual({ v: 5 });
  });

  it("4. computes Lighthouse PWA readiness score >= 95 SLA when all 5 capabilities are enabled", () => {
    const full = computeLighthousePwaScore({
      serviceWorker: true,
      manifestValid: true,
      offlineCache: true,
      httpsEnabled: true,
      responsiveViewport: true,
    });
    expect(full).toBe(100);
    expect(full).toBeGreaterThanOrEqual(95);

    const partial = computeLighthousePwaScore({
      serviceWorker: true,
      manifestValid: true,
      offlineCache: false,
      httpsEnabled: true,
      responsiveViewport: true,
    });
    expect(partial).toBe(80);
  });

  it("5. performs full SQLite CRUD lifecycle (POST -> GET -> LIST -> PATCH -> DELETE)", async () => {
    const h = makeTestHarness();
    const created = await h.call("POST", F34_API_BASE, {
      token: h.keyA,
      body: {
        idempotencyKey: "idem-crud-01",
        deviceId: "dev-iphone-1",
        lastKnownCursor: 4,
        mutations: [
          { mutationId: "mut-1", clientSeq: 1, op: "upsert", entityKey: "doc:1", payload: { title: "Draft" } },
          { mutationId: "mut-2", clientSeq: 2, op: "upsert", entityKey: "doc:2", payload: { title: "Ready" } },
        ],
      },
    });
    expect(created.status).toBe(201);
    const createdBody = created.jsonBody as { record: PwaSyncRecord; result: PwaSyncResult };
    expect(createdBody.record.syncCursor).toBe(6);
    expect(createdBody.record.lighthousePwaScore).toBe(100);
    expect(createdBody.result.lighthouseSlaMet).toBe(true);

    const fetched = await h.call("GET", `${F34_API_BASE}/${createdBody.record.id}`, { token: h.keyA });
    expect(fetched.status).toBe(200);
    expect((fetched.jsonBody as { record: PwaSyncRecord }).record.id).toBe(createdBody.record.id);

    const listed = await h.call("GET", `${F34_API_BASE}?deviceId=dev-iphone-1`, { token: h.keyA });
    expect(listed.status).toBe(200);
    expect((listed.jsonBody as { items: PwaSyncRecord[] }).items.length).toBe(1);

    const patched = await h.call("PATCH", `${F34_API_BASE}/${createdBody.record.id}`, {
      token: h.keyA,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(patched.status).toBe(200);
    expect((patched.jsonBody as { record: PwaSyncRecord }).record.version).toBe(2);
    expect((patched.jsonBody as { record: PwaSyncRecord }).record.status).toBe("archived");

    const deleted = await h.call("DELETE", `${F34_API_BASE}/${createdBody.record.id}`, { token: h.keyA });
    expect(deleted.status).toBe(200);

    const afterDelete = await h.call("GET", `${F34_API_BASE}/${createdBody.record.id}`, { token: h.keyA });
    expect(afterDelete.status).toBe(404);
  });

  it("6. signs and verifies Web Push alerts with HMAC-SHA256 and timingSafeEqual", async () => {
    const h = makeTestHarness();
    const res = await h.call("POST", `${F34_API_BASE}/push/sign`, {
      token: h.keyA,
      body: {
        deviceId: "dev-pixel-9",
        title: "Offline Sync Complete",
        body: "3 mutations applied to workspace.",
        urgency: "high",
      },
    });
    expect(res.status).toBe(200);
    const alert = (res.jsonBody as { alert: SignedPushAlert }).alert;
    expect(alert.algorithm).toBe("hmac-sha256");
    expect(alert.signatureHmac).toMatch(/^[a-f0-9]{64}$/);

    const verifier = new OfflinePwaService({ db: h.db, env: TEST_ENV });
    expect(verifier.verifyPushAlertSignature("tenant-alpha", alert)).toBe(true);
    expect(verifier.verifyPushAlertSignature("tenant-alpha", { ...alert, title: "Tampered" })).toBe(false);
    expect(verifier.verifyPushAlertSignature("tenant-beta", alert)).toBe(false);
  });

  it("7. enforces optimistic locking 409 on stale expectedVersion", async () => {
    const h = makeTestHarness();
    const created = await h.call("POST", F34_API_BASE, {
      token: h.keyA,
      body: {
        idempotencyKey: "idem-lock-01",
        deviceId: "dev-1",
        mutations: [{ mutationId: "m1", clientSeq: 1, op: "upsert", entityKey: "k1", payload: {} }],
      },
    });
    const id = (created.jsonBody as { record: PwaSyncRecord }).record.id;
    const okPatch = await h.call("PATCH", `${F34_API_BASE}/${id}`, {
      token: h.keyA,
      body: { expectedVersion: 1, status: "conflict_resolved" },
    });
    expect(okPatch.status).toBe(200);

    const stalePatch = await h.call("PATCH", `${F34_API_BASE}/${id}`, {
      token: h.keyA,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stalePatch.status).toBe(409);
  });

  it("8. replays identical idempotency keys and rejects conflicting payloads with 409", async () => {
    const h = makeTestHarness();
    const payload = {
      idempotencyKey: "idem-replay-01",
      deviceId: "dev-r",
      lastKnownCursor: 2,
      mutations: [{ mutationId: "m1", clientSeq: 1, op: "upsert", entityKey: "k1", payload: { a: 1 } }],
    };
    const r1 = await h.call("POST", F34_API_BASE, { token: h.keyA, body: payload });
    expect(r1.status).toBe(201);
    const r2 = await h.call("POST", F34_API_BASE, { token: h.keyA, body: payload });
    expect(r2.status).toBe(200);
    expect((r2.jsonBody as { replayed: boolean }).replayed).toBe(true);

    const r3 = await h.call("POST", F34_API_BASE, {
      token: h.keyA,
      body: { ...payload, lastKnownCursor: 99 },
    });
    expect(r3.status).toBe(409);
  });

  it("9. prevents cross-tenant IDOR with 404", async () => {
    const h = makeTestHarness();
    const created = await h.call("POST", F34_API_BASE, {
      token: h.keyA,
      body: {
        idempotencyKey: "idem-idor-01",
        deviceId: "dev-a",
        mutations: [{ mutationId: "m1", clientSeq: 1, op: "upsert", entityKey: "secret", payload: {} }],
      },
    });
    const id = (created.jsonBody as { record: PwaSyncRecord }).record.id;
    const crossGet = await h.call("GET", `${F34_API_BASE}/${id}`, { token: h.keyB });
    expect(crossGet.status).toBe(404);
    const crossDelete = await h.call("DELETE", `${F34_API_BASE}/${id}`, { token: h.keyB });
    expect(crossDelete.status).toBe(404);
  });

  it("10. rejects spoofed x-tenant-id header with 403", async () => {
    const h = makeTestHarness();
    const res = await h.call("GET", F34_API_BASE, {
      token: h.keyA,
      headers: { "x-tenant-id": "tenant-beta" },
    });
    expect(res.status).toBe(403);
  });

  it("11. enforces per-tenant token bucket rate limit with 429", async () => {
    const h = makeTestHarness(2);
    const body = (n: number) => ({
      idempotencyKey: `idem-rl-${n}`,
      deviceId: "dev-rl",
      mutations: [{ mutationId: `m-${n}`, clientSeq: n, op: "upsert", entityKey: `k-${n}`, payload: {} }],
    });
    expect((await h.call("POST", F34_API_BASE, { token: h.keyA, body: body(1) })).status).toBe(201);
    expect((await h.call("POST", F34_API_BASE, { token: h.keyA, body: body(2) })).status).toBe(201);
    const limited = await h.call("POST", F34_API_BASE, { token: h.keyA, body: body(3) });
    expect(limited.status).toBe(429);
  });

  it("12. returns [SES-2] degraded fallback envelope when push gateway is unavailable", async () => {
    const h = makeTestHarness();
    const res = await h.call("POST", F34_API_BASE, {
      token: h.keyA,
      body: {
        idempotencyKey: "idem-ses2-01",
        deviceId: "dev-deg",
        simulatePushDegraded: true,
        mutations: [{ mutationId: "m1", clientSeq: 1, op: "upsert", entityKey: "k1", payload: {} }],
      },
    });
    expect(res.status).toBe(201);
    const parsed = res.jsonBody as {
      result: PwaSyncResult;
      ses2Error: { code: string; retryable: boolean; degraded_fallback_used: boolean };
    };
    expect(parsed.result.degradedFallbackUsed).toBe(true);
    expect(parsed.result.pushDispatchStatus).toBe("degraded");
    expect(parsed.ses2Error.code).toBe("CORE_F34_PROVIDER_UNAVAILABLE");
    expect(parsed.ses2Error.retryable).toBe(true);
    expect(parsed.ses2Error.degraded_fallback_used).toBe(true);
  });

  it("13. verifies intact audit chain and detects SQLite tampering", async () => {
    const h = makeTestHarness();
    await h.call("POST", F34_API_BASE, {
      token: h.keyA,
      body: {
        idempotencyKey: "idem-audit-1",
        deviceId: "dev-a",
        mutations: [{ mutationId: "m1", clientSeq: 1, op: "upsert", entityKey: "k1", payload: {} }],
      },
    });
    const okAudit = await h.call("GET", `${F34_API_BASE}/audit/verify`, { token: h.keyA });
    expect(okAudit.status).toBe(200);
    expect((okAudit.jsonBody as { valid: boolean }).valid).toBe(true);

    h.db.prepare(`UPDATE advance_grok_mobile_sync_cursors_f34 SET audit_checksum = 'tampered' WHERE tenant_id = ?`).run(
      "tenant-alpha",
    );
    const tamperedAudit = await h.call("GET", `${F34_API_BASE}/audit/verify`, { token: h.keyA });
    expect(tamperedAudit.status).toBe(200);
    expect((tamperedAudit.jsonBody as { valid: boolean }).valid).toBe(false);
  });

  it("14. streams SSE frames on /:id/stream and supports /api/v2/r15-f34 alias", async () => {
    const h = makeTestHarness();
    const created = await h.call("POST", F34_ALIAS_BASE, {
      token: h.keyA,
      body: {
        idempotencyKey: "idem-alias-01",
        deviceId: "dev-alias",
        mutations: [{ mutationId: "m1", clientSeq: 1, op: "upsert", entityKey: "k1", payload: {} }],
      },
    });
    expect(created.status).toBe(201);
    const id = (created.jsonBody as { record: PwaSyncRecord }).record.id;

    const sse = await h.call("GET", `${F34_ALIAS_BASE}/${id}/stream`, { token: h.keyA });
    expect(sse.status).toBe(200);
    expect(String(sse.headers["content-type"])).toContain("text/event-stream");
    expect(sse.rawBody).toContain("event: sync.started");
    expect(sse.rawBody).toContain("event: sync.reconciled");
    expect(sse.rawBody).toContain("event: sync.completed");
  });
});
