import type { DatabaseSync } from "node:sqlite";
import {
  CreateShadowDomBridgeSchema,
  F54_ALIAS_BASE,
  F54_API_BASE,
  F54_FEATURE_ID,
  UpdateShadowDomBridgeSchema,
  VerifyShadowDomBridgeReceiptSchema,
} from "../../core/shadow-bridge/shadow_dom_iframe_canvas_pdf_bridge_schema.ts";
import { ShadowDomBridgeService } from "../../core/shadow-bridge/shadow_dom_iframe_canvas_pdf_bridge_service.ts";
import {
  authenticateBatch11Route,
  getSharedBatch11Db,
  writeSseStream,
} from "../prod/batch11-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function stripBase(pathname: string): string | null {
  if (pathname === F54_API_BASE || pathname.startsWith(`${F54_API_BASE}/`)) {
    return pathname.slice(F54_API_BASE.length) || "/";
  }
  if (pathname === F54_ALIAS_BASE || pathname.startsWith(`${F54_ALIAS_BASE}/`)) {
    return pathname.slice(F54_ALIAS_BASE.length) || "/";
  }
  return null;
}

export function createShadowDomBridgeRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  let cachedDb: DatabaseSync | null = deps?.db ?? null;
  let cachedService: ShadowDomBridgeService | null = null;
  const getRuntime = () => {
    if (!cachedDb) cachedDb = getSharedBatch11Db(deps?.env);
    if (!cachedService) {
      cachedService = new ShadowDomBridgeService(cachedDb, {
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
      const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { ok: true, data: service.getHealth() });
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { ok: true, data: service.verifyAuditChain(auth.principal.tenantId) });
      return;
    }

    if (method === "POST" && subPath === "/receipt/verify") {
      const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const parsed = VerifyShadowDomBridgeReceiptSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const valid = service.verifyReceipt(
        auth.principal.tenantId,
        parsed.data.erpOrigin,
        parsed.data.framesPierced,
        parsed.data.canvasCropsCount,
        parsed.data.resolveSuccessRate,
        parsed.data.bridgeReceiptHmac,
      );
      if (!valid) {
        ctx.json(ctx.res, 401, { ok: false, valid: false, error: "INVALID_BRIDGE_RECEIPT" });
        return;
      }
      ctx.json(ctx.res, 200, { ok: true, valid: true });
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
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
      const auth = authenticateBatch11Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const parsed = CreateShadowDomBridgeSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const outcome = service.createBridge(auth.principal.tenantId, parsed.data);
      if ("error" in outcome) {
        const body: Record<string, unknown> = { ok: false, error: outcome.error };
        if (outcome.ses2) {
          body.ses2 = outcome.ses2;
        }
        if (outcome.blockedFrames) {
          body.blockedFrames = outcome.blockedFrames;
        }
        ctx.json(ctx.res, outcome.status, body);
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
      const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const record = service.getById(auth.principal.tenantId, streamMatch[1]);
      if (!record) {
        ctx.json(ctx.res, 404, { ok: false, error: "NOT_FOUND" });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${record.id}-bridge`,
          event: "shadow_dom_bridge.resolved",
          data: {
            featureId: F54_FEATURE_ID,
            id: record.id,
            erpOrigin: record.erpOrigin,
            framesPierced: record.framesPierced,
            canvasCropsCount: record.canvasCropsCount,
            resolveSuccessRate: record.resolveSuccessRate,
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
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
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
        const auth = authenticateBatch11Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        let raw: unknown;
        try {
          raw = JSON.parse(await ctx.readBody(ctx.req));
        } catch {
          ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
          return;
        }
        const parsed = UpdateShadowDomBridgeSchema.safeParse(raw);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
          return;
        }
        const updated = service.updateStatus(
          auth.principal.tenantId,
          id,
          parsed.data.expectedVersion,
          parsed.data.status,
          parsed.data.bridgeNotes,
        );
        if ("error" in updated) {
          ctx.json(ctx.res, updated.status, { ok: false, error: updated.error });
          return;
        }
        ctx.json(ctx.res, 200, { ok: true, data: updated.record });
        return;
      }
      if (method === "DELETE") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:write"]);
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

export const shadowDomBridgeRoutes: RouteHandler = createShadowDomBridgeRoute();
