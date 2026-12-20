import type { DatabaseSync } from "node:sqlite";
import {
  F10_ALIAS_BASE,
  F10_API_BASE,
} from "../../ai/router/r38_unified_ai_router_dlp_guardrails_schema.ts";
import {
  UnifiedAiRouterService,
  type ServiceOutcome,
} from "../../ai/router/r38_unified_ai_router_dlp_guardrails_service.ts";
import {
  authenticateBatch2Route,
  getDefaultBatch2Db,
  OtelSpanRingBuffer,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../prod/batch2-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface UnifiedAiRouterRouteDeps {
  db?: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
  spanBuffer?: OtelSpanRingBuffer;
}

const ROUTE_BASES = [F10_API_BASE, F10_ALIAS_BASE] as const;

function matchRouteSuffix(rawPath: string): string | null {
  const normalized = rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  for (const base of ROUTE_BASES) {
    if (normalized === base) {
      return "";
    }
    if (normalized.startsWith(`${base}/`)) {
      return normalized.slice(base.length);
    }
  }
  return null;
}

function parseSingleIdSegment(suffix: string): string | null {
  if (!suffix.startsWith("/")) return null;
  const raw = suffix.slice(1);
  if (raw.length === 0 || raw.includes("/")) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function authenticateAiRouter(
  db: DatabaseSync,
  ctx: RouteContext,
  mode: "read" | "write",
): { ok: true; principal: { tenantId: string; actorId: string } } | { ok: false } {
  const auth = authenticateBatch2Route(db, ctx, []);
  if (!auth.ok) {
    return { ok: false };
  }
  const perms = auth.principal.permissions;
  const hasPermission =
    mode === "read"
      ? perms.includes("r15:read") || perms.includes("ai_router:read") || perms.includes("*")
      : perms.includes("r15:write") || perms.includes("ai_router:write") || perms.includes("*");
  if (!hasPermission) {
    const required = mode === "read" ? "r15:read" : "r15:write";
    ctx.json(ctx.res, 403, {
      error: `Missing required permission (${required}).`,
      code: "FORBIDDEN_PERMISSION",
    });
    return { ok: false };
  }
  return { ok: true, principal: auth.principal };
}

function sendOutcome<T>(ctx: RouteContext, outcome: ServiceOutcome<T>): void {
  if (outcome.ok) {
    ctx.json(ctx.res, outcome.status, outcome.data);
    return;
  }
  if (outcome.status === 429 && outcome.retryAfterSec !== undefined) {
    ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
  }
  ctx.json(ctx.res, outcome.status, {
    error: outcome.error,
    code: outcome.code,
    ...(outcome.details !== undefined ? { details: outcome.details } : {}),
  });
}

async function safeReadJsonBody(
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
      typeof (err as { status: unknown }).status === "number"
        ? (err as { status: number }).status
        : 400;
    const message = err instanceof Error ? err.message : "Invalid JSON body.";
    ctx.json(ctx.res, status, { error: message, code: "INVALID_BODY" });
    return { ok: false };
  }
}

export function createUnifiedAiRouterRoute(deps?: UnifiedAiRouterRouteDeps): RouteHandler {
  const breaker = deps?.breaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
  const limiter = deps?.limiter ?? new TenantTokenBucketLimiter(30, 10);
  const spanBuffer = deps?.spanBuffer ?? new OtelSpanRingBuffer(1_000);

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const suffix = matchRouteSuffix(ctx.path);
    if (suffix === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const db = deps?.db ?? getDefaultBatch2Db();
    const service = new UnifiedAiRouterService({ db, breaker, limiter, spanBuffer });

    if (suffix === "/health" || suffix === "/healthz") {
      if (method !== "GET") return PASS;
      const auth = authenticateAiRouter(db, ctx, "read");
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    if (suffix === "/audit/verify") {
      if (method !== "GET") return PASS;
      const auth = authenticateAiRouter(db, ctx, "read");
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    if (suffix === "/v1/chat/completions") {
      if (method !== "POST") return PASS;
      const auth = authenticateAiRouter(db, ctx, "write");
      if (!auth.ok) return;
      const bodyResult = await safeReadJsonBody(ctx);
      if (!bodyResult.ok) return;
      const outcome = service.createChatCompletion(
        auth.principal.tenantId,
        auth.principal.actorId,
        bodyResult.body,
      );
      if (outcome.ok) {
        ctx.res.setHeader("x-r38-selected-model", outcome.data.model);
        ctx.res.setHeader("x-r38-dlp-redactions", String(outcome.data.x_r38.dlpRedactions));
      }
      sendOutcome(ctx, outcome);
      return;
    }

    if (suffix === "") {
      if (method === "GET") {
        const auth = authenticateAiRouter(db, ctx, "read");
        if (!auth.ok) return;
        const limitRaw = ctx.url.searchParams.get("limit");
        const limitParsed = limitRaw !== null ? Number.parseInt(limitRaw, 10) : 50;
        const limit = Number.isFinite(limitParsed) ? limitParsed : 50;
        sendOutcome(ctx, service.listTraces(auth.principal.tenantId, limit));
        return;
      }

      if (method === "POST") {
        const auth = authenticateAiRouter(db, ctx, "write");
        if (!auth.ok) return;
        const bodyResult = await safeReadJsonBody(ctx);
        if (!bodyResult.ok) return;
        const outcome = service.createRoute(
          auth.principal.tenantId,
          auth.principal.actorId,
          bodyResult.body,
        );
        sendOutcome(ctx, outcome);
        return;
      }

      return PASS;
    }

    const traceId = parseSingleIdSegment(suffix);
    if (traceId === null) {
      return PASS;
    }

    if (method === "GET") {
      const auth = authenticateAiRouter(db, ctx, "read");
      if (!auth.ok) return;
      sendOutcome(ctx, service.getTrace(auth.principal.tenantId, traceId));
      return;
    }

    if (method === "PATCH") {
      const auth = authenticateAiRouter(db, ctx, "write");
      if (!auth.ok) return;
      const bodyResult = await safeReadJsonBody(ctx);
      if (!bodyResult.ok) return;
      const outcome = service.updateRoute(
        auth.principal.tenantId,
        auth.principal.actorId,
        traceId,
        bodyResult.body,
      );
      sendOutcome(ctx, outcome);
      return;
    }

    if (method === "DELETE") {
      const auth = authenticateAiRouter(db, ctx, "write");
      if (!auth.ok) return;
      const outcome = service.deleteRoute(
        auth.principal.tenantId,
        auth.principal.actorId,
        traceId,
      );
      sendOutcome(ctx, outcome);
      return;
    }

    return PASS;
  };
}

export const unifiedAiRouterRoutes: RouteHandler = createUnifiedAiRouterRoute();
