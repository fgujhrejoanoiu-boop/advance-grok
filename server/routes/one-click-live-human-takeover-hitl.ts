import type { DatabaseSync } from "node:sqlite";
import {
  CreateHitlSessionSchema,
  F04_ALIAS_BASE,
  F04_API_BASE,
  F04_FEATURE_ID,
  UpdateHitlHandoffSchema,
} from "../../core/one-click/one_click_live_human_takeover_hitl_schema.ts";
import { HitlTakeoverService } from "../../core/one-click/one_click_live_human_takeover_hitl_service.ts";
import { authenticateBatch1Route, getDefaultBatch1Db } from "../prod/batch1-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface HitlTakeoverRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
  rateLimitRefillPerSecond?: number;
  circuitFailureThreshold?: number;
  circuitWindowMs?: number;
  circuitCooldownMs?: number;
}

function matchSubpath(pathname: string): string | null {
  const normalized =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  for (const base of [F04_API_BASE, F04_ALIAS_BASE]) {
    if (normalized === base) {
      return "";
    }
    if (normalized.startsWith(`${base}/`)) {
      return normalized.slice(base.length);
    }
  }
  return null;
}

async function parseJsonBody(
  ctx: RouteContext,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body: unknown = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (error) {
    const status =
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      typeof (error as { status: unknown }).status === "number"
        ? (error as { status: number }).status
        : 400;
    const message = error instanceof Error ? error.message : "Invalid JSON body.";
    ctx.json(ctx.res, status, { error: message, code: "INVALID_BODY" });
    return { ok: false };
  }
}

export function createHitlTakeoverRoute(deps?: HitlTakeoverRouteDeps): RouteHandler {
  let cachedDb: DatabaseSync | null = deps?.db ?? null;
  let cachedService: HitlTakeoverService | null = null;

  function resolveRuntime(): { db: DatabaseSync; service: HitlTakeoverService } {
    if (cachedDb === null) {
      cachedDb = getDefaultBatch1Db();
    }
    if (cachedService === null) {
      cachedService = new HitlTakeoverService({
        db: cachedDb,
        env: deps?.env,
        rateLimitCapacity: deps?.rateLimitCapacity,
        rateLimitRefillPerSecond: deps?.rateLimitRefillPerSecond,
        circuitFailureThreshold: deps?.circuitFailureThreshold,
        circuitWindowMs: deps?.circuitWindowMs,
        circuitCooldownMs: deps?.circuitCooldownMs,
      });
    }
    return { db: cachedDb, service: cachedService };
  }

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subpath = matchSubpath(ctx.path);
    if (subpath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    if (subpath === "/health" && method === "GET") {
      const { db, service } = resolveRuntime();
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      ctx.json(ctx.res, 200, {
        ok: true,
        featureId: F04_FEATURE_ID,
        status: "healthy",
        circuitState: service.getCircuitState(),
        tenantId: auth.principal.tenantId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (subpath === "" && method === "GET") {
      const { db, service } = resolveRuntime();
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const rawLimit = ctx.url.searchParams.get("limit");
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
      const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
      const items = service.listSessions(auth.principal.tenantId, limit);

      ctx.json(ctx.res, 200, {
        featureId: F04_FEATURE_ID,
        tenantId: auth.principal.tenantId,
        count: items.length,
        items,
      });
      return;
    }

    if (subpath === "" && method === "POST") {
      const { db, service } = resolveRuntime();
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) return;

      const validated = CreateHitlSessionSchema.safeParse(parsedBody.body);
      if (!validated.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid HITL takeover request payload.",
          code: "VALIDATION_ERROR",
          issues: validated.error.issues,
        });
        return;
      }

      const outcome = service.createSession(
        auth.principal.tenantId,
        auth.principal.actorId,
        validated.data,
      );

      if (!outcome.ok) {
        if (outcome.status === 429 && outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(ctx.res, outcome.status, {
          error: outcome.error,
          code: outcome.code,
          ...(outcome.retryAfterSec !== undefined ? { retryAfterSec: outcome.retryAfterSec } : {}),
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        featureId: F04_FEATURE_ID,
        idempotentReplay: outcome.idempotentReplay,
        session: outcome.record,
        event: outcome.event,
      });
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subpath);
    if (idMatch && subpath !== "/health") {
      let id: string;
      try {
        id = decodeURIComponent(idMatch[1]);
      } catch {
        ctx.json(ctx.res, 400, {
          error: "Malformed session identifier in path.",
          code: "INVALID_PATH_PARAM",
        });
        return;
      }

      if (method === "GET") {
        const { db, service } = resolveRuntime();
        const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;

        const outcome = service.getSession(auth.principal.tenantId, id);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, { error: outcome.error, code: outcome.code });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F04_FEATURE_ID,
          session: outcome.record,
        });
        return;
      }

      if (method === "PATCH") {
        const { db, service } = resolveRuntime();
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        const parsedBody = await parseJsonBody(ctx);
        if (!parsedBody.ok) return;

        const validated = UpdateHitlHandoffSchema.safeParse(parsedBody.body);
        if (!validated.success) {
          ctx.json(ctx.res, 400, {
            error: "Invalid HITL handoff transition payload.",
            code: "VALIDATION_ERROR",
            issues: validated.error.issues,
          });
          return;
        }

        const outcome = service.transitionHandoff(
          auth.principal.tenantId,
          auth.principal.actorId,
          id,
          validated.data,
        );
        if (!outcome.ok) {
          if (outcome.status === 429 && outcome.retryAfterSec !== undefined) {
            ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
          }
          ctx.json(ctx.res, outcome.status, {
            error: outcome.error,
            code: outcome.code,
            ...(outcome.retryAfterSec !== undefined
              ? { retryAfterSec: outcome.retryAfterSec }
              : {}),
          });
          return;
        }

        ctx.json(ctx.res, 200, {
          featureId: F04_FEATURE_ID,
          session: outcome.record,
          event: outcome.event,
        });
        return;
      }

      if (method === "DELETE") {
        const { db, service } = resolveRuntime();
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        const outcome = service.deleteSession(auth.principal.tenantId, id);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, { error: outcome.error, code: outcome.code });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F04_FEATURE_ID,
          deleted: true,
          id: outcome.id,
        });
        return;
      }
    }

    return PASS;
  };
}

export const hitlTakeoverRoutes: RouteHandler = createHitlTakeoverRoute();
