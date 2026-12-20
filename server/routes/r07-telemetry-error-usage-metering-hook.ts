import type { DatabaseSync } from "node:sqlite";
import {
  CreateTelemetryEventSchema,
  F11_ALIAS_BASE,
  F11_API_BASE,
  UpdateTelemetryEventSchema,
} from "../../observability/telemetry/r07_telemetry_error_usage_metering_hook_schema.ts";
import { TelemetryMeteringHookService } from "../../observability/telemetry/r07_telemetry_error_usage_metering_hook_service.ts";
import {
  authenticateBatch3Route,
  getDefaultBatch3Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../prod/batch3-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function stripBase(pathname: string): string | null {
  for (const base of [F11_API_BASE, F11_ALIAS_BASE]) {
    if (pathname === base) return "";
    if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  }
  return null;
}

export function createTelemetryMeteringHookRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}): RouteHandler {
  const getDb = () => deps?.db ?? getDefaultBatch3Db();
  const serviceCache = new WeakMap<DatabaseSync, TelemetryMeteringHookService>();

  const getService = (db: DatabaseSync): TelemetryMeteringHookService => {
    let svc = serviceCache.get(db);
    if (!svc) {
      svc = new TelemetryMeteringHookService(db, {
        breaker: deps?.breaker,
        limiter: deps?.limiter,
        env: deps?.env,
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
      const auth = authenticateBatch3Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.health(auth.principal.tenantId));
      return;
    }

    if (ctx.method === "GET" && suffix === "") {
      const auth = authenticateBatch3Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { items: service.listEvents(auth.principal.tenantId) });
      return;
    }

    if (ctx.method === "POST" && suffix === "") {
      const auth = authenticateBatch3Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const body = await ctx.readBody(ctx.req);
      const parsed = CreateTelemetryEventSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
        return;
      }
      const result = service.ingestTelemetry(auth.principal.tenantId, parsed.data);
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

    const idMatch = /^\/([^/]+)$/.exec(suffix);
    if (idMatch) {
      const id = idMatch[1];
      if (ctx.method === "GET") {
        const auth = authenticateBatch3Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const item = service.getEvent(auth.principal.tenantId, id);
        if (!item) {
          ctx.json(ctx.res, 404, { error: "Telemetry event not found", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, item);
        return;
      }
      if (ctx.method === "PATCH") {
        const auth = authenticateBatch3Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const body = await ctx.readBody(ctx.req);
        const parsed = UpdateTelemetryEventSchema.safeParse(body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
          return;
        }
        const result = service.updateEvent(auth.principal.tenantId, id, parsed.data);
        if (!result.ok) {
          ctx.json(ctx.res, result.status, { error: result.error, code: result.code });
          return;
        }
        ctx.json(ctx.res, 200, result.data);
        return;
      }
      if (ctx.method === "DELETE") {
        const auth = authenticateBatch3Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteEvent(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { error: "Telemetry event not found", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id });
        return;
      }
    }

    return PASS;
  };
}

export const telemetryMeteringHookRoutes: RouteHandler = createTelemetryMeteringHookRoute();
