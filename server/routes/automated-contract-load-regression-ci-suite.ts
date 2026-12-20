import type { DatabaseSync } from "node:sqlite";
import {
  CreateCiSuiteRunSchema,
  F15_ALIAS_BASE,
  F15_API_BASE,
  UpdateCiSuiteRunSchema,
} from "../../ci/regression/automated_contract_load_regression_ci_suite_schema.ts";
import {
  AutomatedCiSuiteService,
  CiSuiteServiceError,
} from "../../ci/regression/automated_contract_load_regression_ci_suite_service.ts";
import {
  authenticateBatch3Route,
  getDefaultBatch3Db,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch3-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface AutomatedCiSuiteRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}

function matchCiSuitePath(pathname: string): { matched: false } | { matched: true; subPath: string } {
  for (const base of [F15_API_BASE, F15_ALIAS_BASE]) {
    if (pathname === base || pathname === `${base}/`) {
      return { matched: true, subPath: "" };
    }
    if (pathname.startsWith(`${base}/`)) {
      return { matched: true, subPath: pathname.slice(base.length + 1) };
    }
  }
  return { matched: false };
}

function sendServiceError(ctx: RouteContext, err: unknown): void {
  if (err instanceof CiSuiteServiceError) {
    if (err.status === 429 && err.retryAfterSec !== undefined) {
      ctx.res.setHeader("Retry-After", String(err.retryAfterSec));
    }
    ctx.json(ctx.res, err.status, {
      error: err.message,
      code: err.code,
    });
    return;
  }

  ctx.json(ctx.res, 500, {
    error: err instanceof Error ? err.message : "Internal server error.",
    code: "INTERNAL_ERROR",
  });
}

async function readJsonBody(ctx: RouteContext): Promise<{ ok: true; body: unknown } | { ok: false }> {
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
    ctx.json(ctx.res, status, {
      error: err instanceof Error ? err.message : "Invalid JSON request body.",
      code: status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON",
    });
    return { ok: false };
  }
}

export function createAutomatedCiSuiteRoute(deps?: AutomatedCiSuiteRouteDeps): RouteHandler {
  const db = deps?.db ?? getDefaultBatch3Db();
  const service = new AutomatedCiSuiteService({
    db,
    env: deps?.env,
    breaker: deps?.breaker,
    limiter: deps?.limiter,
  });

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const match = matchCiSuitePath(ctx.path);
    if (!match.matched) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const subPath = match.subPath;

    if (subPath === "health" && method === "GET") {
      try {
        ctx.json(ctx.res, 200, { ok: true, ...service.health() });
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    if (subPath === "" && method === "GET") {
      const auth = authenticateBatch3Route(db, ctx, ["ci:read"]);
      if (!auth.ok) return;

      try {
        const rawLimit = ctx.url.searchParams.get("limit");
        const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;
        const suiteName = ctx.url.searchParams.get("suiteName") ?? undefined;
        const result = service.listRuns(auth.principal.tenantId, limit, suiteName);
        ctx.json(ctx.res, 200, result);
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    if (subPath === "" && method === "POST") {
      const auth = authenticateBatch3Route(db, ctx, ["ci:write"]);
      if (!auth.ok) return;

      const bodyResult = await readJsonBody(ctx);
      if (!bodyResult.ok) return;

      const parsed = CreateCiSuiteRunSchema.safeParse(bodyResult.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Validation failed for CI suite run payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }

      try {
        const outcome = service.createRun(
          auth.principal.tenantId,
          auth.principal.actorId,
          parsed.data,
        );
        ctx.json(ctx.res, outcome.replayed ? 200 : 201, outcome);
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    if (subPath.length > 0 && !subPath.includes("/")) {
      const id = decodeURIComponent(subPath);

      if (method === "GET") {
        const auth = authenticateBatch3Route(db, ctx, ["ci:read"]);
        if (!auth.ok) return;

        try {
          const record = service.getRun(auth.principal.tenantId, id);
          ctx.json(ctx.res, 200, { record });
        } catch (err) {
          sendServiceError(ctx, err);
        }
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch3Route(db, ctx, ["ci:write"]);
        if (!auth.ok) return;

        const bodyResult = await readJsonBody(ctx);
        if (!bodyResult.ok) return;

        const parsed = UpdateCiSuiteRunSchema.safeParse(bodyResult.body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Validation failed for CI suite run update payload.",
            code: "VALIDATION_ERROR",
            issues: parsed.error.issues,
          });
          return;
        }

        try {
          const outcome = service.updateRun(
            auth.principal.tenantId,
            auth.principal.actorId,
            id,
            parsed.data,
          );
          ctx.json(ctx.res, 200, outcome);
        } catch (err) {
          sendServiceError(ctx, err);
        }
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch3Route(db, ctx, ["ci:write"]);
        if (!auth.ok) return;

        try {
          const outcome = service.deleteRun(auth.principal.tenantId, id);
          ctx.json(ctx.res, 200, outcome);
        } catch (err) {
          sendServiceError(ctx, err);
        }
        return;
      }
    }

    return PASS;
  };
}

let cachedDefaultRoute: RouteHandler | null = null;

export const automatedCiSuiteRoutes: RouteHandler = async (
  ctx: RouteContext,
): Promise<typeof PASS | void> => {
  if (cachedDefaultRoute === null) {
    cachedDefaultRoute = createAutomatedCiSuiteRoute();
  }
  return cachedDefaultRoute(ctx);
};
