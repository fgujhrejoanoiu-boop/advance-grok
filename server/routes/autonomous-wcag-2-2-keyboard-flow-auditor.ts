import type { DatabaseSync } from "node:sqlite";
import {
  CreateWcagAuditSchema,
  F64_ALIAS_BASE,
  F64_API_BASE,
  F64_FEATURE_ID,
  UpdateWcagAuditSchema,
  VerifyWcagReceiptSchema,
} from "../../core/wcag-auditor/autonomous_wcag_2_2_keyboard_flow_auditor_schema.ts";
import { WcagKeyboardAuditorService } from "../../core/wcag-auditor/autonomous_wcag_2_2_keyboard_flow_auditor_service.ts";
import {
  authenticateBatch13Route,
  getSharedBatch13Db,
  writeSseStream,
} from "../prod/batch13-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function stripBase(pathname: string): string | null {
  if (pathname === F64_API_BASE || pathname.startsWith(`${F64_API_BASE}/`)) {
    return pathname.slice(F64_API_BASE.length) || "/";
  }
  if (pathname === F64_ALIAS_BASE || pathname.startsWith(`${F64_ALIAS_BASE}/`)) {
    return pathname.slice(F64_ALIAS_BASE.length) || "/";
  }
  return null;
}

export function createWcagKeyboardAuditorRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  let cachedDb: DatabaseSync | null = deps?.db ?? null;
  let cachedService: WcagKeyboardAuditorService | null = null;
  const getRuntime = () => {
    if (!cachedDb) cachedDb = getSharedBatch13Db(deps?.env);
    if (!cachedService) {
      cachedService = new WcagKeyboardAuditorService(cachedDb, {
        env: deps?.env,
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext) => {
    const subPath = stripBase(ctx.url.pathname);
    if (subPath === null) return PASS;

    const { db, service } = getRuntime();
    const method = ctx.method.toUpperCase();

    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch13Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { ok: true, data: service.getHealth() });
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch13Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { ok: true, data: service.verifyAuditChain(auth.principal.tenantId) });
      return;
    }

    if (method === "POST" && subPath === "/receipt/verify") {
      const auth = authenticateBatch13Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const parsed = VerifyWcagReceiptSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const valid = service.verifyReceipt(
        auth.principal.tenantId,
        parsed.data.targetUrl,
        parsed.data.wcagLevel,
        parsed.data.auditReceiptHmac,
      );
      if (!valid) {
        ctx.json(ctx.res, 401, { ok: false, valid: false, error: "INVALID_WCAG_RECEIPT" });
        return;
      }
      ctx.json(ctx.res, 200, { ok: true, valid: true });
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch13Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limit = Number(ctx.url.searchParams.get("limit") ?? "20");
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const page = service.listByTenant(
        auth.principal.tenantId,
        Number.isFinite(limit) ? limit : 20,
        cursor,
      );
      ctx.json(ctx.res, 200, { ok: true, data: page.items, nextCursor: page.nextCursor });
      return;
    }

    if (method === "POST" && subPath === "/") {
      const auth = authenticateBatch13Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const parsed = CreateWcagAuditSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const outcome = service.runAudit(auth.principal.tenantId, parsed.data);
      if ("error" in outcome) {
        ctx.json(ctx.res, outcome.status, {
          ok: false,
          error: outcome.error,
          ...(outcome.ses2 ? { ses2: outcome.ses2 } : {}),
        });
        return;
      }
      ctx.json(ctx.res, outcome.status, {
        ok: true,
        replayed: outcome.replayed,
        data: outcome.record,
        event: outcome.event,
      });
      return;
    }

    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch13Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const record = service.getById(auth.principal.tenantId, streamMatch[1]);
      if (!record) {
        ctx.json(ctx.res, 404, { ok: false, error: "NOT_FOUND" });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${record.id}-wcag`,
          event: "wcag_audit.completed",
          data: {
            featureId: F64_FEATURE_ID,
            id: record.id,
            targetUrl: record.targetUrl,
            wcagLevel: record.wcagLevel,
            keyboardTrapsFound: record.keyboardTrapsFound,
            ariaViolationsFound: record.ariaViolationsFound,
            status: record.status,
          },
        },
      ]);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const id = idMatch[1];
      if (method === "GET") {
        const auth = authenticateBatch13Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const record = service.getById(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, { ok: false, error: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, { ok: true, data: record });
        return;
      }
      if (method === "PATCH") {
        const auth = authenticateBatch13Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        let raw: unknown;
        try {
          raw = JSON.parse(await ctx.readBody(ctx.req));
        } catch {
          ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
          return;
        }
        const parsed = UpdateWcagAuditSchema.safeParse(raw);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
          return;
        }
        const updated = service.updateStatus(
          auth.principal.tenantId,
          id,
          parsed.data.expectedVersion,
          parsed.data.status,
          parsed.data.remediationNotes,
        );
        if ("error" in updated) {
          ctx.json(ctx.res, updated.status, { ok: false, error: updated.error });
          return;
        }
        ctx.json(ctx.res, 200, { ok: true, data: updated.record });
        return;
      }
      if (method === "DELETE") {
        const auth = authenticateBatch13Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteById(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { ok: false, error: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, { ok: true, deletedId: id });
        return;
      }
    }

    return PASS;
  };
}

export const wcagKeyboardAuditorRoutes: RouteHandler = createWcagKeyboardAuditorRoute();
