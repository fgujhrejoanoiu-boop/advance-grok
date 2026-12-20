import type { DatabaseSync } from "node:sqlite";
import {
  F09_ALIAS_BASE,
  F09_API_BASE,
} from "../../auth/rebac/r22_authzed_rebac_tenant_isolation_schema.ts";
import {
  RebacServiceError,
  RebacTenantIsolationService,
} from "../../auth/rebac/r22_authzed_rebac_tenant_isolation_service.ts";
import {
  authenticateBatch2Route,
  getDefaultBatch2Db,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch2-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface RebacTenantIsolationRouteDeps {
  db?: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}

const RESERVED_SINGLE_SEGMENTS = new Set(["health", "healthz", "tuples", "audit", "outbox"]);

function matchRebacSubpath(pathname: string): string | null {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  for (const base of [F09_API_BASE, F09_ALIAS_BASE]) {
    if (normalized === base) {
      return "";
    }
    if (normalized.startsWith(`${base}/`)) {
      return normalized.slice(base.length);
    }
  }
  return null;
}

function handleRouteError(ctx: RouteContext, err: unknown): void {
  if (err instanceof RebacServiceError) {
    if (err.retryAfterSec !== undefined) {
      ctx.res.setHeader("Retry-After", String(err.retryAfterSec));
    }
    ctx.json(ctx.res, err.status, {
      error: err.message,
      code: err.code,
      ...(err.retryAfterSec !== undefined ? { retryAfterSec: err.retryAfterSec } : {}),
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
    return;
  }

  if (err instanceof Error && "status" in err && typeof (err as { status?: unknown }).status === "number") {
    const status = (err as { status: number }).status;
    ctx.json(ctx.res, status, {
      error: err.message,
      code: status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_REQUEST_BODY",
    });
    return;
  }

  ctx.json(ctx.res, 500, {
    error: "Internal ReBAC tenant isolation error.",
    code: "INTERNAL_ERROR",
  });
}

export function createRebacTenantIsolationRoute(deps?: RebacTenantIsolationRouteDeps): RouteHandler {
  let cachedService: RebacTenantIsolationService | null = null;
  let cachedDb: DatabaseSync | null = null;

  const getRuntime = (): { db: DatabaseSync; service: RebacTenantIsolationService } => {
    if (cachedService === null || cachedDb === null) {
      cachedDb = deps?.db ?? getDefaultBatch2Db();
      cachedService = new RebacTenantIsolationService({
        db: cachedDb,
        breaker: deps?.breaker,
        limiter: deps?.limiter,
      });
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subpath = matchRebacSubpath(ctx.path);
    if (subpath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    if ((subpath === "/health" || subpath === "/healthz") && method === "GET") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      try {
        ctx.json(ctx.res, 200, service.health(auth.principal.tenantId));
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "/audit/verify" && method === "GET") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      try {
        ctx.json(ctx.res, 200, service.verifyAuditChain(auth.principal.tenantId));
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "/tuples" && method === "GET") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      try {
        ctx.json(ctx.res, 200, service.listTuples(auth.principal.tenantId));
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "/tuples" && method === "POST") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      try {
        const body: unknown = await ctx.readBody(ctx.req);
        const result = service.grantTuple(auth.principal.tenantId, body);
        ctx.json(ctx.res, 201, result);
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "/tuples" && method === "DELETE") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      try {
        const body: unknown = await ctx.readBody(ctx.req);
        const result = service.revokeTuple(auth.principal.tenantId, body);
        ctx.json(ctx.res, 200, result);
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "/tuples/check" && method === "POST") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      try {
        const body: unknown = await ctx.readBody(ctx.req);
        const result = service.checkGraphPermission(auth.principal.tenantId, body);
        ctx.json(ctx.res, 200, result);
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "/outbox/replay" && method === "POST") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      try {
        const result = service.replayOutbox(auth.principal.tenantId);
        ctx.json(ctx.res, 200, result);
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "" && method === "GET") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      try {
        const records = service.listChecks(auth.principal.tenantId);
        ctx.json(ctx.res, 200, { records });
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "" && method === "POST") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      try {
        const body: unknown = await ctx.readBody(ctx.req);
        const result = service.createCheck(auth.principal.tenantId, body);
        ctx.json(ctx.res, result.status, {
          replayed: result.replayed,
          record: result.record,
          event: result.event,
        });
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    const singleSegmentMatch = /^\/([^/]+)$/.exec(subpath);
    const rawSegment = singleSegmentMatch?.[1];
    if (rawSegment && !RESERVED_SINGLE_SEGMENTS.has(rawSegment)) {
      let recordId: string;
      try {
        recordId = decodeURIComponent(rawSegment);
      } catch {
        ctx.json(ctx.res, 400, {
          error: "Invalid ReBAC record identifier encoding.",
          code: "INVALID_RECORD_ID",
        });
        return;
      }

      if (method === "GET") {
        const { db, service } = getRuntime();
        const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        try {
          const record = service.getCheck(auth.principal.tenantId, recordId);
          ctx.json(ctx.res, 200, { record });
        } catch (err) {
          handleRouteError(ctx, err);
        }
        return;
      }

      if (method === "PATCH") {
        const { db, service } = getRuntime();
        const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        try {
          const body: unknown = await ctx.readBody(ctx.req);
          const result = service.updateCheck(auth.principal.tenantId, recordId, body);
          ctx.json(ctx.res, 200, {
            record: result.record,
            event: result.event,
          });
        } catch (err) {
          handleRouteError(ctx, err);
        }
        return;
      }

      if (method === "DELETE") {
        const { db, service } = getRuntime();
        const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        try {
          const result = service.deleteCheck(auth.principal.tenantId, recordId);
          ctx.json(ctx.res, 200, result);
        } catch (err) {
          handleRouteError(ctx, err);
        }
        return;
      }
    }

    return PASS;
  };
}

export const rebacTenantIsolationRoutes: RouteHandler = createRebacTenantIsolationRoute();
