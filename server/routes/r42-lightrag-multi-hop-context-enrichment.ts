import type { DatabaseSync } from "node:sqlite";
import {
  CreateGraphEntitySchema,
  F28_ALIAS_BASE,
  F28_API_BASE,
  F28_CONTRACT,
  F28_FEATURE_ID,
  GraphQuerySchema,
  UpdateGraphEntitySchema,
} from "../../ai/graph-rag/r42_lightrag_multi_hop_context_enrichment_schema.ts";
import { LightRagMultiHopService } from "../../ai/graph-rag/r42_lightrag_multi_hop_context_enrichment_service.ts";
import {
  authenticateBatch6Route,
  getSharedBatch6Db,
  writeSseStream,
} from "../prod/batch6-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function matchBasePath(pathname: string): string | null {
  if (pathname === F28_API_BASE || pathname.startsWith(`${F28_API_BASE}/`)) {
    return pathname.slice(F28_API_BASE.length);
  }
  if (pathname === F28_ALIAS_BASE || pathname.startsWith(`${F28_ALIAS_BASE}/`)) {
    return pathname.slice(F28_ALIAS_BASE.length);
  }
  return null;
}

export function createLightRagRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  const db = deps?.db ?? getSharedBatch6Db(deps?.env);
  const service = new LightRagMultiHopService({
    db,
    rateLimitCapacity: deps?.rateLimitCapacity,
  });

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const suffix = matchBasePath(ctx.url.pathname);
    if (suffix === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    // GET .../health or GET .../healthz
    if (method === "GET" && (suffix === "/health" || suffix === "/healthz")) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    // GET .../audit/verify
    if (method === "GET" && suffix === "/audit/verify") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const result = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, {
        featureId: F28_FEATURE_ID,
        contract: F28_CONTRACT,
        tenantId: auth.principal.tenantId,
        valid: result.valid,
        checkedCount: result.checkedCount,
        brokenAtId: result.brokenAtId,
        latestChecksum: result.latestChecksum,
      });
      return;
    }

    // POST .../query
    if (method === "POST" && suffix === "/query") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const rate = service.consumeRateLimit(auth.principal.tenantId);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: "Rate limit exceeded for tenant.",
          code: "RATE_LIMIT_EXCEEDED",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }

      let rawBody: unknown;
      try {
        const text = await ctx.readBody(ctx.req);
        rawBody = text.trim().length > 0 ? JSON.parse(text) : {};
      } catch {
        ctx.json(ctx.res, 400, { error: "Invalid JSON body.", code: "INVALID_JSON" });
        return;
      }

      const parsed = GraphQuerySchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid graph query payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }

      const result = service.queryMultiHopContext(auth.principal.tenantId, parsed.data);
      ctx.json(ctx.res, 200, {
        featureId: F28_FEATURE_ID,
        contract: F28_CONTRACT,
        result,
      });
      return;
    }

    // GET ... (list entities)
    if (method === "GET" && (suffix === "" || suffix === "/")) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const cursor = ctx.url.searchParams.get("cursor");
      const namespace = ctx.url.searchParams.get("namespace");
      const rawLimit = ctx.url.searchParams.get("limit");
      const limit = rawLimit ? Number.parseInt(rawLimit, 10) : 20;
      const page = service.listEntities(auth.principal.tenantId, {
        cursor,
        namespace,
        limit: Number.isFinite(limit) ? limit : 20,
      });
      ctx.json(ctx.res, 200, {
        featureId: F28_FEATURE_ID,
        contract: F28_CONTRACT,
        items: page.items,
        nextCursor: page.nextCursor,
      });
      return;
    }

    // POST ... (ingest entity + edges)
    if (method === "POST" && (suffix === "" || suffix === "/")) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const rate = service.consumeRateLimit(auth.principal.tenantId);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: "Rate limit exceeded for tenant.",
          code: "RATE_LIMIT_EXCEEDED",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }

      let rawBody: unknown;
      try {
        const text = await ctx.readBody(ctx.req);
        rawBody = text.trim().length > 0 ? JSON.parse(text) : {};
      } catch {
        ctx.json(ctx.res, 400, { error: "Invalid JSON body.", code: "INVALID_JSON" });
        return;
      }

      const parsed = CreateGraphEntitySchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid graph entity payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.ingestEntity(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        ctx.json(ctx.res, 409, {
          error: outcome.error,
          code: outcome.code,
        });
        return;
      }

      const statusCode = outcome.replayed ? 200 : 201;
      const body: Record<string, unknown> = {
        featureId: F28_FEATURE_ID,
        contract: F28_CONTRACT,
        replayed: outcome.replayed,
        entity: outcome.record,
        event: outcome.event,
      };
      if (outcome.fallbackEnvelope) {
        body.fallback = outcome.fallbackEnvelope;
      }
      ctx.json(ctx.res, statusCode, body);
      return;
    }

    // GET .../:id/stream (SSE stream)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(suffix);
    if (method === "GET" && streamMatch && streamMatch[1]) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const entityId = decodeURIComponent(streamMatch[1]);
      const entity = service.getEntityById(auth.principal.tenantId, entityId);
      if (!entity) {
        ctx.json(ctx.res, 404, { error: "Graph entity not found.", code: "NOT_FOUND" });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${entity.id}:1`,
          event: "entity.snapshot",
          data: {
            id: entity.id,
            entityName: entity.entityName,
            namespace: entity.namespace,
            status: entity.status,
            version: entity.version,
          },
        },
        {
          id: `${entity.id}:2`,
          event: "entity.edges",
          data: {
            id: entity.id,
            edgeCount: entity.edges.length,
            edges: entity.edges,
          },
        },
        {
          id: `${entity.id}:3`,
          event: "stream.complete",
          data: {
            id: entity.id,
            auditChecksum: entity.auditChecksum,
          },
        },
      ]);
      return;
    }

    // /:id routes
    const idMatch = /^\/([^/]+)$/.exec(suffix);
    if (idMatch && idMatch[1]) {
      const entityId = decodeURIComponent(idMatch[1]);

      if (method === "GET") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const entity = service.getEntityById(auth.principal.tenantId, entityId);
        if (!entity) {
          ctx.json(ctx.res, 404, { error: "Graph entity not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F28_FEATURE_ID,
          contract: F28_CONTRACT,
          entity,
        });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        let rawBody: unknown;
        try {
          const text = await ctx.readBody(ctx.req);
          rawBody = text.trim().length > 0 ? JSON.parse(text) : {};
        } catch {
          ctx.json(ctx.res, 400, { error: "Invalid JSON body.", code: "INVALID_JSON" });
          return;
        }

        const parsed = UpdateGraphEntitySchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Invalid update payload.",
            code: "VALIDATION_ERROR",
            issues: parsed.error.issues,
          });
          return;
        }

        const outcome = service.updateEntity(auth.principal.tenantId, entityId, parsed.data);
        if (!outcome.ok) {
          if (outcome.reason === "not_found") {
            ctx.json(ctx.res, 404, { error: "Graph entity not found.", code: "NOT_FOUND" });
            return;
          }
          ctx.json(ctx.res, 409, {
            error: "Version conflict during optimistic lock update.",
            code: "VERSION_CONFLICT",
            currentVersion: outcome.currentVersion,
          });
          return;
        }

        ctx.json(ctx.res, 200, {
          featureId: F28_FEATURE_ID,
          contract: F28_CONTRACT,
          entity: outcome.record,
        });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteEntity(auth.principal.tenantId, entityId);
        if (!deleted) {
          ctx.json(ctx.res, 404, { error: "Graph entity not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F28_FEATURE_ID,
          contract: F28_CONTRACT,
          deleted: true,
          id: entityId,
        });
        return;
      }
    }

    return PASS;
  };
}

export const lightRagRoutes: RouteHandler = createLightRagRoute();
