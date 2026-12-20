import type { DatabaseSync } from "node:sqlite";
import {
  CommandPaletteQuerySchema,
  CreateWebSessionSchema,
  F38_ALIAS_BASE,
  F38_API_BASE,
  F38_CONTRACT,
  F38_FEATURE_ID,
  UpdateWebSessionSchema,
  type WebSessionResult,
} from "../../apps/web/src/shell/standalone_web_application_schema.ts";
import { StandaloneWebAppService } from "../../apps/web/src/shell/standalone_web_application_service.ts";
import {
  authenticateBatch8Route,
  getSharedBatch8Db,
  writeSseStream,
} from "../prod/batch8-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface StandaloneWebAppRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function matchSubpath(pathname: string): string | null {
  if (pathname === F38_API_BASE || pathname === F38_ALIAS_BASE) {
    return "";
  }
  if (pathname.startsWith(`${F38_API_BASE}/`)) {
    return pathname.slice(F38_API_BASE.length);
  }
  if (pathname.startsWith(`${F38_ALIAS_BASE}/`)) {
    return pathname.slice(F38_ALIAS_BASE.length);
  }
  return null;
}

async function readJsonBody(ctx: RouteContext): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err) {
    const status =
      typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
        ? err.status
        : 400;
    const message = err instanceof Error ? err.message : "Invalid JSON body.";
    ctx.json(ctx.res, status, { error: message, code: "INVALID_JSON" });
    return { ok: false };
  }
}

