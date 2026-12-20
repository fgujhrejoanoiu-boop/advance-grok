import type { DatabaseSync } from "node:sqlite";
import {
  F23_ALIAS_BASE,
  F23_API_BASE,
  F23_CONTRACT,
  F23_EVENT_TYPE,
  F23_FEATURE_ID,
  CreateReportScheduleSchema,
  MintEmbedJwtSchema,
  UpdateReportScheduleSchema,
  VerifyEmbedJwtSchema,
} from "../../analytics/bi/r37_embedded_analytics_executive_dashboards_schema.ts";
import { EmbeddedAnalyticsService } from "../../analytics/bi/r37_embedded_analytics_executive_dashboards_service.ts";
import {
  authenticateBatch5Route,
  getSharedBatch5Db,
  writeSseStream,
} from "../prod/batch5-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface EmbeddedAnalyticsRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function matchBasePath(pathname: string): string | null {
  if (pathname === F23_API_BASE || pathname.startsWith(`${F23_API_BASE}/`)) {
    return pathname.slice(F23_API_BASE.length);
  }
  if (pathname === F23_ALIAS_BASE || pathname.startsWith(`${F23_ALIAS_BASE}/`)) {
    return pathname.slice(F23_ALIAS_BASE.length);
  }
  return null;
}

function parseJsonBody(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!raw || raw.trim().length === 0) {
    return { ok: true, value: {} };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, error: "Request body must be valid JSON." };
  }
}

