import type { DatabaseSync } from "node:sqlite";
import {
  CheckRebacTupleSchema,
  CreateScimSyncSchema,
  F27_ALIAS_BASE,
  F27_API_BASE,
  F27_FEATURE_ID,
  UpdateScimSyncSchema,
  VerifySsoAssertionSchema,
} from "../../enterprise/sso/sso_saml_oidc_scim_immutable_audit_log_schema.ts";
import { EnterpriseSsoScimService } from "../../enterprise/sso/sso_saml_oidc_scim_immutable_audit_log_service.ts";
import {
  authenticateBatch6Route,
  getSharedBatch6Db,
  writeSseStream,
} from "../prod/batch6-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function matchF27Subpath(pathname: string): string | null {
  if (pathname === F27_API_BASE || pathname === `${F27_API_BASE}/`) {
    return "";
  }
  if (pathname.startsWith(`${F27_API_BASE}/`)) {
    return pathname.slice(F27_API_BASE.length);
  }
  if (pathname === F27_ALIAS_BASE || pathname === `${F27_ALIAS_BASE}/`) {
    return "";
  }
  if (pathname.startsWith(`${F27_ALIAS_BASE}/`)) {
    return pathname.slice(F27_ALIAS_BASE.length);
  }
  return null;
}

async function parseJsonBody(ctx: RouteContext): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    const raw = await ctx.readBody(ctx.req);
    if (!raw || raw.trim().length === 0) {
      return { ok: true, data: {} };
    }
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

export interface CreateSsoScimRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

