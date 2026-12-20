import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { openBatch12Db } from "../../server/prod/batch12-runtime.ts";
import { createS3BrowserCheckpointsRoute } from "../../server/routes/stateful-suspend-to-s3-browser-checkpoints.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F60_ALIAS_BASE,
  F60_API_BASE,
  F60_TABLE_NAME,
} from "./stateful_suspend_to_s3_browser_checkpoints_schema.ts";
import { S3BrowserCheckpointsService } from "./stateful_suspend_to_s3_browser_checkpoints_service.ts";

const TEST_SECRET = "kestrel-batch12-f60-signing-secret-74b2";

interface MockResponse {
  status: number;
  body: Record<string, unknown>;
}

function createTestHarness(options?: {
  rateLimitCapacity?: number;
  circuitFailureThreshold?: number;
}) {
  const db = openBatch12Db(":memory:");
  const env = { ADVANCE_GROK_SIGNING_SECRET: TEST_SECRET };
  const service = new S3BrowserCheckpointsService(db, {
    env,
    rateLimitCapacity: options?.rateLimitCapacity ?? 30,
    rateLimitRefillPerSec: 0,
    circuitFailureThreshold: options?.circuitFailureThreshold ?? 3,
    circuitResetTimeoutMs: 30000,
  });
  const handler = createS3BrowserCheckpointsRoute({ db, service, env });

  const tenantAKey = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
    actorId: "alpha-f60",
  }).rawKey;

  const tenantBKey = provisionApiKey(db, {
    tenantId: "tenant-beta",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
    actorId: "beta-f60",
  }).rawKey;

  const invoke = async (params: {
    method: string;
    path: string;
    apiKey: string;
    body?: unknown;
    extraHeaders?: Record<string, string>;
  }): Promise<MockResponse> => {
    let status = 0;
    let body: Record<string, unknown> = {};
    const headers: Record<string, string> = {
      authorization: `Bearer ${params.apiKey}`,
    };
    if (params.extraHeaders) {
      for (const [k, v] of Object.entries(params.extraHeaders)) {
        headers[k] = v;
      }
    }
    const rawBody = params.body === undefined ? "" : JSON.stringify(params.body);

    const req = {
      method: params.method,
      url: params.path,
      headers,
    } as unknown as IncomingMessage;

    const res = {
      headersSent: false,
      writableEnded: false,
      setHeader: () => {},
      writeHead: (code: number) => {
        status = code;
      },
      write: () => {},
      end: (chunk?: string) => {
        if (chunk) {
          body = JSON.parse(chunk) as Record<string, unknown>;
        }
      },
    } as unknown as ServerResponse;

    const url = new URL(`http://127.0.0.1:8080${params.path}`);
    const ctx: RouteContext = {
      req,
      res,
      url,
      path: url.pathname,
      method: params.method,
      auth: { authenticated: false } as unknown as RouteContext["auth"],
      json: (_res, code, payload) => {
        status = code;
        body = payload as Record<string, unknown>;
      },
      readBody: async () => rawBody,
    };

    await handler(ctx);
    return { status, body };
  };

  return { db, service, invoke, tenantAKey, tenantBKey };
}

function buildValidPayload(overrides?: Partial<Record<string, unknown>>): Record<string, unknown> {
  const base: Record<string, unknown> = {
    idempotencyKey: "idem-f60-001",
    vmId: "fc-vm-browser-01",
    memorySnapshotB64: "RAW_SECRET_MEMORY_STATE_BASE64_PAYLOAD_9999",
    sessionTokens: { session_cookie: "tok_super_secret_value_abc" },
    cookiesCount: 12,
    pageUrl: "https://app.example.com/dashboard",
    wakeLatencyMs: 620,
  };
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      base[k] = v;
    }
  }
  return base;
}

