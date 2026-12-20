import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch3Route,
  getDefaultBatch3Db,
  SCHEMA_VERSION,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../prod/batch3-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";
import {
  CreateWorkflowBridgeSchema,
  F13_ALIAS_BASE,
  F13_API_BASE,
  F13_EVENT_TYPE,
  F13_FEATURE_ID,
  UpdateWorkflowBridgeSchema,
} from "../../workflows/bridge/r03_cloudevents_durable_workflow_bridge_schema.ts";
import {
  WorkflowBridgeService,
  WorkflowBridgeServiceError,
} from "../../workflows/bridge/r03_cloudevents_durable_workflow_bridge_service.ts";

export interface CloudEventsWorkflowBridgeRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}

function matchBasePath(pathname: string): string | null {
  if (pathname === F13_API_BASE || pathname.startsWith(`${F13_API_BASE}/`)) {
    return F13_API_BASE;
  }
  if (pathname === F13_ALIAS_BASE || pathname.startsWith(`${F13_ALIAS_BASE}/`)) {
    return F13_ALIAS_BASE;
  }
  return null;
}

function handleServiceError(ctx: RouteContext, error: unknown): void {
  if (error instanceof WorkflowBridgeServiceError) {
    if (error.status === 429 && error.retryAfterSec !== undefined) {
      ctx.res.setHeader("Retry-After", String(error.retryAfterSec));
    }
    ctx.json(ctx.res, error.status, {
      error: error.message,
      code: error.code,
      ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    });
    return;
  }

  const statusCandidate =
    typeof error === "object" && error !== null && "status" in error
      ? Number((error as { status?: unknown }).status)
      : 500;
  const status = Number.isInteger(statusCandidate) && statusCandidate >= 400 && statusCandidate < 600
    ? statusCandidate
    : 500;
  ctx.json(ctx.res, status, {
    error: error instanceof Error ? error.message : "Internal server error.",
    code: status === 500 ? "INTERNAL_ERROR" : "INVALID_REQUEST",
  });
}

export function createCloudEventsWorkflowBridgeRoute(
  deps?: CloudEventsWorkflowBridgeRouteDeps,
): RouteHandler {
  const breaker = deps?.breaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
  const limiter = deps?.limiter ?? new TenantTokenBucketLimiter(30, 10);

  let cachedService: WorkflowBridgeService | null = null;
  const resolveDb = (): DatabaseSync => deps?.db ?? getDefaultBatch3Db();
  const resolveService = (): WorkflowBridgeService => {
    if (cachedService === null) {
      cachedService = new WorkflowBridgeService({
        db: resolveDb(),
        env: deps?.env,
        breaker,
        limiter,
      });
    }
    return cachedService;
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const matchedBase = matchBasePath(ctx.path);
    if (matchedBase === null) {
      return PASS;
    }

    const subPath = ctx.path.slice(matchedBase.length);

    if (ctx.method === "GET" && subPath === "/health") {
      const db = resolveDb();
      const auth = authenticateBatch3Route(db, ctx, ["read"]);
      if (!auth.ok) return;

      const service = resolveService();
      ctx.json(ctx.res, 200, {
        status: "ok",
        featureId: F13_FEATURE_ID,
        eventType: F13_EVENT_TYPE,
        schemaVersion: SCHEMA_VERSION,
        tenantId: auth.principal.tenantId,
        circuitState: service.getCircuitState(),
        endpoints: [F13_API_BASE, F13_ALIAS_BASE],
      });
      return;
    }

    if (ctx.method === "GET" && (subPath === "" || subPath === "/")) {
      const db = resolveDb();
      const auth = authenticateBatch3Route(db, ctx, ["read"]);
      if (!auth.ok) return;

      try {
        const limitParam = ctx.url.searchParams.get("limit");
        const parsedLimit = limitParam !== null ? Number(limitParam) : 50;
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;
        const items = resolveService().list(auth.principal.tenantId, limit);
        ctx.json(ctx.res, 200, {
          featureId: F13_FEATURE_ID,
          tenantId: auth.principal.tenantId,
          count: items.length,
          items,
        });
      } catch (error) {
        handleServiceError(ctx, error);
      }
      return;
    }

    if (ctx.method === "POST" && (subPath === "" || subPath === "/")) {
      const db = resolveDb();
      const auth = authenticateBatch3Route(db, ctx, ["execute"]);
      if (!auth.ok) return;

      let rawBody: unknown;
      try {
        rawBody = await ctx.readBody(ctx.req);
      } catch (error) {
        handleServiceError(ctx, error);
        return;
      }

      const parsed = CreateWorkflowBridgeSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid request payload.",
          code: "VALIDATION_ERROR",
          details: parsed.error.issues,
        });
        return;
      }

      try {
        const outcome = resolveService().create(auth.principal.tenantId, parsed.data);
        ctx.json(ctx.res, outcome.idempotentReplay ? 200 : 201, {
          featureId: F13_FEATURE_ID,
          idempotentReplay: outcome.idempotentReplay,
          usageRecordId: outcome.usageRecordId,
          item: outcome.item,
        });
      } catch (error) {
        handleServiceError(ctx, error);
      }
      return;
    }

    if (subPath.startsWith("/")) {
      const rawId = subPath.slice(1);
      if (rawId.length > 0 && !rawId.includes("/")) {
        let id: string;
        try {
          id = decodeURIComponent(rawId);
        } catch {
          ctx.json(ctx.res, 400, {
            error: "Malformed workflow bridge identifier.",
            code: "INVALID_ID",
          });
          return;
        }

        if (ctx.method === "GET") {
          const db = resolveDb();
          const auth = authenticateBatch3Route(db, ctx, ["read"]);
          if (!auth.ok) return;

          try {
            const item = resolveService().getById(auth.principal.tenantId, id);
            ctx.json(ctx.res, 200, {
              featureId: F13_FEATURE_ID,
              item,
            });
          } catch (error) {
            handleServiceError(ctx, error);
          }
          return;
        }

        if (ctx.method === "PATCH") {
          const db = resolveDb();
          const auth = authenticateBatch3Route(db, ctx, ["execute"]);
          if (!auth.ok) return;

          let rawBody: unknown;
          try {
            rawBody = await ctx.readBody(ctx.req);
          } catch (error) {
            handleServiceError(ctx, error);
            return;
          }

          const parsed = UpdateWorkflowBridgeSchema.safeParse(rawBody);
          if (!parsed.success) {
            ctx.json(ctx.res, 400, {
              error: "Invalid update payload.",
              code: "VALIDATION_ERROR",
              details: parsed.error.issues,
            });
            return;
          }

          try {
            const outcome = resolveService().update(auth.principal.tenantId, id, parsed.data);
            ctx.json(ctx.res, 200, {
              featureId: F13_FEATURE_ID,
              usageRecordId: outcome.usageRecordId,
              item: outcome.item,
            });
          } catch (error) {
            handleServiceError(ctx, error);
          }
          return;
        }

        if (ctx.method === "DELETE") {
          const db = resolveDb();
          const auth = authenticateBatch3Route(db, ctx, ["execute"]);
          if (!auth.ok) return;

          try {
            const outcome = resolveService().delete(auth.principal.tenantId, id);
            ctx.json(ctx.res, 200, {
              featureId: F13_FEATURE_ID,
              ...outcome,
            });
          } catch (error) {
            handleServiceError(ctx, error);
          }
          return;
        }
      }
    }

    return PASS;
  };
}

export const cloudEventsWorkflowBridgeRoutes: RouteHandler = createCloudEventsWorkflowBridgeRoute();
