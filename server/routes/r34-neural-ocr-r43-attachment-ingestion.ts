import type { DatabaseSync } from "node:sqlite";
import {
  CreateOcrJobSchema,
  F30_ALIAS_BASE,
  F30_API_BASE,
  UpdateOcrJobSchema,
} from "../../ingest/ocr/r34_neural_ocr_r43_attachment_ingestion_schema.ts";
import { NeuralOcrService } from "../../ingest/ocr/r34_neural_ocr_r43_attachment_ingestion_service.ts";
import {
  authenticateBatch6Route,
  getSharedBatch6Db,
  writeSseStream,
} from "../prod/batch6-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface NeuralOcrRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function extractSubPath(pathname: string): string | null {
  for (const base of [F30_API_BASE, F30_ALIAS_BASE]) {
    if (pathname === base || pathname === `${base}/`) {
      return "";
    }
    if (pathname.startsWith(`${base}/`)) {
      return pathname.slice(base.length + 1).replace(/\/+$/, "");
    }
  }
  return null;
}

async function readJsonBody(ctx: RouteContext): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    const raw = await ctx.readBody(ctx.req);
    if (!raw || raw.trim().length === 0) {
      return { ok: false };
    }
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

export function createNeuralOcrRoute(deps: NeuralOcrRouteDeps = {}): RouteHandler {
  let cachedService: NeuralOcrService | null = null;
  let cachedDb: DatabaseSync | null = null;

  const getRuntime = (): { db: DatabaseSync; service: NeuralOcrService } => {
    const db = deps.db ?? cachedDb ?? getSharedBatch6Db(deps.env);
    if (!cachedService || cachedDb !== db) {
      cachedDb = db;
      cachedService = new NeuralOcrService({
        db,
        rateLimitCapacity: deps.rateLimitCapacity,
      });
    }
    return { db, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subPath = extractSubPath(ctx.url.pathname);
    if (subPath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const { db, service } = getRuntime();

    // GET .../health or .../healthz
    if (method === "GET" && (subPath === "health" || subPath === "healthz")) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    // GET .../audit/verify
    if (method === "GET" && subPath === "audit/verify") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    // GET ... (cursor-paginated list)
    if (method === "GET" && subPath === "") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limitParam = ctx.url.searchParams.get("limit");
      const cursorParam = ctx.url.searchParams.get("cursor") ?? undefined;
      const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 20;
      const safeLimit = Number.isFinite(parsedLimit) ? parsedLimit : 20;
      ctx.json(ctx.res, 200, service.listJobs(auth.principal.tenantId, safeLimit, cursorParam));
      return;
    }

    // POST ... (run confidence-routed OCR & attachment ingestion job)
    if (method === "POST" && subPath === "") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const rawBody = await readJsonBody(ctx);
      if (!rawBody.ok) {
        ctx.json(ctx.res, 400, {
          code: "INVALID_JSON",
          error: "Request body must be valid non-empty JSON.",
        });
        return;
      }
      const parsed = CreateOcrJobSchema.safeParse(rawBody.data);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Request body failed schema validation.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.createJob(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        if (outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        ...outcome.record,
        replayed: outcome.replayed,
        cloudEvent: outcome.event,
      });
      return;
    }

    // GET .../:id/stream (SSE progress & result stream)
    const streamMatch = /^([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const id = decodeURIComponent(streamMatch[1] ?? "");
      const record = service.getJob(auth.principal.tenantId, id);
      if (!record) {
        ctx.json(ctx.res, 404, {
          code: "NOT_FOUND",
          error: `OCR job '${id}' not found.`,
        });
        return;
      }

      const frames = [
        {
          id: `${record.id}:0`,
          event: "job.accepted",
          data: {
            jobId: record.id,
            filename: record.filename,
            pageCount: record.pageCount,
            engineSelected: record.engineSelected,
          },
        },
        ...record.result.pages.map((page, index) => ({
          id: `${record.id}:${index + 1}`,
          event: "page.ocr_completed",
          data: {
            pageNumber: page.pageNumber,
            engine: page.engine,
            confidence: page.confidence,
            latencyMs: page.latencyMs,
            wordCount: page.words.length,
            tableCount: page.tables.length,
          },
        })),
        {
          id: `${record.id}:${record.result.pages.length + 1}`,
          event: "job.completed",
          data: {
            jobId: record.id,
            status: record.status,
            confidence: record.confidence,
            latencyPerPageMs: record.latencyPerPageMs,
            degradedFallbackUsed: record.degradedFallbackUsed,
          },
        },
      ];
      writeSseStream(ctx.res, frames);
      return;
    }

    // Single resource routes: .../:id
    if (subPath.length > 0 && !subPath.includes("/")) {
      const id = decodeURIComponent(subPath);

      if (method === "GET") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const record = service.getJob(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, {
            code: "NOT_FOUND",
            error: `OCR job '${id}' not found.`,
          });
          return;
        }
        ctx.json(ctx.res, 200, record);
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const rawBody = await readJsonBody(ctx);
        if (!rawBody.ok) {
          ctx.json(ctx.res, 400, {
            code: "INVALID_JSON",
            error: "Request body must be valid non-empty JSON.",
          });
          return;
        }
        const parsed = UpdateOcrJobSchema.safeParse(rawBody.data);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Request body failed schema validation.",
            issues: parsed.error.issues,
          });
          return;
        }
        const outcome = service.updateJobStatus(auth.principal.tenantId, id, parsed.data);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          ...outcome.record,
          cloudEvent: outcome.event,
        });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteJob(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, {
            code: "NOT_FOUND",
            error: `OCR job '${id}' not found.`,
          });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id });
        return;
      }
    }

    return PASS;
  };
}

export const neuralOcrRoutes: RouteHandler = createNeuralOcrRoute();
