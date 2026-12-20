import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch3Route,
  getDefaultBatch3Db,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch3-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";
import {
  F14_ALIAS_BASE,
  F14_API_BASE,
  F14_FEATURE_ID,
} from "../../search/hybrid/r24_hybrid_lexical_vector_search_adapter_schema.ts";
import {
  HybridSearchAdapterService,
  type ServiceErrorOutcome,
} from "../../search/hybrid/r24_hybrid_lexical_vector_search_adapter_service.ts";

export interface HybridSearchRouteDeps {
  db?: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}

function extractSubPath(pathname: string): string | null {
  const bases = [F14_API_BASE, F14_ALIAS_BASE];
  for (const base of bases) {
    if (pathname === base || pathname === `${base}/`) {
      return "";
    }
    if (pathname.startsWith(`${base}/`)) {
      return pathname.slice(base.length);
    }
  }
  return null;
}

function sendServiceError(ctx: RouteContext, outcome: ServiceErrorOutcome): void {
  if (outcome.status === 429 && outcome.retryAfterSec !== undefined) {
    ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
  }
  ctx.json(ctx.res, outcome.status, {
    error: outcome.error,
    code: outcome.code,
    ...(outcome.retryAfterSec !== undefined ? { retryAfterSec: outcome.retryAfterSec } : {}),
    ...(outcome.currentVersion !== undefined ? { currentVersion: outcome.currentVersion } : {}),
    ...(outcome.details !== undefined ? { details: outcome.details } : {}),
  });
}

async function readJsonBodySafe(
  ctx: RouteContext,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body: unknown = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err: unknown) {
    const status =
      typeof err === "object" &&
      err !== null &&
      "status" in err &&
      typeof (err as { status?: unknown }).status === "number"
        ? (err as { status: number }).status
        : 400;
    const message = err instanceof Error ? err.message : "Invalid JSON body.";
    ctx.json(ctx.res, status, {
      error: message,
      code: status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON",
    });
    return { ok: false };
  }
}

export function createHybridSearchAdapterRoute(deps?: HybridSearchRouteDeps): RouteHandler {
  let cachedService: HybridSearchAdapterService | null = null;
  let cachedDb: DatabaseSync | null = deps?.db ?? null;

  const resolveDeps = (): { db: DatabaseSync; service: HybridSearchAdapterService } => {
    if (cachedDb === null) {
      cachedDb = getDefaultBatch3Db();
    }
    if (cachedService === null) {
      cachedService = new HybridSearchAdapterService({
        db: cachedDb,
        breaker: deps?.breaker,
        limiter: deps?.limiter,
      });
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subPath = extractSubPath(ctx.path);
    if (subPath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    if (subPath === "/health") {
      if (method !== "GET") {
        return PASS;
      }
      const { db, service } = resolveDeps();
      const auth = authenticateBatch3Route(db, ctx, ["read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.health());
      return;
    }

    if (subPath === "") {
      if (method === "GET") {
        const { db, service } = resolveDeps();
        const auth = authenticateBatch3Route(db, ctx, ["read"]);
        if (!auth.ok) return;
        const rawLimit = ctx.url.searchParams.get("limit");
        const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;
        const indexName = ctx.url.searchParams.get("indexName") ?? undefined;
        const outcome = service.listSearches(auth.principal.tenantId, limit, indexName);
        if (!outcome.ok) {
          sendServiceError(ctx, outcome);
          return;
        }
        ctx.json(ctx.res, outcome.status, {
          featureId: F14_FEATURE_ID,
          items: outcome.items,
          count: outcome.items.length,
        });
        return;
      }

      if (method === "POST") {
        const { db, service } = resolveDeps();
        const auth = authenticateBatch3Route(db, ctx, ["execute"]);
        if (!auth.ok) return;
        const parsedBody = await readJsonBodySafe(ctx);
        if (!parsedBody.ok) return;
        const outcome = service.createSearch(auth.principal.tenantId, parsedBody.body);
        if (!outcome.ok) {
          sendServiceError(ctx, outcome);
          return;
        }
        ctx.json(ctx.res, outcome.status, {
          featureId: F14_FEATURE_ID,
          replayed: outcome.replayed,
          record: outcome.record,
          event: outcome.event,
        });
        return;
      }

      return PASS;
    }

    const segments = subPath.slice(1).split("/").filter((seg) => seg.length > 0);
    if (segments.length !== 1) {
      return PASS;
    }

    const rawId = segments[0];
    if (!rawId) {
      return PASS;
    }

    let recordId: string;
    try {
      recordId = decodeURIComponent(rawId);
    } catch {
      ctx.json(ctx.res, 400, {
        error: "Malformed resource identifier.",
        code: "INVALID_ID",
      });
      return;
    }

    if (method === "GET") {
      const { db, service } = resolveDeps();
      const auth = authenticateBatch3Route(db, ctx, ["read"]);
      if (!auth.ok) return;
      const outcome = service.getSearch(auth.principal.tenantId, recordId);
      if (!outcome.ok) {
        sendServiceError(ctx, outcome);
        return;
      }
      ctx.json(ctx.res, outcome.status, {
        featureId: F14_FEATURE_ID,
        record: outcome.record,
      });
      return;
    }

    if (method === "PATCH") {
      const { db, service } = resolveDeps();
      const auth = authenticateBatch3Route(db, ctx, ["execute"]);
      if (!auth.ok) return;
      const parsedBody = await readJsonBodySafe(ctx);
      if (!parsedBody.ok) return;
      const outcome = service.updateSearch(
        auth.principal.tenantId,
        recordId,
        parsedBody.body,
      );
      if (!outcome.ok) {
        sendServiceError(ctx, outcome);
        return;
      }
      ctx.json(ctx.res, outcome.status, {
        featureId: F14_FEATURE_ID,
        record: outcome.record,
        event: outcome.event,
      });
      return;
    }

    if (method === "DELETE") {
      const { db, service } = resolveDeps();
      const auth = authenticateBatch3Route(db, ctx, ["execute"]);
      if (!auth.ok) return;
      const outcome = service.deleteSearch(auth.principal.tenantId, recordId);
      if (!outcome.ok) {
        sendServiceError(ctx, outcome);
        return;
      }
      ctx.json(ctx.res, outcome.status, {
        featureId: F14_FEATURE_ID,
        deleted: outcome.deleted,
        id: outcome.id,
      });
      return;
    }

    return PASS;
  };
}

export const hybridSearchAdapterRoutes: RouteHandler = createHybridSearchAdapterRoute();
