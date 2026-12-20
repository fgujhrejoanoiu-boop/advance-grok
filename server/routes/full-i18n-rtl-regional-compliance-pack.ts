import type { DatabaseSync } from "node:sqlite";
import {
  CreateI18nBundleSchema,
  F33_ALIAS_BASE,
  F33_API_BASE,
  F33_CONTRACT,
  F33_FEATURE_ID,
  FormatIcuMessageSchema,
  UpdateI18nBundleSchema,
} from "../../ux/i18n/full_i18n_rtl_regional_compliance_pack_schema.ts";
import { I18nComplianceService } from "../../ux/i18n/full_i18n_rtl_regional_compliance_pack_service.ts";
import {
  authenticateBatch7Route,
  getSharedBatch7Db,
  writeSseStream,
} from "../prod/batch7-runtime.ts";
import { PASS, type RouteHandler } from "./pass.ts";

function extractSubpath(pathname: string): string | null {
  if (pathname === F33_API_BASE || pathname.startsWith(`${F33_API_BASE}/`)) {
    return pathname.slice(F33_API_BASE.length);
  }
  if (pathname === F33_ALIAS_BASE || pathname.startsWith(`${F33_ALIAS_BASE}/`)) {
    return pathname.slice(F33_ALIAS_BASE.length);
  }
  return null;
}

export function createI18nComplianceRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  let service: I18nComplianceService | null = null;
  let activeDb: DatabaseSync | null = null;

  const ensureInitialized = (): { db: DatabaseSync; svc: I18nComplianceService } => {
    if (activeDb === null || service === null) {
      const env = deps?.env ?? process.env;
      activeDb = deps?.db ?? getSharedBatch7Db(env);
      service = new I18nComplianceService({
        db: activeDb,
        env,
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db: activeDb, svc: service };
  };

  return async (ctx) => {
    const subpath = extractSubpath(ctx.path);
    if (subpath === null) {
      return PASS;
    }

    const { db, svc } = ensureInitialized();

    // GET .../health | .../healthz
    if (ctx.method === "GET" && (subpath === "/health" || subpath === "/healthz")) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, {
        schemaVersion: F33_CONTRACT,
        ...svc.getHealth(),
      });
      return;
    }

    // GET .../audit/verify
    if (ctx.method === "GET" && subpath === "/audit/verify") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const result = svc.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, result.valid ? 200 : 500, {
        schemaVersion: F33_CONTRACT,
        featureId: F33_FEATURE_ID,
        ...result,
      });
      return;
    }

    // POST .../format
    if (ctx.method === "POST" && subpath === "/format") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const rawBody = await ctx.readBody(ctx.req);
      const parsed = FormatIcuMessageSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "INVALID_REQUEST",
          error: "Invalid ICU format payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const outcome = svc.formatMessage(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        if (outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }
      ctx.json(ctx.res, outcome.status, {
        schemaVersion: F33_CONTRACT,
        featureId: F33_FEATURE_ID,
        ...outcome.data,
      });
      return;
    }

    // GET ... (list bundles)
    if (ctx.method === "GET" && (subpath === "" || subpath === "/")) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limitParam = ctx.url.searchParams.get("limit");
      const limit = limitParam ? Number(limitParam) : 50;
      const locale = ctx.url.searchParams.get("locale") ?? undefined;
      const items = svc.listBundles(
        auth.principal.tenantId,
        Number.isFinite(limit) ? limit : 50,
        locale,
      );
      ctx.json(ctx.res, 200, {
        schemaVersion: F33_CONTRACT,
        featureId: F33_FEATURE_ID,
        items,
      });
      return;
    }

    // POST ... (publish bundle)
    if (ctx.method === "POST" && (subpath === "" || subpath === "/")) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const rawBody = await ctx.readBody(ctx.req);
      const parsed = CreateI18nBundleSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "INVALID_REQUEST",
          error: "Invalid i18n bundle payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const outcome = svc.publishBundle(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        if (outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
          ...(outcome.ses2 ? { ses2: outcome.ses2 } : {}),
        });
        return;
      }
      ctx.json(ctx.res, outcome.status, {
        schemaVersion: F33_CONTRACT,
        featureId: F33_FEATURE_ID,
        id: outcome.data.record.id,
        replayed: outcome.data.replayed,
        record: outcome.data.record,
        event: outcome.data.event,
        ...(outcome.data.ses2Warning ? { ses2: outcome.data.ses2Warning } : {}),
      });
      return;
    }

    // GET .../:id/stream (SSE)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subpath);
    if (ctx.method === "GET" && streamMatch) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const id = decodeURIComponent(streamMatch[1] ?? "");
      const outcome = svc.getBundle(auth.principal.tenantId, id);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }
      const record = outcome.data;
      writeSseStream(ctx.res, [
        {
          id: `${record.id}:1`,
          event: "bundle.snapshot",
          data: {
            id: record.id,
            locale: record.locale,
            direction: record.direction,
            complianceRegime: record.complianceRegime,
            gzipBytes: record.gzipBytes,
            status: record.status,
            version: record.version,
          },
        },
        {
          id: `${record.id}:2`,
          event: "bundle.compliance",
          data: record.result.compliancePolicy,
        },
        {
          id: `${record.id}:3`,
          event: "bundle.complete",
          data: {
            id: record.id,
            auditChecksum: record.auditChecksum,
            slaMet: record.result.slaMet,
          },
        },
      ]);
      return;
    }

    // .../:id (GET, PATCH, DELETE)
    const idMatch = /^\/([^/]+)$/.exec(subpath);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1] ?? "");
      if (ctx.method === "GET") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const outcome = svc.getBundle(auth.principal.tenantId, id);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          schemaVersion: F33_CONTRACT,
          featureId: F33_FEATURE_ID,
          record: outcome.data,
        });
        return;
      }

      if (ctx.method === "PATCH") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const rawBody = await ctx.readBody(ctx.req);
        const parsed = UpdateI18nBundleSchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "INVALID_REQUEST",
            error: "Invalid i18n bundle update payload.",
            issues: parsed.error.issues,
          });
          return;
        }
        const outcome = svc.updateBundle(auth.principal.tenantId, id, parsed.data);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          schemaVersion: F33_CONTRACT,
          featureId: F33_FEATURE_ID,
          record: outcome.data,
        });
        return;
      }

      if (ctx.method === "DELETE") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const outcome = svc.deleteBundle(auth.principal.tenantId, id);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          schemaVersion: F33_CONTRACT,
          featureId: F33_FEATURE_ID,
          ...outcome.data,
        });
        return;
      }
    }

    return PASS;
  };
}

export const i18nComplianceRoutes: RouteHandler = createI18nComplianceRoute();
