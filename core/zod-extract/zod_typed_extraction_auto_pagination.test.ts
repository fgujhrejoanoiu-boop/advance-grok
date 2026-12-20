import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openBatch11Db } from "../../server/prod/batch11-runtime.ts";
import type { RouteContext } from "../../server/routes/pass.ts";
import {
  createZodTypedExtractionRoute,
  F53_ALIAS_BASE,
  F53_API_BASE,
  F53_EVENT_TYPE,
  F53_FEATURE_ID,
} from "../../server/routes/zod-typed-extraction-auto-pagination.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";

const SIGNING_SECRET = "kestrel-batch11-f53-signing-secret-72b4";

interface InvokeResult {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function createHarness(options?: {
  rateLimitCapacity?: number;
  circuitFailureThreshold?: number;
}) {
  const db: DatabaseSync = openBatch11Db(":memory:");
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-alpha",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-beta",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });

  const handler = createZodTypedExtractionRoute({
    db,
    serviceOptions: {
      signingSecret: SIGNING_SECRET,
      rateLimitCapacity: options?.rateLimitCapacity ?? 30,
      rateLimitRefillPerSecond: 0,
      circuitFailureThreshold: options?.circuitFailureThreshold ?? 2,
      circuitWindowMs: 30_000,
      circuitCooldownMs: 60_000,
    },
  });

  const invoke = async (
    method: string,
    pathWithQuery: string,
    opts?: {
      rawKey?: string;
      idempotencyKey?: string;
      body?: unknown;
      extraHeaders?: Record<string, string>;
    },
  ): Promise<InvokeResult> => {
    const url = new URL(`http://127.0.0.1${pathWithQuery}`);
    const headers: Record<string, string> = {};
    if (opts?.rawKey) {
      headers.authorization = `Bearer ${opts.rawKey}`;
    }
    if (opts?.idempotencyKey) {
      headers["idempotency-key"] = opts.idempotencyKey;
    }
    if (opts?.extraHeaders) {
      for (const [k, v] of Object.entries(opts.extraHeaders)) {
        headers[k.toLowerCase()] = v;
      }
    }

    const resHeaders: Record<string, string> = {};
    let status = 200;
    let body: Record<string, unknown> = {};

    const req = {
      headers,
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;

    const res = {
      setHeader(name: string, value: string | number | readonly string[]) {
        resHeaders[name.toLowerCase()] = String(value);
      },
      getHeader(name: string) {
        return resHeaders[name.toLowerCase()];
      },
    } as unknown as ServerResponse;

    const ctx = {
      req,
      res,
      url,
      method,
      path: url.pathname,
      auth: null as unknown as RouteContext["auth"],
      json(_r: ServerResponse, code: number, payload: unknown) {
        status = code;
        body = payload as Record<string, unknown>;
      },
      async readBody() {
        return opts?.body ?? {};
      },
    } as unknown as RouteContext;

    await handler(ctx);
    return { status, body, headers: resHeaders };
  };

  return { db, tenantA, tenantB, invoke };
}

const VALID_MULTI_PAGE_PAYLOAD = {
  extractionKey: "orders-q4",
  sourceUrl: "https://erp.example.com/orders",
  requiredFields: ["orderId", "amount", "paid", "contact"],
  fieldTypes: {
    orderId: "string",
    amount: "number",
    paid: "boolean",
    contact: "string",
  },
  pages: [
    {
      pageNumber: 1,
      nextCursor: "cur-2",
      items: [
        {
          orderId: "ORD-1",
          amount: 120.5,
          paid: true,
          contact: "alice@example.com SSN 123-45-6789",
        },
        {
          orderId: "ORD-2",
          amount: 75.0,
          paid: false,
          contact: "Card 4111-1111-1111-1111",
        },
      ],
    },
    {
      pageNumber: 2,
      nextCursor: null,
      items: [
        {
          orderId: "ORD-3",
          amount: 210.0,
          paid: true,
          contact: "bob@example.org",
        },
      ],
    },
  ],
};

