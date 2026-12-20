import type { DatabaseSync } from "node:sqlite";
import {
  CreateSelectorPolicySchema,
  F05_ALIAS_BASE,
  F05_API_BASE,
  F05_FEATURE_ID,
  UpdateSelectorPolicySchema,
  VerifyChainQuerySchema,
} from "../../core/self-healing/self_healing_selector_recorder_schema.ts";
import {
  SelfHealingSelectorService,
} from "../../core/self-healing/self_healing_selector_recorder_service.ts";
import {
  authenticateBatch1Route,
  getDefaultBatch1Db,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch1-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface SelfHealingSelectorRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimiter?: TenantTokenBucketLimiter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
}

function normalizePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

function extractSubpath(pathname: string): string | null {
  const normalized = normalizePath(pathname);
  for (const base of [F05_API_BASE, F05_ALIAS_BASE]) {
    if (normalized === base) {
      return "";
    }
    if (normalized.startsWith(`${base}/`)) {
      return normalized.slice(base.length);
    }
  }
  return null;
}

function extractSingleSegmentId(subpath: string): string | null {
  if (!subpath.startsWith("/")) {
    return null;
  }
  const rest = subpath.slice(1);
  if (rest.length === 0 || rest.includes("/")) {
    return null;
  }
  return decodeURIComponent(rest);
}

async function readJsonBodySafe(
  ctx: RouteContext,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body: unknown = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err) {
    const status =
      typeof err === "object" &&
      err !== null &&
      "status" in err &&
      typeof (err as { status: unknown }).status === "number"
        ? (err as { status: number }).status
        : 400;
    const message = err instanceof Error ? err.message : "Invalid request body.";
    ctx.json(ctx.res, status, {
      error: message,
      code: status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON",
    });
    return { ok: false };
  }
}

export function createSelfHealingSelectorRoute(
  deps: SelfHealingSelectorRouteDeps = {},
): RouteHandler {
  let cachedService: SelfHealingSelectorService | null = null;

  const resolveRuntime = (): { db: DatabaseSync; service: SelfHealingSelectorService } => {
    const db = deps.db ?? getDefaultBatch1Db();
    if (cachedService === null) {
      cachedService = new SelfHealingSelectorService(db, {
        env: deps.env,
        rateLimiter: deps.rateLimiter,
        circuitBreaker: deps.circuitBreaker,
      });
    }
    return { db, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subpath = extractSubpath(ctx.path);
    if (subpath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const { db, service } = resolveRuntime();

    if (method === "GET" && subpath === "/health") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    if (method === "GET" && subpath === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limitParam = ctx.url.searchParams.get("limit");
      const parsedLimit = limitParam ? Number(limitParam) : 100;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100;
      const items = service.listPolicies(auth.principal.tenantId, limit);
      ctx.json(ctx.res, 200, {
        featureId: F05_FEATURE_ID,
        count: items.length,
        items,
      });
      return;
    }

    if (method === "POST" && subpath === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const bodyResult = await readJsonBodySafe(ctx);
      if (!bodyResult.ok) return;

      const parsed = CreateSelectorPolicySchema.safeParse(bodyResult.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid selector policy payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.recordPolicy(auth.principal, parsed.data);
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
        featureId: F05_FEATURE_ID,
        idempotentReplay: outcome.idempotentReplay,
        record: outcome.record,
        event: outcome.event,
      });
      return;
    }

    if (method === "POST" && subpath === "/verify-chain") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const queryRaw = ctx.url.searchParams.get("limit");
      const parsedQuery = VerifyChainQuerySchema.safeParse(
        queryRaw !== null ? { limit: queryRaw } : {},
      );
      if (!parsedQuery.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid verify-chain query parameters.",
          code: "VALIDATION_ERROR",
          issues: parsedQuery.error.issues,
        });
        return;
      }

      const report = service.verifyAuditChain(auth.principal.tenantId, parsedQuery.data.limit);
      ctx.json(ctx.res, 200, {
        featureId: F05_FEATURE_ID,
        tenantId: auth.principal.tenantId,
        ...report,
      });
      return;
    }

    const id = extractSingleSegmentId(subpath);
    if (id !== null && id !== "health" && id !== "verify-chain") {
      if (method === "GET") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const record = service.getPolicy(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, {
            error: "Selector policy not found.",
            code: "NOT_FOUND",
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F05_FEATURE_ID,
          record,
        });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        const bodyResult = await readJsonBodySafe(ctx);
        if (!bodyResult.ok) return;

        const parsed = UpdateSelectorPolicySchema.safeParse(bodyResult.body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Invalid selector policy update payload.",
            code: "VALIDATION_ERROR",
            issues: parsed.error.issues,
          });
          return;
        }

        const outcome = service.updatePolicy(auth.principal, id, parsed.data);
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

        ctx.json(ctx.res, outcome.status, {
          featureId: F05_FEATURE_ID,
          record: outcome.record,
          event: outcome.event,
        });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deletePolicy(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, {
            error: "Selector policy not found.",
            code: "NOT_FOUND",
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F05_FEATURE_ID,
          deleted: true,
          id,
        });
        return;
      }
    }

    return PASS;
  };
}

export const selfHealingSelectorRoutes: RouteHandler = createSelfHealingSelectorRoute();
