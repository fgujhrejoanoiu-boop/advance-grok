import type { DatabaseSync } from "node:sqlite";
import {
  F03_ALIAS_BASE,
  F03_API_BASE,
} from "../../core/zero-knowledge/zero_knowledge_bot_login_2fa_vault_schema.ts";
import {
  VaultServiceError,
  ZeroKnowledgeVaultService,
} from "../../core/zero-knowledge/zero_knowledge_bot_login_2fa_vault_service.ts";
import {
  authenticateBatch1Route,
  getDefaultBatch1Db,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch1-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface ZeroKnowledgeVaultRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  rateLimiter?: TenantTokenBucketLimiter;
}

function matchVaultSubpath(pathname: string): string | null {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  for (const base of [F03_API_BASE, F03_ALIAS_BASE]) {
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
  if (err instanceof VaultServiceError) {
    if (err.retryAfterSec !== undefined) {
      ctx.res.setHeader("Retry-After", String(err.retryAfterSec));
    }
    ctx.json(ctx.res, err.status, {
      error: err.message,
      code: err.code,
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
    error: "Internal vault error.",
    code: "INTERNAL_ERROR",
  });
}

export function createZeroKnowledgeVaultRoute(deps?: ZeroKnowledgeVaultRouteDeps): RouteHandler {
  let cachedService: ZeroKnowledgeVaultService | null = null;
  let cachedDb: DatabaseSync | null = null;

  const getRuntime = (): { db: DatabaseSync; service: ZeroKnowledgeVaultService } => {
    if (cachedService === null || cachedDb === null) {
      cachedDb = deps?.db ?? getDefaultBatch1Db();
      cachedService = new ZeroKnowledgeVaultService({
        db: cachedDb,
        env: deps?.env,
        circuitBreaker: deps?.circuitBreaker,
        rateLimiter: deps?.rateLimiter,
      });
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subpath = matchVaultSubpath(ctx.path);
    if (subpath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    if (subpath === "/health" && method === "GET") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      try {
        ctx.json(ctx.res, 200, service.health(auth.principal.tenantId));
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "" && method === "GET") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      try {
        const entries = service.listEntries(auth.principal.tenantId);
        ctx.json(ctx.res, 200, { entries });
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "" && method === "POST") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      try {
        const body: unknown = await ctx.readBody(ctx.req);
        const result = service.createEntry(auth.principal.tenantId, body);
        ctx.json(ctx.res, result.status, {
          replayed: result.replayed,
          entry: result.entry,
          event: result.event,
        });
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    if (subpath === "/totp" && method === "POST") {
      const { db, service } = getRuntime();
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      try {
        const body: unknown = await ctx.readBody(ctx.req);
        const result = service.generateTotp(auth.principal.tenantId, body);
        ctx.json(ctx.res, 200, result);
      } catch (err) {
        handleRouteError(ctx, err);
      }
      return;
    }

    const singleSegmentMatch = /^\/([^/]+)$/.exec(subpath);
    const rawSegment = singleSegmentMatch?.[1];
    if (rawSegment && rawSegment !== "health" && rawSegment !== "totp") {
      let entryId: string;
      try {
        entryId = decodeURIComponent(rawSegment);
      } catch {
        ctx.json(ctx.res, 400, { error: "Invalid entry identifier encoding.", code: "INVALID_ENTRY_ID" });
        return;
      }

      if (method === "GET") {
        const { db, service } = getRuntime();
        const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        try {
          const entry = service.getEntry(auth.principal.tenantId, entryId);
          ctx.json(ctx.res, 200, { entry });
        } catch (err) {
          handleRouteError(ctx, err);
        }
        return;
      }

      if (method === "PATCH") {
        const { db, service } = getRuntime();
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        try {
          const body: unknown = await ctx.readBody(ctx.req);
          const result = service.updateEntry(auth.principal.tenantId, entryId, body);
          ctx.json(ctx.res, 200, result);
        } catch (err) {
          handleRouteError(ctx, err);
        }
        return;
      }

      if (method === "DELETE") {
        const { db, service } = getRuntime();
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        try {
          const result = service.deleteEntry(auth.principal.tenantId, entryId);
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

export const zeroKnowledgeVaultRoutes: RouteHandler = createZeroKnowledgeVaultRoute();
