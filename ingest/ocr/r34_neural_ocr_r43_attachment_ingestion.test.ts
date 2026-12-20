import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { getTenantUsageTotal, openBatch6Db } from "../../server/prod/batch6-runtime.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { createNeuralOcrRoute } from "../../server/routes/r34-neural-ocr-r43-attachment-ingestion.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F30_ALIAS_BASE,
  F30_API_BASE,
  F30_CPU_FAST_PATH_SLA_MS,
  F30_FEATURE_ID,
  type OcrJobRecord,
} from "./r34_neural_ocr_r43_attachment_ingestion_schema.ts";
import {
  extractMarkdownTables,
  extractWordBoxes,
  selectOcrEngine,
} from "./r34_neural_ocr_r43_attachment_ingestion_service.ts";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  writableEnded: boolean;
  headersSent: boolean;
  setHeader(name: string, value: string): void;
  getHeader(name: string): string | undefined;
  end(chunk?: string): void;
}

function createMockResponse(): MockResponse {
  const res: MockResponse = {
    statusCode: 200,
    headers: {},
    body: "",
    writableEnded: false,
    headersSent: false,
    setHeader(name: string, value: string): void {
      this.headers[name.toLowerCase()] = value;
    },
    getHeader(name: string): string | undefined {
      return this.headers[name.toLowerCase()];
    },
    end(chunk?: string): void {
      if (chunk !== undefined) {
        this.body += chunk;
      }
      this.headersSent = true;
      (this as { writableEnded: boolean }).writableEnded = true;
    },
  };
  return res;
}