export function createEmbeddedAnalyticsRoute(deps?: EmbeddedAnalyticsRouteDeps): RouteHandler {
  const db = deps?.db ?? getSharedBatch5Db(deps?.env);
  const service = new EmbeddedAnalyticsService({
    db,
    rateLimitCapacity: deps?.rateLimitCapacity,
  });

  return async function handleEmbeddedAnalytics(ctx: RouteContext): Promise<typeof PASS | void> {
    const subPath = matchBasePath(ctx.url.pathname);
    if (subPath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    // GET .../health | .../healthz
    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    // GET .../audit/verify
    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const report = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, report.ok ? 200 : 409, {
        featureId: F23_FEATURE_ID,
        tenantId: auth.principal.tenantId,
        ...report,
      });
      return;
    }

    // GET .../jwks
    if (method === "GET" && subPath === "/jwks") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getPublicJwks());
      return;
    }

    // GET ... (cursor-paginated list)
    if (method === "GET" && (subPath === "" || subPath === "/")) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const limitParam = ctx.url.searchParams.get("limit");
      const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 20;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 20;
      const list = service.repository.listByTenant(auth.principal.tenantId, { cursor, limit });
      ctx.json(ctx.res, 200, {
        featureId: F23_FEATURE_ID,
        contract: F23_CONTRACT,
        items: list.items,
        nextCursor: list.nextCursor,
      });
      return;
    }

    // POST ... (create report schedule)
    if (method === "POST" && (subPath === "" || subPath === "/")) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const rate = service.rateLimiter.consume(auth.principal.tenantId, 1);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMIT_EXCEEDED",
          error: "Tenant rate limit exceeded for R15-F23.",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }

      const rawBody = await ctx.readBody(ctx.req);
      const parsedJson = parseJsonBody(rawBody);
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: parsedJson.error });
        return;
      }

      const parsed = CreateReportScheduleSchema.safeParse(parsedJson.value);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid report schedule payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.createSchedule(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        replayed: outcome.replayed,
        data: outcome.record,
        cloudEvent: outcome.cloudEvent,
      });
      return;
    }

    // POST .../embed-token
    if (method === "POST" && subPath === "/embed-token") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const rate = service.rateLimiter.consume(auth.principal.tenantId, 1);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMIT_EXCEEDED",
          error: "Tenant rate limit exceeded for embed token minting.",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }

      const rawBody = await ctx.readBody(ctx.req);
      const parsedJson = parseJsonBody(rawBody);
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: parsedJson.error });
        return;
      }

      const parsed = MintEmbedJwtSchema.safeParse(parsedJson.value);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid embed token mint payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.mintEmbedJwt(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      ctx.json(ctx.res, 200, {
        contract: F23_CONTRACT,
        token: outcome.token,
        kid: outcome.kid,
        alg: "RS256",
        expiresAt: outcome.expiresAt,
        claims: outcome.payload,
      });
      return;
    }

    // POST .../embed-token/verify
    if (method === "POST" && subPath === "/embed-token/verify") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const rawBody = await ctx.readBody(ctx.req);
      const parsedJson = parseJsonBody(rawBody);
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: parsedJson.error });
        return;
      }

      const parsed = VerifyEmbedJwtSchema.safeParse(parsedJson.value);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid embed token verify payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.verifyEmbedJwt(auth.principal.tenantId, parsed.data.token);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          valid: false,
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      ctx.json(ctx.res, 200, {
        valid: true,
        kid: outcome.kid,
        claims: outcome.payload,
      });
      return;
    }

    // GET .../:id/stream (SSE)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const scheduleId = decodeURIComponent(streamMatch[1] ?? "");
      const record = service.repository.findById(auth.principal.tenantId, scheduleId);
      if (!record) {
        ctx.json(ctx.res, 404, {
          code: "NOT_FOUND",
          error: `Report schedule '${scheduleId}' not found.`,
        });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${record.id}:1`,
          event: "snapshot.started",
          data: { scheduleId: record.id, dashboardId: record.dashboardId, status: record.status },
        },
        {
          id: `${record.id}:2`,
          event: F23_EVENT_TYPE,
          data: {
            scheduleId: record.id,
            keyId: record.keyId,
            widgets: record.result.widgets,
            renderLatencyMs: record.result.renderLatencyMs,
            slaMet: record.result.slaMet,
            degradedFallbackUsed: record.degradedFallbackUsed,
          },
        },
        {
          id: `${record.id}:3`,
          event: "snapshot.completed",
          data: { scheduleId: record.id, auditChecksum: record.auditChecksum },
        },
      ]);
      return;
    }

    // Single resource routes: /:id
    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const scheduleId = decodeURIComponent(idMatch[1] ?? "");

      if (method === "GET") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const record = service.repository.findById(auth.principal.tenantId, scheduleId);
        if (!record) {
          ctx.json(ctx.res, 404, {
            code: "NOT_FOUND",
            error: `Report schedule '${scheduleId}' not found.`,
          });
          return;
        }
        ctx.json(ctx.res, 200, { data: record });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        const rawBody = await ctx.readBody(ctx.req);
        const parsedJson = parseJsonBody(rawBody);
        if (!parsedJson.ok) {
          ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: parsedJson.error });
          return;
        }

        const parsed = UpdateReportScheduleSchema.safeParse(parsedJson.value);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid report schedule update payload.",
            issues: parsed.error.issues,
          });
          return;
        }

        const outcome = service.updateSchedule(auth.principal.tenantId, scheduleId, parsed.data);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }
        ctx.json(ctx.res, 200, { data: outcome.record });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.repository.deleteById(auth.principal.tenantId, scheduleId);
        if (!deleted) {
          ctx.json(ctx.res, 404, {
            code: "NOT_FOUND",
            error: `Report schedule '${scheduleId}' not found.`,
          });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id: scheduleId });
        return;
      }
    }

    return PASS;
  };
}

let cachedDefaultRoute: RouteHandler | null = null;

export const embeddedAnalyticsRoutes: RouteHandler = async (ctx: RouteContext) => {
  if (matchBasePath(ctx.url.pathname) === null) {
    return PASS;
  }
  if (cachedDefaultRoute === null) {
    cachedDefaultRoute = createEmbeddedAnalyticsRoute();
  }
  return cachedDefaultRoute(ctx);
};
