import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { getTenantUsageTotal, openBatch5Db } from "../../server/prod/batch5-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createPdfExportRoute } from "../../server/routes/r01-deterministic-pdf-branded-report-export.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F24_ALIAS_BASE,
  F24_API_BASE,
  F24_FEATURE_ID,
} from "./r01_deterministic_pdf_branded_report_export_schema.ts";
import {
  serializeBrandedReportHtml,
  synthesizeDeterministicPdfaBuffer,
} from "./r01_deterministic_pdf_branded_report_export_service.ts";

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  jsonBody: unknown;
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; response: MockResponse }> {
  const response: MockResponse = {
    statusCode: 200,
    headers: {},
    body: "",
    jsonBody: undefined,
  };

  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : "";
  const url = new URL(`http://127.0.0.1:3000${options.path}`);

  const req = {
    method: options.method,
    url: options.path,
    headers: {
      "content-type": "application/json",
      ...options.headers,
    },
  } as unknown as IncomingMessage;

  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      response.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(",") : String(value);
    },
    getHeader(name: string) {
      return response.headers[name.toLowerCase()];
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        response.body += chunk.toString();
      }
      response.statusCode = (this as { statusCode: number }).statusCode;
      (this as { writableEnded: boolean }).writableEnded = true;
    },
  } as unknown as ServerResponse;

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: options.method,
    auth: { authenticated: false } as unknown as RouteContext["auth"],
    json(targetRes, status, payload) {
      response.statusCode = status;
      response.jsonBody = payload;
      response.body = JSON.stringify(payload);
      targetRes.statusCode = status;
      (targetRes as { headersSent: boolean }).headersSent = true;
      (targetRes as { writableEnded: boolean }).writableEnded = true;
    },
    async readBody() {
      return rawBody;
    },
  };

  const out = await handler(ctx);
  if (response.body && response.jsonBody === undefined && response.headers["content-type"]?.includes("text/event-stream") !== true) {
    try {
      response.jsonBody = JSON.parse(response.body);
    } catch {
      // Leave non-JSON bodies intact.
    }
  }
  return { passed: out === PASS, response };
}

