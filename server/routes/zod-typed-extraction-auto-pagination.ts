import type { DatabaseSync } from "node:sqlite";
import {
  CreateExtractionRequestSchema,
  F53_EVENT_TYPE,
  F53_FEATURE_ID,
  UpdateExtractionRequestSchema,
  VerifyReceiptRequestSchema,
} from "../../core/zod-extract/zod_typed_extraction_auto_pagination_schema.ts";
import {
  ZodTypedExtractionService,
  type ZodTypedExtractionServiceOptions,
} from "../../core/zod-extract/zod_typed_extraction_auto_pagination_service.ts";
import {
  authenticateBatch11Route,
  getSharedBatch11Db,
} from "../prod/batch11-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export const F53_API_BASE = "/api/v2/advance_grok/zod-typed-extraction-auto-pagination";
export const F53_ALIAS_BASE = "/api/v2/r15-f53";

export { F53_EVENT_TYPE, F53_FEATURE_ID };

export interface CreateZodTypedExtractionRouteOptions {
  db?: DatabaseSync;
  serviceOptions?: ZodTypedExtractionServiceOptions;
}

function matchBase(pathname: string): string | null {
  if (pathname === F53_API_BASE || pathname.startsWith(`${F53_API_BASE}/`)) {
    return pathname.slice(F53_API_BASE.length);
  }
  if (pathname === F53_ALIAS_BASE || pathname.startsWith(`${F53_ALIAS_BASE}/`)) {
    return pathname.slice(F53_ALIAS_BASE.length);
  }
  return null;
}

function extractIdempotencyKey(ctx: RouteContext): string | null {
  const headerVal = ctx.req.headers["idempotency-key"];
  if (typeof headerVal === "string" && headerVal.trim().length > 0) {
    return headerVal.trim();
  }
  if (Array.isArray(headerVal) && headerVal[0] && headerVal[0].trim().length > 0) {
    return headerVal[0].trim();
  }
  return null;
}

export function createZodTypedExtractionRoute(
  options?: CreateZodTypedExtractionRouteOptions,
): RouteHandler {
  let cachedDb: DatabaseSync | null = options?.db ?? null;
  let cachedService: ZodTypedExtractionService | null = null;

  const ensureService = (): { db: DatabaseSync; service: ZodTypedExtractionService } => {
    if (!cachedDb) {
      cachedDb = getSharedBatch11Db();
    }
    if (!cachedService) {
      cachedService = new ZodTypedExtractionService(cachedDb, options?.serviceOptions);
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext) => {
    const suffix = matchBase(ctx.path);
    if (suffix === null) {
      return PASS;
    }

    const { db, service } = ensureService();
    const method = ctx.method.toUpperCase();

    if (method === "GET" && suffix === "/health") {
      const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth());
      return;
    }

    if (method === "GET" && suffix === "/audit/verify") {
      const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const audit = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, audit.ok ? 200 : 409, audit);
      return;
    }

    if (method === "POST" && suffix === "/receipt/verify") {
      const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const body = await ctx.readBody(ctx.req);
      const parsed = VerifyReceiptRequestSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid receipt verification payload.",
          code: "F53_VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }
      const verification = service.verifyReceipt(
        auth.principal.tenantId,
        parsed.data.id,
        parsed.data.receiptHmac,
      );
      if (!verification.ok) {
        ctx.json(ctx.res, 401, {
          error: "Receipt HMAC verification failed.",
          code: "F53_INVALID_RECEIPT",
          id: parsed.data.id,
        });
        return;
      }
      ctx.json(ctx.res, 200, verification);
      return;
    }

    if (method === "GET" && (suffix === "" || suffix === "/")) {
      const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limitParam = ctx.url.searchParams.get("limit");
      const limit = limitParam ? Number(limitParam) : 50;
      const records = service.listByTenant(auth.principal.tenantId, Number.isFinite(limit) ? limit : 50);
      ctx.json(ctx.res, 200, { items: records, count: records.length });
      return;
    }

    if (method === "POST" && (suffix === "" || suffix === "/")) {
      const auth = authenticateBatch11Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const idempotencyKey = extractIdempotencyKey(ctx);
      if (!idempotencyKey) {
        ctx.json(ctx.res, 400, {
          error: "Missing Idempotency-Key header.",
          code: "F53_IDEMPOTENCY_KEY_REQUIRED",
        });
        return;
      }

      const body = await ctx.readBody(ctx.req);
      const parsed = CreateExtractionRequestSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid extraction request payload.",
          code: "F53_VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.createOrReplayExtraction(
        auth.principal.tenantId,
        idempotencyKey,
        parsed.data,
      );

      switch (outcome.kind) {
        case "created":
        case "replayed":
          ctx.json(ctx.res, outcome.status, {
            record: outcome.record,
            event: outcome.event,
            replayed: outcome.kind === "replayed",
          });
          return;
        case "idempotency_conflict":
          ctx.json(ctx.res, 409, { error: outcome.error, code: outcome.code });
          return;
        case "rate_limited":
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
          ctx.json(ctx.res, 429, { error: outcome.error, code: outcome.code });
          return;
        case "circuit_open":
        case "upstream_failed":
          ctx.json(ctx.res, 503, outcome.envelope);
          return;
      }
    }

    const idMatch = /^\/([^/]+)$/.exec(suffix);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);

      if (method === "GET") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const record = service.getById(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, {
            error: "Extraction record not found.",
            code: "F53_NOT_FOUND",
          });
          return;
        }
        ctx.json(ctx.res, 200, { record });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const body = await ctx.readBody(ctx.req);
        const parsed = UpdateExtractionRequestSchema.safeParse(body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Invalid update payload.",
            code: "F53_VALIDATION_ERROR",
            issues: parsed.error.issues,
          });
          return;
        }
        const outcome = service.updateWithOptimisticLock(
          auth.principal.tenantId,
          id,
          parsed.data,
        );
        if (outcome.kind === "updated") {
          ctx.json(ctx.res, 200, { record: outcome.record, event: outcome.event });
          return;
        }
        ctx.json(ctx.res, outcome.status, { error: outcome.error, code: outcome.code });
        return;
      }
    }

    ctx.json(ctx.res, 404, {
      error: "Route not found.",
      code: "F53_ROUTE_NOT_FOUND",
    });
    return;
  };
}

export const zodTypedExtractionRoutes: RouteHandler = createZodTypedExtractionRoute();
