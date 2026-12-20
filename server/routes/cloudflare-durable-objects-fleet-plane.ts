import type { DatabaseSync } from "node:sqlite";
import {
  CreateFleetQuerySchema,
  F06_ALIAS_BASE,
  F06_API_BASE,
  UpdateFleetQuerySchema,
} from "../../core/cloudflare/cloudflare_durable_objects_fleet_plane_schema.ts";
import { CloudflareDurableObjectsFleetPlaneService } from "../../core/cloudflare/cloudflare_durable_objects_fleet_plane_service.ts";
import {
  authenticateBatch2Route,
  getDefaultBatch2Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  writeSseStream,
} from "../prod/batch2-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function stripBase(pathname: string): string | null {
  for (const base of [F06_API_BASE, F06_ALIAS_BASE]) {
    if (pathname === base) return "";
    if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  }
  return null;
}

export function createCloudflareFleetPlaneRoute(deps?: {
  db?: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}): RouteHandler {
  const getDb = () => deps?.db ?? getDefaultBatch2Db();
  const serviceCache = new WeakMap<DatabaseSync, CloudflareDurableObjectsFleetPlaneService>();

  const getService = (db: DatabaseSync): CloudflareDurableObjectsFleetPlaneService => {
    let svc = serviceCache.get(db);
    if (!svc) {
      svc = new CloudflareDurableObjectsFleetPlaneService(db, {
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

    if (ctx.method === "GET" && (suffix === "/health" || suffix === "/healthz")) {
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.health(auth.principal.tenantId));
      return;
    }

    if (ctx.method === "GET" && suffix === "/audit/verify") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    if (ctx.method === "GET" && suffix === "") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const limitParam = ctx.url.searchParams.get("limit");
      const limit = limitParam ? Number.parseInt(limitParam, 10) : undefined;
      const page = service.listQueriesPaginated(auth.principal.tenantId, {
        cursor,
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      ctx.json(ctx.res, 200, page);
      return;
    }

    if (ctx.method === "POST" && suffix === "") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const body = await ctx.readBody(ctx.req);
      const parsed = CreateFleetQuerySchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
        return;
      }
      const result = service.createQueryPlan(auth.principal.tenantId, parsed.data);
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
    if (streamMatch && ctx.method === "GET") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const frames = service.buildProgressFrames(auth.principal.tenantId, streamMatch[1]);
      if (!frames) {
        ctx.json(ctx.res, 404, { error: "Fleet query plan not found", code: "NOT_FOUND" });
        return;
      }
      writeSseStream(ctx.res, frames);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(suffix);
    if (idMatch) {
      const id = idMatch[1];
      if (ctx.method === "GET") {
        const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const item = service.getQuery(auth.principal.tenantId, id);
        if (!item) {
          ctx.json(ctx.res, 404, { error: "Fleet query plan not found", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, item);
        return;
      }
      if (ctx.method === "PATCH") {
        const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const body = await ctx.readBody(ctx.req);
        const parsed = UpdateFleetQuerySchema.safeParse(body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
          return;
        }
        const result = service.updateQuery(auth.principal.tenantId, id, parsed.data);
        if (!result.ok) {
          ctx.json(ctx.res, result.status, { error: result.error, code: result.code });
          return;
        }
        ctx.json(ctx.res, 200, result.data);
        return;
      }
      if (ctx.method === "DELETE") {
        const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteQuery(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { error: "Fleet query plan not found", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id });
        return;
      }
    }

    return PASS;
  };
}

export const cloudflareFleetPlaneRoutes: RouteHandler = createCloudflareFleetPlaneRoute();
