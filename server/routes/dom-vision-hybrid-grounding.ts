import type { DatabaseSync } from "node:sqlite";
import {
  CreateGroundingRequestSchema,
  F02_ALIAS_BASE,
  F02_API_BASE,
  UpdateGroundingRequestSchema,
} from "../../core/dom/dom_vision_hybrid_grounding_schema.ts";
import { DomVisionHybridGroundingService } from "../../core/dom/dom_vision_hybrid_grounding_service.ts";
import {
  authenticateBatch1Route,
  getDefaultBatch1Db,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch1-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface DomVisionHybridGroundingRouteDeps {
  db?: DatabaseSync;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  rateLimiter?: TenantTokenBucketLimiter;
}

const ROUTE_PREFIXES = [F02_API_BASE, F02_ALIAS_BASE] as const;

function matchSubPath(pathname: string): string | null {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  for (const prefix of ROUTE_PREFIXES) {
    if (normalized === prefix) {
      return "";
    }
    if (normalized.startsWith(`${prefix}/`)) {
      return normalized.slice(prefix.length + 1);
    }
  }
  return null;
}

function getHttpErrorStatus(error: unknown): number {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = Number((error as { status: unknown }).status);
    if (status === 400 || status === 413) {
      return status;
    }
  }
  return 400;
}

export function createDomVisionHybridGroundingRoute(
  deps?: DomVisionHybridGroundingRouteDeps,
): RouteHandler {
  let cachedService: DomVisionHybridGroundingService | null = null;
  let cachedDb: DatabaseSync | null = null;

  const resolveRuntime = (): { db: DatabaseSync; service: DomVisionHybridGroundingService } => {
    const db = deps?.db ?? getDefaultBatch1Db();
    if (cachedService === null || cachedDb !== db) {
      cachedDb = db;
      cachedService = new DomVisionHybridGroundingService({
        db,
        circuitBreaker: deps?.circuitBreaker,
        rateLimiter: deps?.rateLimiter,
      });
    }
    return { db, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subPath = matchSubPath(ctx.path);
    if (subPath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const { db, service } = resolveRuntime();

    if (subPath === "health" && method === "GET") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    if (subPath === "" && method === "GET") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limitParam = ctx.url.searchParams.get("limit");
      const parsedLimit = limitParam !== null ? Number.parseInt(limitParam, 10) : 50;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;
      ctx.json(ctx.res, 200, service.list(auth.principal.tenantId, limit));
      return;
    }

    if (subPath === "" && method === "POST") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      let rawBody: unknown;
      try {
        rawBody = await ctx.readBody(ctx.req);
      } catch (error) {
        const status = getHttpErrorStatus(error);
        ctx.json(ctx.res, status, {
          error: error instanceof Error ? error.message : "Invalid request body.",
          code: status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON",
        });
        return;
      }

      const parsed = CreateGroundingRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Validation failed.",
          code: "VALIDATION_ERROR",
          details: parsed.error.flatten(),
        });
        return;
      }

      const outcome = service.executeGrounding(
        auth.principal.tenantId,
        auth.principal.actorId,
        parsed.data,
      );

      if (outcome.kind === "rate_limited") {
        ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: "Tenant rate limit exceeded.",
          code: "RATE_LIMIT_EXCEEDED",
          retryAfterSec: outcome.retryAfterSec,
        });
        return;
      }

      if (outcome.kind === "idempotency_conflict") {
        ctx.json(ctx.res, 409, {
          error: "Idempotency key already used with a different payload.",
          code: "IDEMPOTENCY_CONFLICT",
          existingId: outcome.existingId,
        });
        return;
      }

      if (outcome.kind === "replayed") {
        ctx.json(ctx.res, 200, {
          replayed: true,
          record: outcome.record,
          event: outcome.event,
        });
        return;
      }

      ctx.json(ctx.res, 201, {
        replayed: false,
        record: outcome.record,
        event: outcome.event,
        usageLedgerId: outcome.usageLedgerId,
        totalUsageUnits: outcome.totalUsageUnits,
      });
      return;
    }

    if (subPath.length > 0 && !subPath.includes("/") && subPath !== "health") {
      let id: string;
      try {
        id = decodeURIComponent(subPath);
      } catch {
        ctx.json(ctx.res, 400, { error: "Invalid resource identifier.", code: "INVALID_ID" });
        return;
      }

      if (method === "GET") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const record = service.getById(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, { error: "Grounding record not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, { record });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        let rawBody: unknown;
        try {
          rawBody = await ctx.readBody(ctx.req);
        } catch (error) {
          const status = getHttpErrorStatus(error);
          ctx.json(ctx.res, status, {
            error: error instanceof Error ? error.message : "Invalid request body.",
            code: status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON",
          });
          return;
        }

        const parsed = UpdateGroundingRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Validation failed.",
            code: "VALIDATION_ERROR",
            details: parsed.error.flatten(),
          });
          return;
        }

        const outcome = service.update(auth.principal.tenantId, id, parsed.data);
        if (outcome.kind === "not_found") {
          ctx.json(ctx.res, 404, { error: "Grounding record not found.", code: "NOT_FOUND" });
          return;
        }
        if (outcome.kind === "conflict") {
          ctx.json(ctx.res, 409, {
            error: "Optimistic locking version conflict.",
            code: "VERSION_CONFLICT",
            currentVersion: outcome.currentVersion,
          });
          return;
        }
        ctx.json(ctx.res, 200, { record: outcome.record });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const outcome = service.delete(auth.principal.tenantId, id);
        if (!outcome.deleted) {
          ctx.json(ctx.res, 404, { error: "Grounding record not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, {
          deleted: true,
          id,
          totalUsageUnits: outcome.totalUsageUnits,
        });
        return;
      }
    }

    return PASS;
  };
}

export const domVisionHybridGroundingRoutes: RouteHandler = createDomVisionHybridGroundingRoute();
