import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch5Route,
  getSharedBatch5Db,
  writeSseStream,
} from "../prod/batch5-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";
import {
  CoalesceFetchSchema,
  CreatePerfBenchmarkSchema,
  F21_ALIAS_BASE,
  F21_API_BASE,
  F21_EVENT_TYPE,
  UpdatePerfBenchmarkSchema,
} from "../../core/perf/edge_caching_streaming_latency_optimization_schema.ts";
import { EdgePerfOptimizationService } from "../../core/perf/edge_caching_streaming_latency_optimization_service.ts";

function stripBase(pathname: string): string | null {
  for (const prefix of [F21_API_BASE, F21_ALIAS_BASE]) {
    if (pathname === prefix) {
      return "/";
    }
    if (pathname.startsWith(`${prefix}/`)) {
      return pathname.slice(prefix.length);
    }
  }
  return null;
}

export function createEdgePerfOptimizationRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  let service: EdgePerfOptimizationService | null = null;
  let boundDb: DatabaseSync | null = deps?.db ?? null;

  const ensureService = (): { db: DatabaseSync; svc: EdgePerfOptimizationService } => {
    const db = boundDb ?? getSharedBatch5Db(deps?.env);
    if (boundDb === null) {
      boundDb = db;
    }
    if (service === null) {
      service = new EdgePerfOptimizationService(db, {
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db, svc: service };
  };

  return async (ctx: RouteContext) => {
    const subPath = stripBase(ctx.url.pathname);
    if (subPath === null) {
      return PASS;
    }

    const { db, svc } = ensureService();
    const method = ctx.method.toUpperCase();

    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      ctx.json(ctx.res, 200, svc.healthSnapshot());
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      ctx.json(ctx.res, 200, svc.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    if (method === "POST" && subPath === "/coalesce") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      const body = JSON.parse((await ctx.readBody(ctx.req)) || "{}") as Record<string, unknown>;
      const parsed = CoalesceFetchSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid coalesce payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const res = await svc.runCoalescedFetch(auth.principal.tenantId, parsed.data);
      ctx.json(ctx.res, 200, res);
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      const limitRaw = ctx.url.searchParams.get("limit");
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 20;
      ctx.json(
        ctx.res,
        200,
        svc.listBenchmarks(auth.principal.tenantId, Number.isFinite(limit) ? limit : 20, cursor),
      );
      return;
    }

    if (method === "POST" && subPath === "/") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
      if (!auth.ok) {
        return;
      }
      const rawBody = JSON.parse((await ctx.readBody(ctx.req)) || "{}") as Record<string, unknown>;
      const headerIdem = ctx.req.headers["idempotency-key"];
      const merged = {
        ...rawBody,
        ...(typeof headerIdem === "string" && headerIdem.trim().length > 0
          ? { idempotencyKey: headerIdem.trim() }
          : {}),
      };
      const parsed = CreatePerfBenchmarkSchema.safeParse(merged);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid benchmark payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const res = svc.createBenchmark(auth.principal.tenantId, parsed.data);
      if (!res.ok) {
        ctx.json(ctx.res, res.status, { code: res.code, error: res.error });
        return;
      }
      ctx.json(ctx.res, res.status, res.data);
      return;
    }

    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      const bench = svc.getBenchmark(auth.principal.tenantId, streamMatch[1]!);
      if (!bench) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Benchmark run not found." });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${bench.id}:1`,
          event: F21_EVENT_TYPE,
          data: { phase: "cache_warmed", benchmarkId: bench.id, hitRatio: bench.cacheHitRatio },
        },
        {
          id: `${bench.id}:2`,
          event: F21_EVENT_TYPE,
          data: { phase: "completed", benchmarkId: bench.id, reductionPct: bench.reductionPct },
        },
      ]);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (!idMatch) {
      return PASS;
    }
    const benchId = idMatch[1]!;

    if (method === "GET") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      const bench = svc.getBenchmark(auth.principal.tenantId, benchId);
      if (!bench) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Benchmark run not found." });
        return;
      }
      ctx.json(ctx.res, 200, bench);
      return;
    }

    if (method === "PATCH") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
      if (!auth.ok) {
        return;
      }
      const body = JSON.parse((await ctx.readBody(ctx.req)) || "{}") as Record<string, unknown>;
      const parsed = UpdatePerfBenchmarkSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid benchmark update payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const res = svc.updateBenchmark(auth.principal.tenantId, benchId, parsed.data);
      if (!res.ok) {
        ctx.json(ctx.res, res.status, { code: res.code, error: res.error });
        return;
      }
      ctx.json(ctx.res, res.status, res.data);
      return;
    }

    if (method === "DELETE") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
      if (!auth.ok) {
        return;
      }
      const deleted = svc.deleteBenchmark(auth.principal.tenantId, benchId);
      if (!deleted) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Benchmark run not found." });
        return;
      }
      ctx.json(ctx.res, 200, { deleted: true, id: benchId });
      return;
    }

    return PASS;
  };
}

export const edgePerfOptimizationRoutes: RouteHandler = createEdgePerfOptimizationRoute();
