import type { DatabaseSync } from "node:sqlite";
import {
  F12_ALIAS_BASE,
  F12_API_BASE,
  F12_FEATURE_ID,
} from "../../core/mcp/typed_mcp_server_tool_schema_contract_schema.ts";
import { McpToolContractService } from "../../core/mcp/typed_mcp_server_tool_schema_contract_service.ts";
import {
  authenticateBatch3Route,
  getDefaultBatch3Db,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch3-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface TypedMcpContractRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}

function matchSubpath(pathname: string): string | null {
  for (const base of [F12_API_BASE, F12_ALIAS_BASE]) {
    if (pathname === base) return "";
    if (pathname.startsWith(`${base}/`)) {
      return pathname.slice(base.length + 1);
    }
  }
  return null;
}

function parseSingleId(subpath: string): string | null {
  if (subpath.length === 0 || subpath === "health" || subpath.includes("/")) {
    return null;
  }
  try {
    return decodeURIComponent(subpath);
  } catch {
    return subpath;
  }
}

function sendServiceError(
  ctx: RouteContext,
  err: {
    status: number;
    code: string;
    error: string;
    retryAfterSec?: number;
    details?: unknown;
  },
): void {
  if (err.status === 429 && err.retryAfterSec !== undefined) {
    ctx.res.setHeader("Retry-After", String(err.retryAfterSec));
  }
  ctx.json(ctx.res, err.status, {
    featureId: F12_FEATURE_ID,
    error: err.error,
    code: err.code,
    ...(err.details !== undefined ? { details: err.details } : {}),
  });
}

export function createTypedMcpContractRoute(deps?: TypedMcpContractRouteDeps): RouteHandler {
  let cachedDb: DatabaseSync | null = deps?.db ?? null;
  let cachedService: McpToolContractService | null = null;

  const resolveRuntime = (): { db: DatabaseSync; service: McpToolContractService } => {
    if (cachedDb === null) {
      cachedDb = getDefaultBatch3Db();
    }
    if (cachedService === null) {
      cachedService = new McpToolContractService({
        db: cachedDb,
        ...(deps?.env ? { env: deps.env } : {}),
        ...(deps?.breaker ? { breaker: deps.breaker } : {}),
        ...(deps?.limiter ? { limiter: deps.limiter } : {}),
      });
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subpath = matchSubpath(ctx.path);
    if (subpath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    if (subpath === "health" && method === "GET") {
      const { db, service } = resolveRuntime();
      const auth = authenticateBatch3Route(db, ctx, ["read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    if (subpath === "" && method === "GET") {
      const { db, service } = resolveRuntime();
      const auth = authenticateBatch3Route(db, ctx, ["read"]);
      if (!auth.ok) return;
      const limitParam = ctx.url.searchParams.get("limit");
      const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 100;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100;
      const result = service.listContracts(auth.principal.tenantId, limit);
      if (!result.ok) {
        sendServiceError(ctx, result);
        return;
      }
      ctx.json(ctx.res, 200, {
        featureId: F12_FEATURE_ID,
        tenantId: auth.principal.tenantId,
        count: result.items.length,
        items: result.items,
      });
      return;
    }

    if (subpath === "" && method === "POST") {
      const { db, service } = resolveRuntime();
      const auth = authenticateBatch3Route(db, ctx, ["write"]);
      if (!auth.ok) return;
      let body: unknown;
      try {
        body = await ctx.readBody(ctx.req);
      } catch (err) {
        const status =
          err instanceof Error && "status" in err && typeof err.status === "number"
            ? err.status
            : 400;
        ctx.json(ctx.res, status, {
          featureId: F12_FEATURE_ID,
          code: "INVALID_BODY",
          error: err instanceof Error ? err.message : "Invalid request body.",
        });
        return;
      }
      const result = service.createContract(auth.principal.tenantId, body);
      if (!result.ok) {
        sendServiceError(ctx, result);
        return;
      }
      ctx.json(ctx.res, result.status, {
        featureId: F12_FEATURE_ID,
        replayed: result.replayed,
        contract: result.contract,
        event: result.event,
      });
      return;
    }

    const id = parseSingleId(subpath);
    if (id !== null) {
      if (method === "GET") {
        const { db, service } = resolveRuntime();
        const auth = authenticateBatch3Route(db, ctx, ["read"]);
        if (!auth.ok) return;
        const result = service.getContract(auth.principal.tenantId, id);
        if (!result.ok) {
          sendServiceError(ctx, result);
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F12_FEATURE_ID,
          contract: result.contract,
        });
        return;
      }

      if (method === "PATCH") {
        const { db, service } = resolveRuntime();
        const auth = authenticateBatch3Route(db, ctx, ["write"]);
        if (!auth.ok) return;
        let body: unknown;
        try {
          body = await ctx.readBody(ctx.req);
        } catch (err) {
          const status =
            err instanceof Error && "status" in err && typeof err.status === "number"
              ? err.status
              : 400;
          ctx.json(ctx.res, status, {
            featureId: F12_FEATURE_ID,
            code: "INVALID_BODY",
            error: err instanceof Error ? err.message : "Invalid request body.",
          });
          return;
        }
        const result = service.updateContract(auth.principal.tenantId, id, body);
        if (!result.ok) {
          sendServiceError(ctx, result);
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F12_FEATURE_ID,
          contract: result.contract,
          event: result.event,
        });
        return;
      }

      if (method === "DELETE") {
        const { db, service } = resolveRuntime();
        const auth = authenticateBatch3Route(db, ctx, ["write"]);
        if (!auth.ok) return;
        const result = service.deleteContract(auth.principal.tenantId, id);
        if (!result.ok) {
          sendServiceError(ctx, result);
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F12_FEATURE_ID,
          deleted: true,
          id: result.deletedId,
        });
        return;
      }
    }

    return PASS;
  };
}

export const typedMcpContractRoutes: RouteHandler = createTypedMcpContractRoute();