describe("R15-F53 Zod-Typed Extraction & Auto-Pagination", () => {
  it("extracts multiple pages, validates schema >= 0.98, and redacts PII", async () => {
    const { tenantA, invoke } = createHarness();
    const res = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-multi-1",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });

    expect(res.status).toBe(201);
    const record = res.body.record as Record<string, unknown>;
    const result = record.result as Record<string, unknown>;
    const event = res.body.event as Record<string, unknown>;

    expect(event.type).toBe(F53_EVENT_TYPE);
    expect(record.pagesFetched).toBe(2);
    expect(record.itemsExtracted).toBe(3);
    expect(record.schemaValidityRatio).toBe(1);
    expect(record.piiRedactionsCount).toBe(4);
    expect(record.status).toBe("completed");
    expect(result.meetsValidityTarget).toBe(true);
    expect(result.maxItemGuardTriggered).toBe(false);

    const serializedItems = JSON.stringify(result.extractedItems);
    expect(serializedItems).toContain("[REDACTED_EMAIL]");
    expect(serializedItems).toContain("[REDACTED_SSN]");
    expect(serializedItems).toContain("[REDACTED_CARD]");
    expect(serializedItems).not.toContain("alice@example.com");
    expect(serializedItems).not.toContain("123-45-6789");
    expect(serializedItems).not.toContain("4111-1111-1111-1111");
  });

  it("enforces maxItems infinite-scroll guard and truncates safely", async () => {
    const { tenantA, invoke } = createHarness();
    const res = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-guard-1",
      body: {
        ...VALID_MULTI_PAGE_PAYLOAD,
        maxItems: 2,
      },
    });

    expect(res.status).toBe(201);
    const record = res.body.record as Record<string, unknown>;
    const result = record.result as Record<string, unknown>;
    expect(record.itemsExtracted).toBe(2);
    expect(record.status).toBe("partial");
    expect(result.maxItemGuardTriggered).toBe(true);
  });

  it("flags schema validity below target when items fail required fields or types", async () => {
    const { tenantA, invoke } = createHarness();
    const res = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-invalid-ratio",
      body: {
        extractionKey: "orders-dirty",
        requiredFields: ["orderId", "amount"],
        fieldTypes: { orderId: "string", amount: "number" },
        pages: [
          {
            pageNumber: 1,
            items: [
              { orderId: "ORD-1", amount: 50 },
              { orderId: "ORD-2", amount: "not-a-number" },
            ],
          },
        ],
      },
    });

    expect(res.status).toBe(201);
    const record = res.body.record as Record<string, unknown>;
    const result = record.result as Record<string, unknown>;
    expect(record.schemaValidityRatio).toBe(0.5);
    expect(result.meetsValidityTarget).toBe(false);
    expect(result.invalidItemsCount).toBe(1);
    expect(record.status).toBe("partial");
  });

  it("verifies HMAC-SHA256 receipt (200) and rejects tampered receipt (401)", async () => {
    const { tenantA, invoke } = createHarness();
    const created = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-receipt-1",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    const record = created.body.record as Record<string, unknown>;
    const id = record.id as string;
    const validHmac = record.extractionReceiptHmac as string;

    const okRes = await invoke("POST", `${F53_API_BASE}/receipt/verify`, {
      rawKey: tenantA.rawKey,
      body: { id, receiptHmac: validHmac },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);

    const badRes = await invoke("POST", `${F53_API_BASE}/receipt/verify`, {
      rawKey: tenantA.rawKey,
      body: { id, receiptHmac: "0".repeat(64) },
    });
    expect(badRes.status).toBe(401);
    expect(badRes.body.code).toBe("F53_INVALID_RECEIPT");
  });

  it("replays identical idempotency key (200) and rejects mutated payload (409)", async () => {
    const { tenantA, invoke } = createHarness();
    const first = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-dup-1",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    expect(first.status).toBe(201);

    const replay = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-dup-1",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);

    const conflict = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-dup-1",
      body: {
        ...VALID_MULTI_PAGE_PAYLOAD,
        extractionKey: "orders-mutated",
      },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("F53_IDEMPOTENCY_CONFLICT");
  });

  it("isolates records across tenants (cross-tenant GET returns 404)", async () => {
    const { tenantA, tenantB, invoke } = createHarness();
    const created = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-iso-1",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    const record = created.body.record as Record<string, unknown>;
    const id = record.id as string;

    const crossGet = await invoke("GET", `${F53_API_BASE}/${id}`, {
      rawKey: tenantB.rawKey,
    });
    expect(crossGet.status).toBe(404);
  });

  it("rejects spoofed x-tenant-id header with 403", async () => {
    const { tenantA, invoke } = createHarness();
    const res = await invoke("GET", `${F53_API_BASE}/health`, {
      rawKey: tenantA.rawKey,
      extraHeaders: { "x-tenant-id": "tenant-beta" },
    });
    expect(res.status).toBe(403);
  });

  it("enforces optimistic locking on PATCH (200 matching, 409 stale)", async () => {
    const { tenantA, invoke } = createHarness();
    const created = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-lock-1",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    const record = created.body.record as Record<string, unknown>;
    const id = record.id as string;

    const okPatch = await invoke("PATCH", `${F53_API_BASE}/${id}`, {
      rawKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(okPatch.status).toBe(200);
    const updated = okPatch.body.record as Record<string, unknown>;
    expect(updated.version).toBe(2);
    expect(updated.status).toBe("archived");

    const stalePatch = await invoke("PATCH", `${F53_API_BASE}/${id}`, {
      rawKey: tenantA.rawKey,
      body: { expectedVersion: 1, status: "completed" },
    });
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.body.code).toBe("F53_VERSION_CONFLICT");
  });

  it("verifies audit chain integrity and detects payload_hash tampering", async () => {
    const { db, tenantA, invoke } = createHarness();
    await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-audit-1",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    const second = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-audit-2",
      body: { ...VALID_MULTI_PAGE_PAYLOAD, extractionKey: "orders-q4-b" },
    });
    const secondRecord = second.body.record as Record<string, unknown>;
    const secondId = secondRecord.id as string;

    const okAudit = await invoke("GET", `${F53_API_BASE}/audit/verify`, {
      rawKey: tenantA.rawKey,
    });
    expect(okAudit.status).toBe(200);
    expect(okAudit.body.ok).toBe(true);
    expect(okAudit.body.checkedCount).toBe(2);

    db.prepare(
      `UPDATE advance_grok_zod_extractions_f53 SET payload_hash = ? WHERE id = ?`,
    ).run("f".repeat(64), secondId);

    const tamperedAudit = await invoke("GET", `${F53_API_BASE}/audit/verify`, {
      rawKey: tenantA.rawKey,
    });
    expect(tamperedAudit.status).toBe(409);
    expect(tamperedAudit.body.ok).toBe(false);
    expect(tamperedAudit.body.reason).toBe("payload_hash_tamper_detected");
  });

  it("returns 429 when tenant token bucket rate limit is exhausted", async () => {
    const { tenantA, invoke } = createHarness({ rateLimitCapacity: 1 });
    const first = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-rate-1",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    expect(first.status).toBe(201);

    const second = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-rate-2",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    expect(second.status).toBe(429);
    expect(second.body.code).toBe("F53_RATE_LIMITED");
  });

  it("opens circuit breaker after repeated upstream failures and returns 503 SES-2 envelope", async () => {
    const { tenantA, invoke } = createHarness({ circuitFailureThreshold: 2 });

    const fail1 = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-cb-1",
      body: { ...VALID_MULTI_PAGE_PAYLOAD, simulateUpstreamFailure: true },
    });
    expect(fail1.status).toBe(503);
    expect(fail1.body.code).toBe(`${F53_FEATURE_ID}_PROVIDER_UNAVAILABLE`);

    const fail2 = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-cb-2",
      body: { ...VALID_MULTI_PAGE_PAYLOAD, simulateUpstreamFailure: true },
    });
    expect(fail2.status).toBe(503);

    const blocked = await invoke("POST", F53_API_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-cb-3",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    expect(blocked.status).toBe(503);
    expect(blocked.body.degraded_fallback_used).toBe(true);
    expect(blocked.body.retryable).toBe(true);
  });

  it("supports alias base path /api/v2/r15-f53 identically", async () => {
    const { tenantA, invoke } = createHarness();
    const health = await invoke("GET", `${F53_ALIAS_BASE}/health`, {
      rawKey: tenantA.rawKey,
    });
    expect(health.status).toBe(200);
    expect(health.body.featureId).toBe(F53_FEATURE_ID);

    const created = await invoke("POST", F53_ALIAS_BASE, {
      rawKey: tenantA.rawKey,
      idempotencyKey: "idem-alias-1",
      body: VALID_MULTI_PAGE_PAYLOAD,
    });
    expect(created.status).toBe(201);
  });
});
