import type { DatabaseSync } from "node:sqlite";
import {
  F24_ALIAS_BASE,
  F24_API_BASE,
  F24_CONTRACT,
  F24_FEATURE_ID,
  CreatePdfExportJobSchema,
  PreviewPdfHtmlSchema,
  UpdatePdfExportJobSchema,
} from "../../export/pdf/r01_deterministic_pdf_branded_report_export_schema.ts";
import { PdfExportService } from "../../export/pdf/r01_deterministic_pdf_branded_report_export_service.ts";
import {
  authenticateBatch5Route,
  getSharedBatch5Db,
  writeSseStream,
} from "../prod/batch5-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function extractSubpath(pathname: string): string | null {
  if (pathname === F24_API_BASE || pathname === `${F24_API_BASE}/`) {
    return "";
  }
  if (pathname.startsWith(`${F24_API_BASE}/`)) {
    return pathname.slice(F24_API_BASE.length);
  }
  if (pathname === F24_ALIAS_BASE || pathname === `${F24_ALIAS_BASE}/`) {
    return "";
  }
  if (pathname.startsWith(`${F24_ALIAS_BASE}/`)) {
    return pathname.slice(F24_ALIAS_BASE.length);
  }
  return null;
}

async function parseJsonBody(ctx: RouteContext): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    const raw = await ctx.readBody(ctx.req);
    if (!raw || raw.trim().length === 0) {
      return { ok: false };
    }
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

export function createPdfExportRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  const db = deps?.db ?? getSharedBatch5Db(deps?.env);
  const service = new PdfExportService(db, {
    rateLimitCapacity: deps?.rateLimitCapacity,
  });

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subpath = extractSubpath(ctx.url.pathname);
    if (subpath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    // GET .../health and .../healthz
    if (method === "GET" && (subpath === "/health" || subpath === "/healthz")) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, {
        ...service.getHealth(),
        contract: F24_CONTRACT,
        tenantId: auth.principal.tenantId,
      });
      return;
    }

    // GET .../audit/verify
    if (method === "GET" && subpath === "/audit/verify") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const report = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, {
        featureId: F24_FEATURE_ID,
        tenantId: auth.principal.tenantId,
        ...report,
      });
      return;
    }

    // POST .../preview
    if (method === "POST" && subpath === "/preview") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const parsedJson = await parseJsonBody(ctx);
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, { error: "Invalid JSON body.", code: "INVALID_JSON" });
        return;
      }
      const parsed = PreviewPdfHtmlSchema.safeParse(parsedJson.value);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Validation failed.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }
      const preview = service.previewHtml(auth.principal.tenantId, parsed.data);
      ctx.json(ctx.res, 200, {
        featureId: F24_FEATURE_ID,
        contract: F24_CONTRACT,
        ...preview,
      });
      return;
    }

    // GET ... (cursor-paginated list)
    if (method === "GET" && subpath === "") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const cursor = ctx.url.searchParams.get("cursor");
      const limitRaw = ctx.url.searchParams.get("limit");
      const limitParsed = limitRaw ? Number.parseInt(limitRaw, 10) : 20;
      const limit = Number.isFinite(limitParsed) ? limitParsed : 20;
      const list = service.getRepository().listByTenant(auth.principal.tenantId, {
        cursor,
        limit,
      });
      ctx.json(ctx.res, 200, {
        featureId: F24_FEATURE_ID,
        contract: F24_CONTRACT,
        items: list.items,
        nextCursor: list.nextCursor,
      });
      return;
    }

    // POST ... (create & render PDF/A export job)
    if (method === "POST" && subpath === "") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const parsedJson = await parseJsonBody(ctx);
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, { error: "Invalid JSON body.", code: "INVALID_JSON" });
        return;
      }
      const parsed = CreatePdfExportJobSchema.safeParse(parsedJson.value);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Validation failed.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }
      const outcome = service.createAndRender(auth.principal.tenantId, parsed.data);
      if (outcome.kind === "rate_limited") {
        ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: outcome.error,
          code: outcome.code,
          retryAfterSec: outcome.retryAfterSec,
        });
        return;
      }
      if (outcome.kind === "idempotency_conflict") {
        ctx.json(ctx.res, 409, {
          error: outcome.error,
          code: outcome.code,
        });
        return;
      }
      if (outcome.kind === "provider_unavailable") {
        ctx.json(ctx.res, outcome.status, outcome.envelope);
        return;
      }
      ctx.json(ctx.res, outcome.kind === "created" ? 201 : 200, {
        featureId: F24_FEATURE_ID,
        contract: F24_CONTRACT,
        replayed: outcome.kind === "replayed",
        job: outcome.record,
        event: outcome.event,
      });
      return;
    }

    // GET .../:id/stream (SSE progress stream)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subpath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const id = decodeURIComponent(streamMatch[1] ?? "");
      const job = service.getRepository().findById(auth.principal.tenantId, id);
      if (!job) {
        ctx.json(ctx.res, 404, { error: "PDF export job not found.", code: "NOT_FOUND" });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${job.id}:1`,
          event: "queued",
          data: { id: job.id, renderer: job.renderer, pdfaProfile: job.pdfaProfile },
        },
        {
          id: `${job.id}:2`,
          event: "rendered",
          data: {
            id: job.id,
            status: job.status,
            artifactSha256: job.artifactSha256,
            renderLatencyMs: job.result.renderLatencyMs,
          },
        },
        {
          id: `${job.id}:3`,
          event: "complete",
          data: { id: job.id, status: job.status, version: job.version },
        },
      ]);
      return;
    }

    // /:id routes
    const idMatch = /^\/([^/]+)$/.exec(subpath);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1] ?? "");

      // GET .../:id
      if (method === "GET") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const job = service.getRepository().findById(auth.principal.tenantId, id);
        if (!job) {
          ctx.json(ctx.res, 404, { error: "PDF export job not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F24_FEATURE_ID,
          contract: F24_CONTRACT,
          job,
        });
        return;
      }

      // PATCH .../:id
      if (method === "PATCH") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const parsedJson = await parseJsonBody(ctx);
        if (!parsedJson.ok) {
          ctx.json(ctx.res, 400, { error: "Invalid JSON body.", code: "INVALID_JSON" });
          return;
        }
        const parsed = UpdatePdfExportJobSchema.safeParse(parsedJson.value);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Validation failed.",
            code: "VALIDATION_ERROR",
            issues: parsed.error.issues,
          });
          return;
        }
        const updated = service.updateStatus(
          auth.principal.tenantId,
          id,
          parsed.data.expectedVersion,
          parsed.data.status,
        );
        if (!updated.ok) {
          if (updated.reason === "not_found") {
            ctx.json(ctx.res, 404, { error: "PDF export job not found.", code: "NOT_FOUND" });
            return;
          }
          ctx.json(ctx.res, 409, {
            error: "Optimistic locking version conflict.",
            code: "VERSION_CONFLICT",
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F24_FEATURE_ID,
          contract: F24_CONTRACT,
          job: updated.record,
        });
        return;
      }

      // DELETE .../:id
      if (method === "DELETE") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteJob(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { error: "PDF export job not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F24_FEATURE_ID,
          deleted: true,
          id,
        });
        return;
      }
    }

    return PASS;
  };
}

export const pdfExportRoutes: RouteHandler = createPdfExportRoute();
