import type { DatabaseSync } from "node:sqlite";
import {
  destructiveClickEvaluateRequestSchema,
  destructiveClickPatchRequestSchema,
  destructiveClickReceiptVerifySchema,
  F55_ALIAS_BASE,
  F55_API_BASE,
  F55_FEATURE_ID,
} from "../../security/destructive-guard/pre_action_destructive_click_guardrail_schema.ts";
import {
  GuardrailServiceError,
  PreActionDestructiveClickGuardrailService,
  type DestructiveClickGuardrailServiceOptions,
} from "../../security/destructive-guard/pre_action_destructive_click_guardrail_service.ts";
import {
  authenticateBatch11Route,
  buildSes2ErrorEnvelope,
  getSharedBatch11Db,
} from "../prod/batch11-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface DestructiveClickGuardrailRouteOptions
  extends DestructiveClickGuardrailServiceOptions {
  db?: DatabaseSync;
  service?: PreActionDestructiveClickGuardrailService;
}

function matchBasePath(pathname: string): string | null {
  if (pathname === F55_API_BASE || pathname.startsWith(`${F55_API_BASE}/`)) {
    return F55_API_BASE;
  }
  if (pathname === F55_ALIAS_BASE || pathname.startsWith(`${F55_ALIAS_BASE}/`)) {
    return F55_ALIAS_BASE;
  }
  return null;
}

export function createDestructiveClickGuardrailRoute(
  options: DestructiveClickGuardrailRouteOptions = {},
): RouteHandler {
  let cachedDb: DatabaseSync | null = options.db ?? null;
  let cachedService: PreActionDestructiveClickGuardrailService | null = options.service ?? null;

  const ensureService = (): {
    db: DatabaseSync;
    service: PreActionDestructiveClickGuardrailService;
  } => {
    if (!cachedDb) {
      cachedDb = getSharedBatch11Db();
    }
    if (!cachedService) {
      cachedService = new PreActionDestructiveClickGuardrailService(cachedDb, options);
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext) => {
    const matchedBase = matchBasePath(ctx.path);
    if (!matchedBase) {
      return PASS;
    }

    const subPath = ctx.path.slice(matchedBase.length) || "/";
    const method = ctx.method.toUpperCase();
    const { db, service } = ensureService();

    if (method === "GET" && subPath === "/health") {
      ctx.json(ctx.res, 200, {
        feature_id: F55_FEATURE_ID,
        status: "ok",
        api_base: F55_API_BASE,
        alias_base: F55_ALIAS_BASE,
        recent_spans: service.recentSpans(5),
      });
      return;
    }

    try {
      if (method === "POST" && (subPath === "/" || subPath === "/evaluate")) {
        const auth = authenticateBatch11Route(db, ctx, ["r15:write"]);
        if (!auth.ok) {
          return;
        }
        const rawBody = await ctx.readBody(ctx.req);
        const parsed = destructiveClickEvaluateRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 
            400,
            buildSes2ErrorEnvelope(
              "VALIDATION_ERROR",
              parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
              { retryable: false, degradedFallbackUsed: false },
            ),
          );
          return;
        }
        const result = await service.evaluateClick(auth.principal.tenantId, parsed.data);
        ctx.json(ctx.res, 200, result);
        return;
      }

      if (method === "POST" && subPath === "/receipt/verify") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) {
          return;
        }
        const rawBody = await ctx.readBody(ctx.req);
        const parsed = destructiveClickReceiptVerifySchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 
            400,
            buildSes2ErrorEnvelope(
              "VALIDATION_ERROR",
              parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
              { retryable: false, degradedFallbackUsed: false },
            ),
          );
          return;
        }
        const verified = service.verifyReceipt(
          auth.principal.tenantId,
          parsed.data.id,
          parsed.data.guardrail_receipt_hmac,
        );
        ctx.json(ctx.res, 200, verified);
        return;
      }

      if (method === "GET" && subPath === "/audit/verify") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) {
          return;
        }
        const verification = service.verifyAuditChain(auth.principal.tenantId);
        ctx.json(ctx.res, verification.valid ? 200 : 409, verification);
        return;
      }

      if (method === "GET" && subPath === "/") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) {
          return;
        }
        const limitParam = ctx.url.searchParams.get("limit");
        const limit = limitParam ? Number.parseInt(limitParam, 10) : 50;
        const items = service.listByTenant(
          auth.principal.tenantId,
          Number.isFinite(limit) ? limit : 50,
        );
        ctx.json(ctx.res, 200, { items, count: items.length });
        return;
      }

      const idMatch = /^\/([^/]+)$/.exec(subPath);
      if (idMatch) {
        const recordId = decodeURIComponent(idMatch[1]);
        if (method === "GET") {
          const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
          if (!auth.ok) {
            return;
          }
          const record = service.getById(auth.principal.tenantId, recordId);
          if (!record) {
            ctx.json(ctx.res, 
              404,
              buildSes2ErrorEnvelope(
                "NOT_FOUND",
                `Guardrail decision ${recordId} not found for tenant.`,
                { retryable: false, degradedFallbackUsed: false },
              ),
            );
            return;
          }
          ctx.json(ctx.res, 200, record);
          return;
        }

        if (method === "PATCH") {
          const auth = authenticateBatch11Route(db, ctx, ["r15:write"]);
          if (!auth.ok) {
            return;
          }
          const rawBody = await ctx.readBody(ctx.req);
          const parsed = destructiveClickPatchRequestSchema.safeParse(rawBody);
          if (!parsed.success) {
            ctx.json(ctx.res, 
              400,
              buildSes2ErrorEnvelope(
                "VALIDATION_ERROR",
                parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
                { retryable: false, degradedFallbackUsed: false },
              ),
            );
            return;
          }
          const updated = service.patchDecision(auth.principal.tenantId, recordId, parsed.data);
          ctx.json(ctx.res, 200, updated);
          return;
        }
      }

      ctx.json(ctx.res, 
        404,
        buildSes2ErrorEnvelope("ROUTE_NOT_FOUND", `No handler for ${method} ${ctx.path}.`, {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      );
      return;
    } catch (err) {
      if (err instanceof GuardrailServiceError) {
        ctx.json(ctx.res, err.statusCode, err.envelope);
        return;
      }
      const message = err instanceof Error ? err.message : "Unexpected error";
      ctx.json(ctx.res, 
        500,
        buildSes2ErrorEnvelope("INTERNAL_ERROR", message, {
          retryable: true,
          degradedFallbackUsed: false,
        }),
      );
      return;
    }
  };
}

export const destructiveClickGuardrailRoutes: RouteHandler =
  createDestructiveClickGuardrailRoute();