describe("R15-F60 Stateful Suspend-to-S3 Browser Checkpoints", () => {
  it("encrypts snapshot with AES-256-GCM and scrubs raw state from payload_json", async () => {
    const { db, invoke, tenantAKey } = createTestHarness();
    const res = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload(),
    });

    expect(res.status).toBe(201);
    const checkpoint = res.body.checkpoint as Record<string, unknown>;
    expect(checkpoint.encryptionAlgorithm).toBe("aes-256-gcm");
    expect(String(checkpoint.s3ObjectKey)).toContain("s3://advance-grok-checkpoints/tenant-alpha/fc-vm-browser-01/");
    expect(String(checkpoint.snapshotCiphertextB64).length).toBeGreaterThan(20);

    const row = db
      .prepare(`SELECT payload_json, snapshot_ciphertext_b64 FROM ${F60_TABLE_NAME} WHERE id = ?`)
      .get(String(checkpoint.id)) as unknown as
      | { payload_json: string; snapshot_ciphertext_b64: string }
      | undefined;

    expect(row).toBeDefined();
    if (row) {
      expect(row.payload_json).not.toContain("RAW_SECRET_MEMORY_STATE_BASE64_PAYLOAD_9999");
      expect(row.payload_json).not.toContain("tok_super_secret_value_abc");
      expect(row.snapshot_ciphertext_b64).not.toContain("RAW_SECRET_MEMORY_STATE_BASE64_PAYLOAD_9999");
    }
  });

  it("enforces <1500ms S3 wake SLA reporting", async () => {
    const { invoke, tenantAKey } = createTestHarness();
    const fast = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-fast-wake", wakeLatencyMs: 890 }),
    });
    expect(fast.status).toBe(201);
    const fastCheckpoint = fast.body.checkpoint as Record<string, unknown>;
    expect(fastCheckpoint.wakeSlaMet).toBe(true);

    const slow = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-slow-wake", wakeLatencyMs: 1850 }),
    });
    expect(slow.status).toBe(201);
    const slowCheckpoint = slow.body.checkpoint as Record<string, unknown>;
    expect(slowCheckpoint.wakeSlaMet).toBe(false);
  });

  it("triggers auth refresh hook when auth session is expired", async () => {
    const { invoke, tenantAKey } = createTestHarness();
    const res = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({
        idempotencyKey: "idem-expired-auth",
        authExpiresAtMs: Date.now() - 5000,
      }),
    });

    expect(res.status).toBe(201);
    const checkpoint = res.body.checkpoint as Record<string, unknown>;
    expect(checkpoint.authRefreshHookTriggered).toBe(true);
    expect(checkpoint.status).toBe("resumed_auth_refresh");
  });

  it("verifies HMAC-SHA256 checkpoint receipt (200 valid, 401 invalid)", async () => {
    const { invoke, tenantAKey } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-receipt-check" }),
    });
    const checkpoint = created.body.checkpoint as Record<string, unknown>;

    const okVerify = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/receipt/verify`,
      apiKey: tenantAKey,
      body: {
        checkpointId: checkpoint.id,
        receiptHmac: checkpoint.checkpointReceiptHmac,
      },
    });
    expect(okVerify.status).toBe(200);
    expect(okVerify.body.valid).toBe(true);

    const badVerify = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/receipt/verify`,
      apiKey: tenantAKey,
      body: {
        checkpointId: checkpoint.id,
        receiptHmac: "0000000000000000000000000000000000000000000000000000000000000000",
      },
    });
    expect(badVerify.status).toBe(401);
  });

  it("handles idempotency replay (200) and conflict on payload mismatch (409)", async () => {
    const { invoke, tenantAKey } = createTestHarness();
    const first = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-replay-key" }),
    });
    expect(first.status).toBe(201);

    const replay = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-replay-key" }),
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-replay-key", vmId: "fc-vm-different" }),
    });
    expect(conflict.status).toBe(409);
  });

  it("enforces cross-tenant isolation (404)", async () => {
    const { invoke, tenantAKey, tenantBKey } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-cross-tenant" }),
    });
    const checkpoint = created.body.checkpoint as Record<string, unknown>;

    const crossRead = await invoke({
      method: "GET",
      path: `${F60_API_BASE}/checkpoints/${String(checkpoint.id)}`,
      apiKey: tenantBKey,
    });
    expect(crossRead.status).toBe(404);
  });

  it("rejects spoofed x-tenant-id header (403)", async () => {
    const { invoke, tenantAKey } = createTestHarness();
    const res = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-spoof" }),
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(res.status).toBe(403);
  });

  it("enforces optimistic locking on PATCH updates (409)", async () => {
    const { invoke, tenantAKey } = createTestHarness();
    const created = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-opt-lock" }),
    });
    const checkpoint = created.body.checkpoint as Record<string, unknown>;

    const updateOk = await invoke({
      method: "PATCH",
      path: `${F60_API_BASE}/checkpoints/${String(checkpoint.id)}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, action: "wake", wakeLatencyMs: 510 },
    });
    expect(updateOk.status).toBe(200);
    expect((updateOk.body.checkpoint as Record<string, unknown>).version).toBe(2);

    const updateStale = await invoke({
      method: "PATCH",
      path: `${F60_API_BASE}/checkpoints/${String(checkpoint.id)}`,
      apiKey: tenantAKey,
      body: { expectedVersion: 1, action: "suspend" },
    });
    expect(updateStale.status).toBe(409);
  });

  it("verifies audit chain and detects payload_hash tampering", async () => {
    const { db, invoke, tenantAKey } = createTestHarness();
    const first = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-audit-1" }),
    });
    expect(first.status).toBe(201);
    await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-audit-2" }),
    });

    const cleanAudit = await invoke({
      method: "GET",
      path: `${F60_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(cleanAudit.status).toBe(200);
    expect(cleanAudit.body.valid).toBe(true);

    const firstCheckpoint = first.body.checkpoint as Record<string, unknown>;
    db.prepare(`UPDATE ${F60_TABLE_NAME} SET payload_hash = ? WHERE id = ?`).run(
      "tampered_hash_value",
      String(firstCheckpoint.id),
    );

    const tamperedAudit = await invoke({
      method: "GET",
      path: `${F60_API_BASE}/audit/verify`,
      apiKey: tenantAKey,
    });
    expect(tamperedAudit.status).toBe(200);
    expect(tamperedAudit.body.valid).toBe(false);
    expect(tamperedAudit.body.brokenAtId).toBe(firstCheckpoint.id);
  });

  it("returns 429 when tenant rate limit is exhausted", async () => {
    const { invoke, tenantAKey } = createTestHarness({ rateLimitCapacity: 1 });
    const first = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-rl-1" }),
    });
    expect(first.status).toBe(201);

    const second = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-rl-2" }),
    });
    expect(second.status).toBe(429);
  });

  it("returns 503 when circuit breaker opens after repeated S3 failures", async () => {
    const { invoke, tenantAKey } = createTestHarness({ circuitFailureThreshold: 1 });
    const failed = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-cb-1", simulateS3Failure: true }),
    });
    expect(failed.status).toBe(503);

    const blocked = await invoke({
      method: "POST",
      path: `${F60_API_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-cb-2", simulateS3Failure: false }),
    });
    expect(blocked.status).toBe(503);
    expect(blocked.body.code).toContain("CIRCUIT_OPEN");
  });

  it("serves alias base route /api/v2/r15-f60 with identical behavior", async () => {
    const { invoke, tenantAKey } = createTestHarness();
    const res = await invoke({
      method: "POST",
      path: `${F60_ALIAS_BASE}/checkpoints`,
      apiKey: tenantAKey,
      body: buildValidPayload({ idempotencyKey: "idem-alias-1" }),
    });
    expect(res.status).toBe(201);
    const checkpoint = res.body.checkpoint as Record<string, unknown>;
    const listRes = await invoke({
      method: "GET",
      path: `${F60_ALIAS_BASE}/checkpoints`,
      apiKey: tenantAKey,
    });
    expect(listRes.status).toBe(200);
    const checkpoints = listRes.body.checkpoints as Array<Record<string, unknown>>;
    expect(checkpoints.some((c) => c.id === checkpoint.id)).toBe(true);
  });
});