function setupHarness(options?: { rateLimitCapacity?: number }) {
  const db = openBatch5Db(":memory:");
  const tenantA = provisionApiKey(db, {
    tenantId: "tenant-alpha",
    actorId: "actor-a",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const tenantB = provisionApiKey(db, {
    tenantId: "tenant-beta",
    actorId: "actor-b",
    roles: ["admin"],
    permissions: ["r15:read", "r15:write"],
  });
  const handler = createPdfExportRoute({
    db,
    rateLimitCapacity: options?.rateLimitCapacity,
  });
  return { db, handler, keyA: tenantA.rawKey, keyB: tenantB.rawKey };
}

function samplePayload(overrides?: Record<string, unknown>) {
  return {
    idempotencyKey: "pdf-idem-001",
    title: "Q4 Executive Summary",
    renderer: "chromium",
    pdfaProfile: "PDF/A-1b",
    brandTheme: {
      primaryColor: "#1d4ed8",
      headerText: "Acme Corp Analytics",
      footerText: "Confidential — PDF/A-1b",
    },
    sections: [
      { heading: "Revenue", body: "ARR increased by 28% YoY." },
      { heading: "Reliability", body: "99.98% uptime across all clusters." },
    ],
    ...overrides,
  };
}

describe("R15-F24 Deterministic PDF & Branded Report Export", () => {
  it("1. returns PASS for unmatched routes", async () => {
    const { handler } = setupHarness();
    const res = await invokeRoute(handler, { method: "GET", path: "/api/v2/other-route" });
    expect(res.passed).toBe(true);
  });

  it("2. creates, lists, reads, and deletes a PDF export job in SQLite", async () => {
    const { db, handler, keyA } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload(),
    });
    expect(createRes.response.statusCode).toBe(201);
    const created = createRes.response.jsonBody as { job: { id: string; status: string; version: number } };
    expect(created.job.status).toBe("rendered");
    expect(created.job.version).toBe(1);

    const listRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F24_API_BASE}?limit=10`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(listRes.response.statusCode).toBe(200);
    const listBody = listRes.response.jsonBody as { items: Array<{ id: string }> };
    expect(listBody.items).toHaveLength(1);
    expect(listBody.items[0]?.id).toBe(created.job.id);

    const getRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F24_API_BASE}/${created.job.id}`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(getRes.response.statusCode).toBe(200);

    const deleteRes = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F24_API_BASE}/${created.job.id}`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(deleteRes.response.statusCode).toBe(200);

    // Usage ledger remains immutable after deletion.
    expect(getTenantUsageTotal(db, "tenant-alpha", F24_FEATURE_ID)).toBe(1);
  });

  it("3. produces bit-for-bit identical artifactSha256 across repeated renders", async () => {
    const { handler, keyA } = setupHarness();
    const res1 = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "det-key-001" }),
    });
    const res2 = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "det-key-002" }),
    });
    const job1 = (res1.response.jsonBody as { job: { artifactSha256: string } }).job;
    const job2 = (res2.response.jsonBody as { job: { artifactSha256: string } }).job;
    expect(job1.artifactSha256).toBe(job2.artifactSha256);

    const html = serializeBrandedReportHtml({
      title: "Q4 Executive Summary",
      sections: [{ heading: "H", body: "B" }],
    });
    const bufA = synthesizeDeterministicPdfaBuffer({
      title: "Q4 Executive Summary",
      brandTheme: html.brandTheme,
      sections: [{ heading: "H", body: "B" }],
      renderer: "chromium",
      pdfaProfile: "PDF/A-1b",
      htmlSha256: html.htmlSha256,
    });
    const bufB = synthesizeDeterministicPdfaBuffer({
      title: "Q4 Executive Summary",
      brandTheme: html.brandTheme,
      sections: [{ heading: "H", body: "B" }],
      renderer: "chromium",
      pdfaProfile: "PDF/A-1b",
      htmlSha256: html.htmlSha256,
    });
    expect(bufA.equals(bufB)).toBe(true);
    expect(bufA.toString("utf8").startsWith("%PDF-1.4\n")).toBe(true);
  });

  it("4. escapes XSS scripts in HTML preview serialization", async () => {
    const { handler, keyA } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: `${F24_API_BASE}/preview`,
      headers: { authorization: `Bearer ${keyA}` },
      body: {
        title: "Security <script>alert(1)</script> Report",
        brandTheme: {
          primaryColor: "#0f172a",
          headerText: 'Brand "Header" & Co',
          footerText: "Footer 'Tag'",
        },
        sections: [{ heading: "Body <b>test</b>", body: '<script>evil()</script>' }],
      },
    });
    expect(res.response.statusCode).toBe(200);
    const body = res.response.jsonBody as { html: string; htmlSha256: string; astNodeCount: number };
    expect(body.html).not.toContain("<script>");
    expect(body.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(body.html).toContain("&lt;script&gt;evil()&lt;/script&gt;");
    expect(body.html).toContain("&amp; Co");
    expect(body.htmlSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(body.astNodeCount).toBe(4);
  });

  it("5. supports both chromium and libreoffice renderers within < 900ms SLA", async () => {
    const { handler, keyA } = setupHarness();
    const chrom = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "rend-chrom", renderer: "chromium" }),
    });
    const lo = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "rend-lo", renderer: "libreoffice", pdfaProfile: "PDF/A-2b" }),
    });
    const chromJob = (chrom.response.jsonBody as { job: { renderer: string; result: { withinSla: boolean; renderLatencyMs: number } } }).job;
    const loJob = (lo.response.jsonBody as { job: { renderer: string; pdfaProfile: string; result: { withinSla: boolean } } }).job;
    expect(chromJob.renderer).toBe("chromium");
    expect(chromJob.result.withinSla).toBe(true);
    expect(chromJob.result.renderLatencyMs).toBeLessThan(900);
    expect(loJob.renderer).toBe("libreoffice");
    expect(loJob.pdfaProfile).toBe("PDF/A-2b");
    expect(loJob.result.withinSla).toBe(true);
  });

  it("6. replays identical idempotency key with 200 and rejects mutated payload with 409", async () => {
    const { handler, keyA } = setupHarness();
    const first = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "idem-replay-01" }),
    });
    expect(first.response.statusCode).toBe(201);

    const replay = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "idem-replay-01" }),
    });
    expect(replay.response.statusCode).toBe(200);
    expect((replay.response.jsonBody as { replayed: boolean }).replayed).toBe(true);

    const conflict = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "idem-replay-01", title: "Tampered Title" }),
    });
    expect(conflict.response.statusCode).toBe(409);
  });

  it("7. enforces optimistic locking on PATCH and returns 409 for stale version", async () => {
    const { handler, keyA } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "opt-lock-01" }),
    });
    const id = (createRes.response.jsonBody as { job: { id: string } }).job.id;

    const patchOk = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F24_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyA}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(patchOk.response.statusCode).toBe(200);
    expect((patchOk.response.jsonBody as { job: { version: number; status: string } }).job.version).toBe(2);

    const patchStale = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F24_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyA}` },
      body: { expectedVersion: 1, status: "failed" },
    });
    expect(patchStale.response.statusCode).toBe(409);
  });

  it("8. isolates tenants and returns 404 on cross-tenant IDOR read/update/delete", async () => {
    const { handler, keyA, keyB } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "idor-01" }),
    });
    const id = (createRes.response.jsonBody as { job: { id: string } }).job.id;

    const crossGet = await invokeRoute(handler, {
      method: "GET",
      path: `${F24_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyB}` },
    });
    expect(crossGet.response.statusCode).toBe(404);

    const crossPatch = await invokeRoute(handler, {
      method: "PATCH",
      path: `${F24_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyB}` },
      body: { expectedVersion: 1, status: "archived" },
    });
    expect(crossPatch.response.statusCode).toBe(404);

    const crossDel = await invokeRoute(handler, {
      method: "DELETE",
      path: `${F24_API_BASE}/${id}`,
      headers: { authorization: `Bearer ${keyB}` },
    });
    expect(crossDel.response.statusCode).toBe(404);
  });

  it("9. rejects spoofed x-tenant-id header with 403", async () => {
    const { handler, keyA } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "GET",
      path: `${F24_API_BASE}/health`,
      headers: {
        authorization: `Bearer ${keyA}`,
        "x-tenant-id": "tenant-beta",
      },
    });
    expect(res.response.statusCode).toBe(403);
  });

  it("10. enforces per-tenant token bucket rate limit with 429", async () => {
    const { handler, keyA } = setupHarness({ rateLimitCapacity: 1 });
    const first = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "rl-01" }),
    });
    expect(first.response.statusCode).toBe(201);

    const second = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "rl-02" }),
    });
    expect(second.response.statusCode).toBe(429);
  });

  it("11. returns SES-2 OWN01_PROVIDER_UNAVAILABLE envelope when renderer is degraded", async () => {
    const { handler, keyA } = setupHarness();
    const res = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "deg-01", simulateRendererDegraded: true }),
    });
    expect(res.response.statusCode).toBe(503);
    const body = res.response.jsonBody as { code: string; retryable: boolean; degraded_fallback_used: boolean };
    expect(body.code).toBe("OWN01_PROVIDER_UNAVAILABLE");
    expect(body.retryable).toBe(true);
    expect(body.degraded_fallback_used).toBe(true);
  });

  it("12. detects tampering in SHA-256 audit chain via /audit/verify", async () => {
    const { db, handler, keyA } = setupHarness();
    await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "aud-01" }),
    });
    const okAudit = await invokeRoute(handler, {
      method: "GET",
      path: `${F24_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(okAudit.response.statusCode).toBe(200);
    expect((okAudit.response.jsonBody as { valid: boolean }).valid).toBe(true);

    db.prepare(
      `UPDATE advance_grok_document_export_jobs_f24 SET audit_checksum = ? WHERE tenant_id = ?`,
    ).run("deadbeef".repeat(8), "tenant-alpha");

    const badAudit = await invokeRoute(handler, {
      method: "GET",
      path: `${F24_API_BASE}/audit/verify`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(badAudit.response.statusCode).toBe(200);
    expect((badAudit.response.jsonBody as { valid: boolean }).valid).toBe(false);
  });

  it("13. streams SSE lifecycle frames via GET /:id/stream", async () => {
    const { handler, keyA } = setupHarness();
    const createRes = await invokeRoute(handler, {
      method: "POST",
      path: F24_API_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "sse-01" }),
    });
    const id = (createRes.response.jsonBody as { job: { id: string } }).job.id;

    const streamRes = await invokeRoute(handler, {
      method: "GET",
      path: `${F24_API_BASE}/${id}/stream`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(streamRes.response.statusCode).toBe(200);
    expect(streamRes.response.headers["content-type"]).toContain("text/event-stream");
    expect(streamRes.response.body).toContain("event: queued");
    expect(streamRes.response.body).toContain("event: rendered");
    expect(streamRes.response.body).toContain("event: complete");
  });

  it("14. serves all endpoints via /api/v2/r15-f24 alias and healthz", async () => {
    const { handler, keyA } = setupHarness();
    const health = await invokeRoute(handler, {
      method: "GET",
      path: `${F24_ALIAS_BASE}/healthz`,
      headers: { authorization: `Bearer ${keyA}` },
    });
    expect(health.response.statusCode).toBe(200);
    expect((health.response.jsonBody as { featureId: string; status: string }).featureId).toBe(F24_FEATURE_ID);
    expect((health.response.jsonBody as { status: string }).status).toBe("ok");

    const createAlias = await invokeRoute(handler, {
      method: "POST",
      path: F24_ALIAS_BASE,
      headers: { authorization: `Bearer ${keyA}` },
      body: samplePayload({ idempotencyKey: "alias-01" }),
    });
    expect(createAlias.response.statusCode).toBe(201);
  });
});
