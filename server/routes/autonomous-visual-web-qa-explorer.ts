import type { DatabaseSync } from "node:sqlite";
import {
  CreateVisualQaRunSchema,
  F49_ALIAS_BASE,
  F49_API_BASE,
  F49_FEATURE_ID,
  UpdateVisualQaRunSchema,
  VerifyQaReceiptSchema,
} from "../../core/visual-qa/autonomous_visual_web_qa_explorer_schema.ts";
import { VisualQaExplorerService } from "../../core/visual-qa/autonomous_visual_web_qa_explorer_service.ts";
import {
  authenticateBatch10Route,
  getSharedBatch10Db,
  writeSseStream,
} from "../prod/batch10-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function stripBase(pathname: string): string | null {
  if (pathname === F49_API_BASE || pathname.startsWith(`${F49_API_BASE}/`)) {
    return pathname.slice(F49_API_BASE.length) || "/";
  }
  if (pathname === F49_ALIAS_BASE || pathname.startsWith(`${F49_ALIAS_BASE}/`)) {
    return pathname.slice(F49_ALIAS_BASE.length) || "/";
  }
  return null;
}

export function createVisualQaExplorerRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  let cachedDb: DatabaseSync | null = deps?.db ?? null;
  let cachedService: VisualQaExplorerService | null = null;
  const getRuntime = () => {
    if (!cachedDb) cachedDb = getSharedBatch10Db(deps?.env);
    if (!cachedService) {
      cachedService = new VisualQaExplorerService(cachedDb, {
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
      const auth = authenticateBatch10Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { ok: true, data: service.getHealth() });
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch10Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { ok: true, data: service.verifyAuditChain(auth.principal.tenantId) });
      return;
    }

    if (method === "POST" && subPath === "/receipt/verify") {
      const auth = authenticateBatch10Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const parsed = VerifyQaReceiptSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const valid = service.verifyQaReceipt(
        auth.principal.tenantId,
        parsed.data.runId,
        parsed.data.stagingOrigin,
        parsed.data.pagesVisited,
        parsed.data.bugsFound,
        parsed.data.dedupDomHashes,
        parsed.data.qaReceiptHmac,
      );
      if (!valid) {
        ctx.json(ctx.res, 401, { ok: false, valid: false, error: "INVALID_QA_RECEIPT" });
        return;
      }
      ctx.json(ctx.res, 200, { ok: true, valid: true });
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch10Route(db, ctx, ["r15:read"]);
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
      const auth = authenticateBatch10Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const headerIdemKey = ctx.req.headers["idempotency-key"];
      const normalizedRaw =
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        !("idempotencyKey" in raw) &&
        typeof headerIdemKey === "string" &&
        headerIdemKey.trim().length > 0
          ? { ...(raw as Record<string, unknown>), idempotencyKey: headerIdemKey.trim() }
          : raw;
      const parsed = CreateVisualQaRunSchema.safeParse(normalizedRaw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const outcome = service.runExploration(auth.principal.tenantId, parsed.data);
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
      const auth = authenticateBatch10Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const record = service.getById(auth.principal.tenantId, streamMatch[1]);
      if (!record) {
        ctx.json(ctx.res, 404, { ok: false, error: "NOT_FOUND" });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${record.id}-visual-qa`,
          event: "visual_qa.run",
          data: {
            featureId: F49_FEATURE_ID,
            id: record.id,
            stagingOrigin: record.stagingOrigin,
            status: record.status,
            pagesVisited: record.pagesVisited,
            bugsFound: record.bugsFound,
            dedupDomHashes: record.dedupDomHashes,
          },
        },
      ]);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const id = idMatch[1];
      if (method === "GET") {
        const auth = authenticateBatch10Route(db, ctx, ["r15:read"]);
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
        const auth = authenticateBatch10Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        let raw: unknown;
        try {
          raw = JSON.parse(await ctx.readBody(ctx.req));
        } catch {
          ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
          return;
        }
        const parsed = UpdateVisualQaRunSchema.safeParse(raw);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
          return;
        }
        const updated = service.updateStatus(
          auth.principal.tenantId,
          id,
          parsed.data.expectedVersion,
          parsed.data.status,
          parsed.data.triageNotes,
        );
        if ("error" in updated) {
          ctx.json(ctx.res, updated.status, { ok: false, error: updated.error });
          return;
        }
        ctx.json(ctx.res, 200, { ok: true, data: updated.record });
        return;
      }
      if (method === "DELETE") {
        const auth = authenticateBatch10Route(db, ctx, ["r15:write"]);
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

export const visualQaExplorerRoutes: RouteHandler = createVisualQaExplorerRoute();