export function createSsoScimRoute(deps?: CreateSsoScimRouteDeps): RouteHandler {
  const resolveDb = (): DatabaseSync => deps?.db ?? getSharedBatch6Db(deps?.env ?? process.env);
  let cachedService: EnterpriseSsoScimService | null = null;
  let cachedDb: DatabaseSync | null = null;

  const getService = (): { db: DatabaseSync; service: EnterpriseSsoScimService } => {
    const db = resolveDb();
    if (cachedService === null || cachedDb !== db) {
      cachedDb = db;
      cachedService = new EnterpriseSsoScimService({
        db,
        env: deps?.env,
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subpath = matchF27Subpath(ctx.url.pathname);
    if (subpath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const { db, service } = getService();

    // GET .../health and GET .../healthz
    if (method === "GET" && (subpath === "/health" || subpath === "/healthz")) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    // GET .../audit/verify
    if (method === "GET" && subpath === "/audit/verify") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const report = service.verifyTenantAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, report.valid ? 200 : 409, {
        featureId: F27_FEATURE_ID,
        ...report,
      });
      return;
    }

    // POST .../sso/verify
    if (method === "POST" && subpath === "/sso/verify") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Malformed JSON body." });
        return;
      }
      const validation = VerifySsoAssertionSchema.safeParse(parsedBody.data);
      if (!validation.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid SSO assertion payload.",
          issues: validation.error.issues,
        });
        return;
      }
      const result = service.verifyAssertion(auth.principal.tenantId, validation.data);
      if (!result.valid) {
        ctx.json(ctx.res, 401, {
          code: "INVALID_SSO_ASSERTION",
          error: result.reason ?? "SSO assertion verification failed.",
          valid: false,
        });
        return;
      }
      ctx.json(ctx.res, 200, result);
      return;
    }

    // POST .../rebac/check
    if (method === "POST" && subpath === "/rebac/check") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Malformed JSON body." });
        return;
      }
      const validation = CheckRebacTupleSchema.safeParse(parsedBody.data);
      if (!validation.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid ReBAC check payload.",
          issues: validation.error.issues,
        });
        return;
      }
      const outcome = service.checkRebacTuple(auth.principal.tenantId, validation.data);
      ctx.json(ctx.res, 200, {
        featureId: F27_FEATURE_ID,
        ...outcome,
      });
      return;
    }

    // GET ... (cursor-paginated list)
    if (method === "GET" && subpath === "") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limitParam = ctx.url.searchParams.get("limit");
      const cursorParam = ctx.url.searchParams.get("cursor") ?? undefined;
      const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 20;
      const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 20;
      const page = service.listSyncs(auth.principal.tenantId, safeLimit, cursorParam);
      ctx.json(ctx.res, 200, {
        featureId: F27_FEATURE_ID,
        items: page.items,
        nextCursor: page.nextCursor,
      });
      return;
    }

    // POST ... (atomic SCIM group-to-ReBAC tuple sync)
    if (method === "POST" && subpath === "") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const limitOutcome = service.rateLimiter.consume(auth.principal.tenantId, 1);
      if (!limitOutcome.allowed) {
        ctx.res.setHeader("Retry-After", String(limitOutcome.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMIT_EXCEEDED",
          error: "Tenant rate limit exceeded for SCIM sync.",
          retryAfterSec: limitOutcome.retryAfterSec,
        });
        return;
      }

      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Malformed JSON body." });
        return;
      }
      const validation = CreateScimSyncSchema.safeParse(parsedBody.data);
      if (!validation.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid SCIM sync payload.",
          issues: validation.error.issues,
        });
        return;
      }

      const outcome = service.syncScimGroup(auth.principal.tenantId, validation.data);
      if (outcome.kind === "conflict") {
        ctx.json(ctx.res, 409, { code: outcome.code, error: outcome.error });
        return;
      }
      if (outcome.kind === "replayed") {
        ctx.json(ctx.res, 200, {
          featureId: F27_FEATURE_ID,
          replayed: true,
          record: outcome.record,
        });
        return;
      }
      ctx.json(ctx.res, 201, {
        featureId: F27_FEATURE_ID,
        replayed: false,
        record: outcome.record,
        tupleCount: outcome.tupleCount,
        propagationMs: outcome.propagationMs,
        slaMet: outcome.slaMet,
        event: outcome.event,
        ...(outcome.degradedError ? { degradedError: outcome.degradedError } : {}),
      });
      return;
    }

    // GET .../:id/stream (SSE stream)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subpath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const id = decodeURIComponent(streamMatch[1] ?? "");
      const record = service.getSyncById(auth.principal.tenantId, id);
      if (!record) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "SCIM sync record not found." });
        return;
      }
      const tuples = service.listTuplesForSync(auth.principal.tenantId, id);
      writeSseStream(ctx.res, [
        {
          id: `${id}:1`,
          event: "scim.sync.snapshot",
          data: {
            id: record.id,
            status: record.status,
            version: record.version,
            tupleCount: tuples.length,
            propagationMs: record.propagationMs,
          },
        },
        {
          id: `${id}:2`,
          event: "scim.sync.audit",
          data: {
            auditChecksum: record.auditChecksum,
            prevChecksum: record.prevChecksum,
            degradedFallbackUsed: record.degradedFallbackUsed,
          },
        },
        {
          id: `${id}:3`,
          event: "scim.sync.complete",
          data: { done: true, id: record.id },
        },
      ]);
      return;
    }

    // Single-resource routes: GET/PATCH/DELETE .../:id
    const idMatch = /^\/([^/]+)$/.exec(subpath);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1] ?? "");

      if (method === "GET") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const record = service.getSyncById(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "SCIM sync record not found." });
          return;
        }
        const tuples = service.listTuplesForSync(auth.principal.tenantId, id);
        ctx.json(ctx.res, 200, {
          featureId: F27_FEATURE_ID,
          record,
          tuples,
        });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const parsedBody = await parseJsonBody(ctx);
        if (!parsedBody.ok) {
          ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Malformed JSON body." });
          return;
        }
        const validation = UpdateScimSyncSchema.safeParse(parsedBody.data);
        if (!validation.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid SCIM sync update payload.",
            issues: validation.error.issues,
          });
          return;
        }
        const outcome = service.updateSync(auth.principal.tenantId, id, validation.data);
        if (outcome.kind === "not_found") {
          ctx.json(ctx.res, 404, { code: outcome.code, error: outcome.error });
          return;
        }
        if (outcome.kind === "conflict") {
          ctx.json(ctx.res, 409, { code: outcome.code, error: outcome.error });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F27_FEATURE_ID,
          record: outcome.record,
          event: outcome.event,
        });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteSync(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "SCIM sync record not found." });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F27_FEATURE_ID,
          deleted: true,
          id,
        });
        return;
      }
    }

    return PASS;
  };
}

export const ssoScimRoutes: RouteHandler = createSsoScimRoute();
