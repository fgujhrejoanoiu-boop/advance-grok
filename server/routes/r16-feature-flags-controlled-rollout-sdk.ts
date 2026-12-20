import type { DatabaseSync } from "node:sqlite";
import {
  F25_ALIAS_BASE,
  F25_API_BASE,
  F25_FEATURE_ID,
  CreateFeatureFlagSchema,
  EvaluateFlagSchema,
  UpdateFeatureFlagSchema,
} from "../../flags/growthbook/r16_feature_flags_controlled_rollout_sdk_schema.ts";
import { FeatureFlagsService } from "../../flags/growthbook/r16_feature_flags_controlled_rollout_sdk_service.ts";
import {
  authenticateBatch5Route,
  getSharedBatch5Db,
  writeSseStream,
} from "../prod/batch5-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface FeatureFlagsRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function matchBasePath(pathname: string): { matched: boolean; subpath: string } {
  const bases = [F25_API_BASE, F25_ALIAS_BASE];
  for (const base of bases) {
    if (pathname === base) {
      return { matched: true, subpath: "" };
    }
    if (pathname.startsWith(`${base}/`)) {
      return { matched: true, subpath: pathname.slice(base.length) };
    }
  }
  return { matched: false, subpath: "" };
}

function parseJsonBody(raw: string): { ok: true; value: unknown } | { ok: false } {
  if (!raw || raw.trim().length === 0) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

export function createFeatureFlagsRoute(deps?: FeatureFlagsRouteDeps): RouteHandler {
  let cachedDb: DatabaseSync | null = deps?.db ?? null;
  let cachedService: FeatureFlagsService | null = null;

  const getContextServices = (): { db: DatabaseSync; service: FeatureFlagsService } => {
    const db = cachedDb ?? getSharedBatch5Db(deps?.env);
    if (cachedDb === null) {
      cachedDb = db;
    }
    if (cachedService === null) {
      cachedService = new FeatureFlagsService(db, {
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db, service: cachedService };
  };

  return async function handleFeatureFlagsRoute(ctx: RouteContext): Promise<typeof PASS | void> {
    const pathname = ctx.url.pathname;
    const match = matchBasePath(pathname);
    if (!match.matched) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const subpath = match.subpath;
    const { db, service } = getContextServices();

    // GET .../health and GET .../healthz
    if (method === "GET" && (subpath === "/health" || subpath === "/healthz")) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    // GET .../audit/verify
    if (method === "GET" && subpath === "/audit/verify") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const result = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, result.ok ? 200 : 409, {
        featureId: F25_FEATURE_ID,
        ...result,
      });
      return;
    }

    // POST .../evaluate
    if (method === "POST" && subpath === "/evaluate") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const tenantId = auth.principal.tenantId;

      const limitOutcome = service.consumeRateLimit(tenantId, 1);
      if (!limitOutcome.allowed) {
        ctx.res.setHeader("Retry-After", String(limitOutcome.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: "Rate limit exceeded for tenant.",
          code: "RATE_LIMIT_EXCEEDED",
          retryAfterSec: limitOutcome.retryAfterSec,
        });
        return;
      }

      const rawBody = await ctx.readBody(ctx.req);
      const parsedJson = parseJsonBody(rawBody);
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, {
          error: "Invalid JSON body.",
          code: "INVALID_JSON",
        });
        return;
      }

      const parsed = EvaluateFlagSchema.safeParse(parsedJson.value);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Validation failed.",
          code: "VALIDATION_ERROR",
          details: parsed.error.issues,
        });
        return;
      }

      const evaluation = service.evaluateFlag(tenantId, parsed.data);
      ctx.json(ctx.res, 200, {
        featureId: F25_FEATURE_ID,
        ...evaluation,
      });
      return;
    }

    // GET ... (cursor-paginated list)
    if (method === "GET" && subpath === "") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const rawLimit = Number(ctx.url.searchParams.get("limit") ?? "20");
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20;
      const cursor = ctx.url.searchParams.get("cursor");
      const page = service.listFlags(auth.principal.tenantId, limit, cursor);
      ctx.json(ctx.res, 200, {
        featureId: F25_FEATURE_ID,
        items: page.items,
        nextCursor: page.nextCursor,
      });
      return;
    }

    // POST ... (create feature flag / experiment)
    if (method === "POST" && subpath === "") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const tenantId = auth.principal.tenantId;

      const limitOutcome = service.consumeRateLimit(tenantId, 1);
      if (!limitOutcome.allowed) {
        ctx.res.setHeader("Retry-After", String(limitOutcome.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: "Rate limit exceeded for tenant.",
          code: "RATE_LIMIT_EXCEEDED",
          retryAfterSec: limitOutcome.retryAfterSec,
        });
        return;
      }

      const rawBody = await ctx.readBody(ctx.req);
      const parsedJson = parseJsonBody(rawBody);
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, {
          error: "Invalid JSON body.",
          code: "INVALID_JSON",
        });
        return;
      }

      const parsed = CreateFeatureFlagSchema.safeParse(parsedJson.value);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Validation failed.",
          code: "VALIDATION_ERROR",
          details: parsed.error.issues,
        });
        return;
      }

      const created = service.createFlag(tenantId, parsed.data);
      if (created.status === 409) {
        ctx.json(ctx.res, 409, {
          error: created.error,
          code: created.code,
        });
        return;
      }

      ctx.json(ctx.res, created.status, {
        featureId: F25_FEATURE_ID,
        replayed: created.replayed ?? false,
        record: created.record,
        cloudEvent: created.cloudEvent,
        ...(created.ses2Envelope ? { errorEnvelope: created.ses2Envelope } : {}),
      });
      return;
    }

    // GET .../:id/stream (SSE stream)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subpath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const id = decodeURIComponent(streamMatch[1] ?? "");
      const record = service.getFlagById(auth.principal.tenantId, id);
      if (!record) {
        ctx.json(ctx.res, 404, {
          error: "Feature flag not found.",
          code: "NOT_FOUND",
        });
        return;
      }

      writeSseStream(ctx.res, [
        {
          id: `${record.id}:1`,
          event: "flag.snapshot",
          data: {
            featureId: F25_FEATURE_ID,
            id: record.id,
            flagKey: record.flag_key,
            rolloutPct: record.rollout_pct,
            status: record.status,
            version: record.version,
          },
        },
        {
          id: `${record.id}:2`,
          event: "flag.ready",
          data: {
            id: record.id,
            flagKey: record.flag_key,
            algorithm: "murmurhash3_32",
            auditChecksum: record.audit_checksum,
          },
        },
      ]);
      return;
    }

    // /:id routes (GET, PATCH, DELETE)
    const idMatch = /^\/([^/]+)$/.exec(subpath);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1] ?? "");
      if (id === "health" || id === "healthz" || id === "evaluate") {
        return PASS;
      }

      if (method === "GET") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const record = service.getFlagById(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, {
            error: "Feature flag not found.",
            code: "NOT_FOUND",
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F25_FEATURE_ID,
          record,
        });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const rawBody = await ctx.readBody(ctx.req);
        const parsedJson = parseJsonBody(rawBody);
        if (!parsedJson.ok) {
          ctx.json(ctx.res, 400, {
            error: "Invalid JSON body.",
            code: "INVALID_JSON",
          });
          return;
        }
        const parsed = UpdateFeatureFlagSchema.safeParse(parsedJson.value);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Validation failed.",
            code: "VALIDATION_ERROR",
            details: parsed.error.issues,
          });
          return;
        }

        const updated = service.updateFlag(auth.principal.tenantId, id, parsed.data);
        if (updated.status === 404 || updated.status === 409) {
          ctx.json(ctx.res, updated.status, {
            error: updated.error,
            code: updated.code,
          });
          return;
        }

        ctx.json(ctx.res, 200, {
          featureId: F25_FEATURE_ID,
          record: updated.record,
          cloudEvent: updated.cloudEvent,
        });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const outcome = service.deleteFlag(auth.principal.tenantId, id);
        if (!outcome.deleted) {
          ctx.json(ctx.res, 404, {
            error: "Feature flag not found.",
            code: "NOT_FOUND",
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F25_FEATURE_ID,
          deleted: true,
          id,
        });
        return;
      }
    }

    return PASS;
  };
}

export const featureFlagsRoutes: RouteHandler = createFeatureFlagsRoute();