async function dispatch(
  handler: ReturnType<typeof createNeuralOcrRoute>,
  method: string,
  pathAndQuery: string,
  options?: {
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ status: number; headers: Record<string, string>; text: string; json: Record<string, unknown> | null; passed: boolean }> {
  const url = new URL(`http://127.0.0.1:8080${pathAndQuery}`);
  const reqHeaders: Record<string, string> = {};
  if (options?.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      reqHeaders[k.toLowerCase()] = v;
    }
  }
  const req = {
    method,
    url: pathAndQuery,
    headers: reqHeaders,
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
  const res = createMockResponse();
  const bodyStr = options?.body !== undefined ? JSON.stringify(options.body) : "";

  const ctx: RouteContext = {
    req,
    res: res as unknown as ServerResponse,
    url,
    path: url.pathname,
    method,
    auth: {
      authenticated: true,
      owner: false,
      roles: [],
      permissions: [],
    } as unknown as RouteContext["auth"],
    json: (targetRes, status, payload) => {
      (targetRes as { statusCode: number }).statusCode = status;
      targetRes.setHeader("content-type", "application/json; charset=utf-8");
      targetRes.end(JSON.stringify(payload));
    },
    readBody: async () => bodyStr,
  };

  const out = await handler(ctx);
  let parsed: Record<string, unknown> | null = null;
  if (res.body && (res.headers["content-type"] ?? "").includes("application/json")) {
    parsed = JSON.parse(res.body) as Record<string, unknown>;
  }
  return {
    status: res.statusCode,
    headers: res.headers,
    text: res.body,
    json: parsed,
    passed: out === PASS,
  };
}

function setupFixture(rateLimitCapacity = 30): {
  db: DatabaseSync;
  handler: ReturnType<typeof createNeuralOcrRoute>;
  keyA: string;
  keyB: string;
  tenantA: string;
  tenantB: string;
} {
  const db = openBatch6Db(":memory:");
  const tenantA = "tenant-alpha";
  const tenantB = "tenant-beta";
  const provA = provisionApiKey(db, {
    tenantId: tenantA,
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const provB = provisionApiKey(db, {
    tenantId: tenantB,
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const handler = createNeuralOcrRoute({ db, rateLimitCapacity });
  return { db, handler, keyA: provA.rawKey, keyB: provB.rawKey, tenantA, tenantB };
}

describe("R15-F30: R34 Neural OCR & R43 Attachment Ingestion", () => {
  it("routes pages across tesseract, surya, paddle, and minicpm_v based on qualityScore and hasTables", () => {
    expect(selectOcrEngine(0.95, false)).toBe("tesseract");
    expect(selectOcrEngine(0.85, false)).toBe("tesseract");
    expect(selectOcrEngine(0.92, true)).toBe("surya");
    expect(selectOcrEngine(0.75, false)).toBe("surya");
    expect(selectOcrEngine(0.60, false)).toBe("paddle");
    expect(selectOcrEngine(0.60, true)).toBe("surya");
    expect(selectOcrEngine(0.45, false)).toBe("minicpm_v");
    expect(selectOcrEngine(0.30, true)).toBe("minicpm_v");
  });

  it("emits normalized word bounding boxes strictly within [0, 1]", () => {
    const words = extractWordBoxes("Invoice 12345\nTotal Amount USD 900.00", 0.94);
    expect(words.length).toBeGreaterThanOrEqual(6);
    for (const word of words) {
      const [x, y, w, h] = word.bbox;
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(1);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1);
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(1);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThanOrEqual(1);
      expect(x + w).toBeLessThanOrEqual(1.0001);
      expect(y + h).toBeLessThanOrEqual(1.0001);
      expect(word.confidence).toBeGreaterThanOrEqual(0);
      expect(word.confidence).toBeLessThanOrEqual(1);
    }
  });

  it("extracts Markdown tables from both pipe and tab delimited blocks", () => {
    const raw = [
      "Quarterly Summary",
      "Item | Qty | Price",
      "Widget A | 2 | 50",
      "Widget B | 3 | 30",
      "",
      "Region\tRevenue\tMargin",
      "US\t1000\t42%",
      "EU\t800\t38%",
    ].join("\n");
    const tables = extractMarkdownTables(raw);
    expect(tables.length).toBe(2);
    expect(tables[0]).toContain("| Item | Qty | Price |");
    expect(tables[0]).toContain("| --- | --- | --- |");
    expect(tables[0]).toContain("| Widget A | 2 | 50 |");
    expect(tables[1]).toContain("| Region | Revenue | Margin |");
    expect(tables[1]).toContain("| US | 1000 | 42% |");
  });

  it("persists OCR extraction jobs in SQLite, meets <180ms/page CPU SLA, and supports CRUD", async () => {
    const { db, handler, keyA, tenantA } = setupFixture();
    const authHeaders = { authorization: `Bearer ${keyA}` };

    const createRes = await dispatch(handler, "POST", F30_API_BASE, {
      headers: authHeaders,
      body: {
        idempotencyKey: "ocr-crud-001",
        filename: "invoice-q4.pdf",
        mimeType: "application/pdf",
        pages: [
          { pageNumber: 1, rawText: "Invoice header\nCustomer: Acme Corp", qualityScore: 0.94, hasTables: false },
        ],
      },
    });
    expect(createRes.status).toBe(201);
    const created = createRes.json as unknown as OcrJobRecord & { replayed: boolean };
    expect(created.id).toMatch(/^ocr_/);
    expect(created.replayed).toBe(false);
    expect(created.engineSelected).toBe("tesseract");
    expect(created.latencyPerPageMs).toBeLessThan(F30_CPU_FAST_PATH_SLA_MS);
    expect(created.result.fastPathSlaMet).toBe(true);
    expect(created.version).toBe(1);

    const getRes = await dispatch(handler, "GET", `${F30_API_BASE}/${created.id}`, {
      headers: authHeaders,
    });
    expect(getRes.status).toBe(200);
    expect((getRes.json as unknown as OcrJobRecord).filename).toBe("invoice-q4.pdf");

    const listRes = await dispatch(handler, "GET", `${F30_API_BASE}?limit=10`, {
      headers: authHeaders,
    });
    expect(listRes.status).toBe(200);
    expect(((listRes.json?.items as OcrJobRecord[] | undefined) ?? []).length).toBe(1);

    const usageBeforeDelete = getTenantUsageTotal(db, tenantA, F30_FEATURE_ID);
    expect(usageBeforeDelete).toBe(1);

    const delRes = await dispatch(handler, "DELETE", `${F30_API_BASE}/${created.id}`, {
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);

    const afterDel = await dispatch(handler, "GET", `${F30_API_BASE}/${created.id}`, {
      headers: authHeaders,
    });
    expect(afterDel.status).toBe(404);

    // Usage ledger must remain immutable after deletion.
    expect(getTenantUsageTotal(db, tenantA, F30_FEATURE_ID)).toBe(1);
  });

  it("executes multi-page cascade using all 4 engines in a single job", async () => {
    const { handler, keyA } = setupFixture();
    const res = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        idempotencyKey: "ocr-cascade-all-4",
        filename: "mixed-scan.pdf",
        pages: [
          { pageNumber: 1, rawText: "Clean digital text", qualityScore: 0.95, hasTables: false },
          { pageNumber: 2, rawText: "Col1 | Col2\nA | 1", qualityScore: 0.88, hasTables: true },
          { pageNumber: 3, rawText: "Slightly faded photocopy", qualityScore: 0.62, hasTables: false },
          { pageNumber: 4, rawText: "Handwritten noisy scan", qualityScore: 0.35, hasTables: false },
        ],
      },
    });
    expect(res.status).toBe(201);
    const job = res.json as unknown as OcrJobRecord;
    expect(job.result.pages.map((p) => p.engine)).toEqual([
      "tesseract",
      "surya",
      "paddle",
      "minicpm_v",
    ]);
    expect(job.result.tables.length).toBe(1);
    expect(job.result.tables[0]).toContain("| Col1 | Col2 |");
  });

  it("replays identical idempotency key with 200 and rejects conflicting payload with 409", async () => {
    const { handler, keyA } = setupFixture();
    const payload = {
      idempotencyKey: "ocr-idem-key-1",
      filename: "contract.pdf",
      pages: [{ pageNumber: 1, rawText: "Master Services Agreement", qualityScore: 0.93, hasTables: false }],
    };

    const first = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: payload,
    });
    expect(first.status).toBe(201);

    const replay = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(replay.json?.replayed).toBe(true);
    expect(replay.json?.id).toBe(first.json?.id);

    const conflict = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: { ...payload, filename: "different-file.pdf" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json?.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces optimistic locking on PATCH and returns 409 on stale expectedVersion", async () => {
    const { handler, keyA } = setupFixture();
    const createRes = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        idempotencyKey: "ocr-opt-lock-1",
        filename: "memo.pdf",
        pages: [{ pageNumber: 1, rawText: "Internal memo text", qualityScore: 0.91, hasTables: false }],
      },
    });
    const id = String(createRes.json?.id ?? "");

    const patch1 = await dispatch(handler, "PATCH", `${F30_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${keyA}` },
      body: { expectedVersion: 1, status: "reviewed" },
    });
    expect(patch1.status).toBe(200);
    expect(patch1.json?.version).toBe(2);
    expect(patch1.json?.status).toBe("reviewed");

    const stalePatch = await dispatch(handler, "PATCH", `${F30_API_BASE}/${id}`, {
      headers: { authorization: `Bearer ${keyA}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.json?.code).toBe("VERSION_CONFLICT");
  });

  it("prevents cross-tenant IDOR access (404) on GET, PATCH, DELETE, and stream", async () => {
    const { handler, keyA, keyB } = setupFixture();
    const createRes = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        idempotencyKey: "ocr-tenant-iso-1",
        filename: "secret.pdf",
        pages: [{ pageNumber: 1, rawText: "Confidential Tenant A", qualityScore: 0.9, hasTables: false }],
      },
    });
    const id = String(createRes.json?.id ?? "");

    expect(
      (await dispatch(handler, "GET", `${F30_API_BASE}/${id}`, { headers: { authorization: `Bearer ${keyB}` } })).status,
    ).toBe(404);
    expect(
      (
        await dispatch(handler, "PATCH", `${F30_API_BASE}/${id}`, {
          headers: { authorization: `Bearer ${keyB}` },
          body: { expectedVersion: 1, status: "archived" },
        })
      ).status,
    ).toBe(404);
    expect(
      (await dispatch(handler, "DELETE", `${F30_API_BASE}/${id}`, { headers: { authorization: `Bearer ${keyB}` } })).status,
    ).toBe(404);
    expect(
      (await dispatch(handler, "GET", `${F30_API_BASE}/${id}/stream`, { headers: { authorization: `Bearer ${keyB}` } })).status,
    ).toBe(404);
  });

  it("rejects spoofed x-tenant-id header with 403", async () => {
    const { handler, keyA } = setupFixture();
    const res = await dispatch(handler, "GET", `${F30_API_BASE}/health`, {
      headers: {
        authorization: `Bearer ${keyA}`,
        "x-tenant-id": "tenant-evil",
      },
    });
    expect(res.status).toBe(403);
  });

  it("enforces per-tenant token-bucket rate limit with 429 and Retry-After header", async () => {
    const { handler, keyA } = setupFixture(1);
    const first = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        idempotencyKey: "ocr-rl-1",
        filename: "a.pdf",
        pages: [{ pageNumber: 1, rawText: "First", qualityScore: 0.9, hasTables: false }],
      },
    });
    expect(first.status).toBe(201);

    const second = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        idempotencyKey: "ocr-rl-2",
        filename: "b.pdf",
        pages: [{ pageNumber: 1, rawText: "Second", qualityScore: 0.9, hasTables: false }],
      },
    });
    expect(second.status).toBe(429);
    expect(second.json?.code).toBe("RATE_LIMITED");
    expect(Number(second.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("returns [SES-2] OWN02_PROVIDER_UNAVAILABLE envelope on simulated degraded OCR fallback", async () => {
    const { handler, keyA } = setupFixture();
    const res = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        idempotencyKey: "ocr-ses2-degraded",
        filename: "blurry.pdf",
        simulateOcrDegraded: true,
        pages: [{ pageNumber: 1, rawText: "Fallback readable line", qualityScore: 0.4, hasTables: false }],
      },
    });
    expect(res.status).toBe(201);
    const job = res.json as unknown as OcrJobRecord;
    expect(job.degradedFallbackUsed).toBe(true);
    expect(job.result.errorEnvelope?.code).toBe("OWN02_PROVIDER_UNAVAILABLE");
    expect(job.result.errorEnvelope?.degraded_fallback_used).toBe(true);
  });

  it("verifies SHA-256 audit chain integrity and detects tampering", async () => {
    const { db, handler, keyA } = setupFixture();
    for (let i = 1; i <= 2; i += 1) {
      const res = await dispatch(handler, "POST", F30_API_BASE, {
        headers: { authorization: `Bearer ${keyA}` },
        body: {
          idempotencyKey: `ocr-audit-${i}`,
          filename: `doc-${i}.pdf`,
          pages: [{ pageNumber: 1, rawText: `Document ${i}`, qualityScore: 0.95, hasTables: false }],
        },
      });
      expect(res.status).toBe(201);
    }

    const okVerify = await dispatch(handler, "GET", `${F30_API_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(okVerify.status).toBe(200);
    expect(okVerify.json?.valid).toBe(true);
    expect(okVerify.json?.checkedCount).toBe(2);

    db.prepare(`UPDATE advance_grok_ocr_extraction_jobs_f30 SET audit_checksum = ? WHERE idempotency_key = ?`).run(
      "deadbeef".repeat(8),
      "ocr-audit-1",
    );

    const tampered = await dispatch(handler, "GET", `${F30_API_BASE}/audit/verify`, {
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(tampered.status).toBe(200);
    expect(tampered.json?.valid).toBe(false);
    expect(tampered.json?.reason).toBe("audit_checksum_mismatch");
  });

  it("streams SSE progress frames for an OCR job", async () => {
    const { handler, keyA } = setupFixture();
    const createRes = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        idempotencyKey: "ocr-sse-1",
        filename: "stream-doc.pdf",
        pages: [
          { pageNumber: 1, rawText: "Page one text", qualityScore: 0.92, hasTables: false },
          { pageNumber: 2, rawText: "A | B\n1 | 2", qualityScore: 0.85, hasTables: true },
        ],
      },
    });
    const id = String(createRes.json?.id ?? "");

    const sseRes = await dispatch(handler, "GET", `${F30_API_BASE}/${id}/stream`, {
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers["content-type"]).toContain("text/event-stream");
    expect(sseRes.text).toContain("event: job.accepted");
    expect(sseRes.text).toContain("event: page.ocr_completed");
    expect(sseRes.text).toContain("event: job.completed");
  });

  it("serves health, healthz, and CRUD on the /api/v2/r15-f30 alias route and returns PASS for unknown paths", async () => {
    const { handler, keyA } = setupFixture();
    const headers = { authorization: `Bearer ${keyA}` };

    const health = await dispatch(handler, "GET", `${F30_ALIAS_BASE}/health`, { headers });
    expect(health.status).toBe(200);
    expect(health.json?.featureId).toBe(F30_FEATURE_ID);

    const healthz = await dispatch(handler, "GET", `${F30_ALIAS_BASE}/healthz`, { headers });
    expect(healthz.status).toBe(200);

    const created = await dispatch(handler, "POST", F30_ALIAS_BASE, {
      headers,
      body: {
        idempotencyKey: "ocr-alias-1",
        filename: "alias.png",
        mimeType: "image/png",
        pages: [{ pageNumber: 1, rawText: "Alias route OCR test", qualityScore: 0.91, hasTables: false }],
      },
    });
    expect(created.status).toBe(201);

    const unmatched = await dispatch(handler, "GET", "/api/v2/unrelated/endpoint", { headers });
    expect(unmatched.passed).toBe(true);
  });

  it("rejects malformed JSON and schema validation errors with 400", async () => {
    const { handler, keyA } = setupFixture();
    const res = await dispatch(handler, "POST", F30_API_BASE, {
      headers: { authorization: `Bearer ${keyA}` },
      body: { idempotencyKey: "x", filename: "", pages: [] },
    });
    expect(res.status).toBe(400);
    expect(res.json?.code).toBe("VALIDATION_ERROR");
  });
});
