import type { DatabaseSync } from "node:sqlite";
import {
  CreatePerSitePolicySchema,
  CreateSiteRuleSchema,
  DispatchPolicyWebhookSchema,
  F07_ALIAS_BASE,
  F07_API_BASE,
  UpdatePerSitePolicySchema,
} from "../../core/per-site/per_site_rebac_action_policy_engine_schema.ts";
import { PerSitePolicyService } from "../../core/per-site/per_site_rebac_action_policy_engine_service.ts";
import {
  authenticateBatch2Route,
  getDefaultBatch2Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  writeSseStream,
} from "../prod/batch2-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function stripBase(pathname: string): string | null {
  for (const base of [F07_API_BASE, F07_ALIAS_BASE]) {
    if (pathname === base) return "";
    if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  }
  return null;
}

export function createPerSitePolicyRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}): RouteHandler {
  const getDb = () => deps?.db ?? getDefaultBatch2Db();
  const serviceCache = new WeakMap<DatabaseSync, PerSitePolicyService>();

  const getService = (db: DatabaseSync): PerSitePolicyService => {
    let svc = serviceCache.get(db);
    if (!svc) {
      svc = new PerSitePolicyService(db, {
        env: deps?.env,
        breaker: deps?.breaker,
        limiter: deps?.limiter,
      });
      serviceCache.set(db, svc);
    }
    return svc;
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const suffix = stripBase(ctx.path);
    if (suffix === null) return PASS;

    const db = getDb();
    const service = getService(db);

    if (ctx.method === "GET" && (suffix === "/health" || suffix === "/healthz")) {
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.health(auth.principal.tenantId));
      return;
    }

    if (ctx.method === "GET" && suffix === "/audit/verify") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    if (ctx.method === "GET" && suffix === "/rules") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { items: service.listSiteRules(auth.principal.tenantId) });
      return;
    }

    if (ctx.method === "POST" && suffix === "/rules") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const body = await ctx.readBody(ctx.req);
      const parsed = CreateSiteRuleSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
        return;
      }
      const result = service.upsertSiteRule(auth.principal.tenantId, parsed.data);
      if (!result.ok) {
        ctx.json(ctx.res, result.status, result.ses2Envelope ?? { error: result.error, code: result.code });
        return;
      }
      ctx.json(ctx.res, result.status, result.data);
      return;
    }

    const ruleDeleteMatch = /^\/rules\/([^/]+)$/.exec(suffix);
    if (ruleDeleteMatch && ctx.method === "DELETE") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const ruleId = ruleDeleteMatch[1];
      const deleted = service.deleteSiteRule(auth.principal.tenantId, ruleId);
      if (!deleted) {
        ctx.json(ctx.res, 404, { error: "Per-site rule not found", code: "NOT_FOUND" });
        return;
      }
      ctx.json(ctx.res, 200, { deleted: true, ruleId });
      return;
    }

    const dispatchMatch = /^\/([^/]+)\/dispatch$/.exec(suffix);
    if (dispatchMatch && ctx.method === "POST") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const policyId = dispatchMatch[1];
      const body = await ctx.readBody(ctx.req);
      const parsed = DispatchPolicyWebhookSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
        return;
      }
      const result = service.dispatchDelivery(auth.principal.tenantId, policyId, parsed.data);
      if (!result.ok) {
        ctx.json(
          ctx.res,
          result.status,
          result.ses2Envelope ?? { error: result.error, code: result.code },
        );
        return;
      }
      ctx.json(ctx.res, result.status, result.data);
      return;
    }

    const streamMatch = /^\/([^/]+)\/stream$/.exec(suffix);
    if (streamMatch && ctx.method === "GET") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const policyId = streamMatch[1];
      const frames = service.buildProgressFrames(auth.principal.tenantId, policyId);
      if (!frames) {
        ctx.json(ctx.res, 404, { error: "Per-site policy not found", code: "NOT_FOUND" });
        return;
      }
      writeSseStream(ctx.res, frames);
      return;
    }

    if (ctx.method === "GET" && suffix === "") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { items: service.listPolicies(auth.principal.tenantId) });
      return;
    }

    if (ctx.method === "POST" && suffix === "") {
      const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const body = await ctx.readBody(ctx.req);
      const parsed = CreatePerSitePolicySchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
        return;
      }
      const result = service.createPolicy(auth.principal.tenantId, parsed.data);
      if (!result.ok) {
        if (result.retryAfterSec) {
          ctx.res.setHeader("Retry-After", String(result.retryAfterSec));
        }
        ctx.json(
          ctx.res,
          result.status,
          result.ses2Envelope ?? { error: result.error, code: result.code },
        );
        return;
      }
      ctx.json(ctx.res, result.status, result.data);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(suffix);
    if (idMatch) {
      const id = idMatch[1];
      if (ctx.method === "GET") {
        const auth = authenticateBatch2Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const policy = service.getPolicy(auth.principal.tenantId, id);
        if (!policy) {
          ctx.json(ctx.res, 404, { error: "Per-site policy not found", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, policy);
        return;
      }

      if (ctx.method === "PATCH") {
        const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const body = await ctx.readBody(ctx.req);
        const parsed = UpdatePerSitePolicySchema.safeParse(body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, { error: "Validation failed", issues: parsed.error.issues });
          return;
        }
        const result = service.updatePolicy(auth.principal.tenantId, id, parsed.data);
        if (!result.ok) {
          ctx.json(
            ctx.res,
            result.status,
            result.ses2Envelope ?? { error: result.error, code: result.code },
          );
          return;
        }
        ctx.json(ctx.res, 200, result.data);
        return;
      }

      if (ctx.method === "DELETE") {
        const auth = authenticateBatch2Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deletePolicy(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { error: "Per-site policy not found", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id });
        return;
      }
    }

    return PASS;
  };
}

export const perSitePolicyRoutes: RouteHandler = createPerSitePolicyRoute();
