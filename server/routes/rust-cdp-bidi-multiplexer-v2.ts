import type { DatabaseSync } from "node:sqlite";
import {
  CreateMultiplexerJobSchema,
  F01_ALIAS_BASE,
  F01_API_BASE,
  UpdateMultiplexerJobSchema,
} from "../../core/rust/rust_cdp_bidi_multiplexer_v2_schema.ts";
import { RustCdpBidiMultiplexerV2Service } from "../../core/rust/rust_cdp_bidi_multiplexer_v2_service.ts";
import {
  authenticateBatch1Route,
  getDefaultBatch1Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../prod/batch1-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function stripBase(pathname: string): string | null {
  for (const base of [F01_API_BASE, F01_ALIAS_BASE]) {
    if (pathname === base) return "";
    if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  }
  return null;
}

export function createRustCdpBidiMultiplexerV2Route(deps?: {
  db?: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}): RouteHandler {
  const getDb = () => deps?.db ?? getDefaultBatch1Db();
  const serviceCache = new WeakMap<DatabaseSync, RustCdpBidiMultiplexerV2Service>();

  const getService = (db: DatabaseSync): RustCdpBidiMultiplexerV2Service => {
    let svc = serviceCache.get(db);
    if (!svc) {
      svc = new RustCdpBidiMultiplexerV2Service(db, {
        breaker: deps?.breaker,
        limiter: deps?.limiter,
      });
      serviceCache.set(db, svc);
    }
    return svc;
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const suffix = stripBase(ctx.path);
    if (suffix === null) return PASS;

    const db = getDb();
    const service = getService(db);

    if (ctx.method === "GET" && suffix === "/health") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.health(auth.principal.tenantId));
      return;
    }

    if (ctx.method === "GET" && suffix === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { items: service.listJobs(auth.principal.tenantId) });
      return;
    }

    if (ctx.method === "POST" && suffix === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const body = await ctx.readBody(ctx.req);
      const parsed = CreateMultiplexerJobSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
        return;
      }
      const result = service.createJob(auth.principal.tenantId, parsed.data);
      if (!result.ok) {
        if (result.retryAfterSec) {
          ctx.res.setHeader("Retry-After", String(result.retryAfterSec));
        }
        ctx.json(ctx.res, result.status, { error: result.error, code: result.code });
        return;
      }
      ctx.json(ctx.res, result.status, result.data);
      return;
    }

    const streamMatch = /^\/([^/]+)\/stream$/.exec(suffix);
    if (ctx.method === "GET" && streamMatch) {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const stream = service.buildSseStream(auth.principal.tenantId, streamMatch[1]);
      if (stream === null) {
        ctx.json(ctx.res, 404, { error: "Job not found", code: "NOT_FOUND" });
        return;
      }
      ctx.res.statusCode = 200;
      ctx.res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      ctx.res.end(stream);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(suffix);
    if (idMatch) {
      const id = idMatch[1];
      if (ctx.method === "GET") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const job = service.getJob(auth.principal.tenantId, id);
        if (!job) {
          ctx.json(ctx.res, 404, { error: "Job not found", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, job);
        return;
      }

      if (ctx.method === "PATCH") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const body = await ctx.readBody(ctx.req);
        const parsed = UpdateMultiplexerJobSchema.safeParse(body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
          return;
        }
        const result = service.updateJob(auth.principal.tenantId, id, parsed.data);
        if (!result.ok) {
          ctx.json(ctx.res, result.status, { error: result.error, code: result.code });
          return;
        }
        ctx.json(ctx.res, 200, result.data);
        return;
      }

      if (ctx.method === "DELETE") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteJob(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { error: "Job not found", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id });
        return;
      }
    }

    return PASS;
  };
}

export const rustCdpBidiMultiplexerV2Routes: RouteHandler = createRustCdpBidiMultiplexerV2Route();