export function createStandaloneWebAppRoute(deps: StandaloneWebAppRouteDeps = {}): RouteHandler {
  let cachedDb: DatabaseSync | null = deps.db ?? null;
  let cachedService: StandaloneWebAppService | null = null;

  const getDb = (): DatabaseSync => {
    if (cachedDb === null) {
      cachedDb = getSharedBatch8Db(deps.env ?? process.env);
    }
    return cachedDb;
  };

  const getService = (): StandaloneWebAppService => {
    if (cachedService === null) {
      cachedService = new StandaloneWebAppService({
        db: getDb(),
        env: deps.env ?? process.env,
        rateLimitCapacity: deps.rateLimitCapacity,
      });
    }
    return cachedService;
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subpath = matchSubpath(ctx.path);
    if (subpath === null) {
      return PASS;
    }

    const db = getDb();

    // GET .../health or .../healthz
    if (ctx.method === "GET" && (subpath === "/health" || subpath === "/healthz")) {
      const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const service = getService();
      const health = service.getHealth(auth.principal.tenantId);
      ctx.json(ctx.res, 200, health);
      return;
    }

    // GET .../audit/verify
    if (ctx.method === "GET" && subpath === "/audit/verify") {
      const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const service = getService();
      const verification = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, {
        featureId: F38_FEATURE_ID,
        contract: F38_CONTRACT,
        ...verification,
      });
      return;
    }

    // POST .../commands/palette
    if (ctx.method === "POST" && subpath === "/commands/palette") {
      const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const service = getService();
      const rate = service.consumeRateLimit(auth.principal.tenantId);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: "Rate limit exceeded for tenant.",
          code: "RATE_LIMITED",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }
      const parsedBody = await readJsonBody(ctx);
      if (!parsedBody.ok) return;
      const parsed = CommandPaletteQuerySchema.safeParse(parsedBody.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid command palette query payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }
      const items = service.searchCommands(auth.principal.tenantId, parsed.data.query);
      ctx.json(ctx.res, 200, {
        featureId: F38_FEATURE_ID,
        contract: F38_CONTRACT,
        query: parsed.data.query,
        items,
      });
      return;
    }

    // GET ... (list)
    if (ctx.method === "GET" && subpath === "") {
      const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const service = getService();
      const limitParam = ctx.url.searchParams.get("limit");
      const parsedLimit = limitParam ? Number(limitParam) : 50;
      const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
      const userId = ctx.url.searchParams.get("userId") ?? undefined;
      const items = service.listSessions(auth.principal.tenantId, limit, userId);
      ctx.json(ctx.res, 200, {
        featureId: F38_FEATURE_ID,
        contract: F38_CONTRACT,
        items,
      });
      return;
    }

    // POST ... (bootstrap session)
    if (ctx.method === "POST" && subpath === "") {
      const auth = authenticateBatch8Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const service = getService();
      const rate = service.consumeRateLimit(auth.principal.tenantId);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: "Rate limit exceeded for tenant.",
          code: "RATE_LIMITED",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }
      const parsedBody = await readJsonBody(ctx);
      if (!parsedBody.ok) return;
      const parsed = CreateWebSessionSchema.safeParse(parsedBody.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid web workspace session payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }
      const outcome = service.bootstrapSession(auth.principal.tenantId, parsed.data);
      if (outcome.kind === "idempotency_conflict") {
        ctx.json(ctx.res, 409, {
          error: outcome.message,
          code: "IDEMPOTENCY_CONFLICT",
        });
        return;
      }
      const statusCode =
        outcome.kind === "replayed" ? 200 : outcome.ses2Error ? 503 : 201;
      ctx.json(ctx.res, statusCode, {
        featureId: F38_FEATURE_ID,
        contract: F38_CONTRACT,
        replayed: outcome.kind === "replayed",
        record: outcome.record,
        result: outcome.result,
        cloudEvent: outcome.cloudEvent,
        ses2Error: outcome.ses2Error ?? null,
      });
      return;
    }

    // GET .../:id/stream (SSE)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subpath);
    if (ctx.method === "GET" && streamMatch) {
      const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const service = getService();
      const id = decodeURIComponent(streamMatch[1]);
      const record = service.getSession(auth.principal.tenantId, id);
      if (!record) {
        ctx.json(ctx.res, 404, { error: "Web workspace session not found.", code: "NOT_FOUND" });
        return;
      }
      const result = JSON.parse(record.resultJson) as WebSessionResult;
      writeSseStream(ctx.res, [
        {
          id: `${record.id}:1`,
          event: "shell.bootstrap.started",
          data: {
            id: record.id,
            userId: record.userId,
            billingTier: record.billingTier,
            activeRoute: record.activeRoute,
          },
        },
        {
          id: `${record.id}:2`,
          event: "shell.vitals.evaluated",
          data: {
            id: record.id,
            webVitals: result.webVitals,
            routeCount: result.routeManifest.length,
          },
        },
        {
          id: `${record.id}:3`,
          event: "shell.bootstrap.completed",
          data: {
            id: record.id,
            status: record.status,
            degradedFallbackUsed: record.degradedFallbackUsed,
            auditChecksum: record.auditChecksum,
          },
        },
      ]);
      return;
    }

    // /:id routes
    const idMatch = /^\/([^/]+)$/.exec(subpath);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);

      if (ctx.method === "GET") {
        const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const service = getService();
        const record = service.getSession(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, { error: "Web workspace session not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F38_FEATURE_ID,
          contract: F38_CONTRACT,
          record,
          result: JSON.parse(record.resultJson) as WebSessionResult,
        });
        return;
      }

      if (ctx.method === "PATCH") {
        const auth = authenticateBatch8Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const service = getService();
        const parsedBody = await readJsonBody(ctx);
        if (!parsedBody.ok) return;
        const parsed = UpdateWebSessionSchema.safeParse(parsedBody.body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Invalid update payload.",
            code: "VALIDATION_ERROR",
            issues: parsed.error.issues,
          });
          return;
        }
        const updated = service.updateSession(
          auth.principal.tenantId,
          id,
          parsed.data.expectedVersion,
          parsed.data.status,
        );
        if (updated.kind === "not_found") {
          ctx.json(ctx.res, 404, { error: "Web workspace session not found.", code: "NOT_FOUND" });
          return;
        }
        if (updated.kind === "conflict") {
          ctx.json(ctx.res, 409, {
            error: "Optimistic locking version mismatch.",
            code: "VERSION_CONFLICT",
            currentVersion: updated.currentVersion,
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F38_FEATURE_ID,
          contract: F38_CONTRACT,
          record: updated.record,
        });
        return;
      }

      if (ctx.method === "DELETE") {
        const auth = authenticateBatch8Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const service = getService();
        const deleted = service.deleteSession(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { error: "Web workspace session not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id });
        return;
      }
    }

    return PASS;
  };
}

export const standaloneWebAppRoutes: RouteHandler = createStandaloneWebAppRoute();
