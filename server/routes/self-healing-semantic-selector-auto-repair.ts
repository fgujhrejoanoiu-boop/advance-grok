import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch9Route,
  getSharedBatch9Db,
  writeSseStream,
} from "../prod/batch9-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";
import {
  CreateSelectorRepairSchema,
  F43_ALIAS_BASE,
  F43_API_BASE,
  UpdateSelectorRepairSchema,
  VerifyRepairReceiptSchema,
} from "../../core/selector-heal/self_healing_semantic_selector_auto_repair_schema.ts";
import {
  SelectorAutoRepairService,
  type SelectorAutoRepairServiceOptions,
} from "../../core/selector-heal/self_healing_semantic_selector_auto_repair_service.ts";

const READ_PERMISSIONS = ["selector:repair:read"] as const;
const WRITE_PERMISSIONS = ["selector:repair:write"] as const;

export interface CreateSelectorAutoRepairRouteOptions extends SelectorAutoRepairServiceOptions {
  db?: DatabaseSync;
  service?: SelectorAutoRepairService;
}

function matchBasePath(pathname: string): string | null {
  for (const base of [F43_API_BASE, F43_ALIAS_BASE]) {
    if (pathname === base) {
      return "/";
    }
    if (pathname.startsWith(`${base}/`)) {
      return pathname.slice(base.length);
    }
  }
  return null;
}

export function createSelectorAutoRepairRoute(
  options?: CreateSelectorAutoRepairRouteOptions,
): RouteHandler {
  let cachedService: SelectorAutoRepairService | null = options?.service ?? null;
  let cachedDb: DatabaseSync | null = options?.db ?? null;

  const resolveDeps = (): { db: DatabaseSync; service: SelectorAutoRepairService } => {
    if (!cachedDb) {
      cachedDb = getSharedBatch9Db(options?.env ?? process.env);
    }
    if (!cachedService) {
      cachedService = new SelectorAutoRepairService(cachedDb, options);
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subPath = matchBasePath(ctx.path);
    if (subPath === null) {
      return PASS;
    }

    const { db, service } = resolveDeps();
    const method = ctx.method.toUpperCase();

    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch9Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth());
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch9Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    if (method === "POST" && subPath === "/receipt/verify") {
      const auth = authenticateBatch9Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;

      const rawBody = await ctx.readBody(ctx.req);
      const parsed = VerifyRepairReceiptSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "INVALID_REQUEST",
          error: "Invalid repair receipt verification payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.verifyRepairReceipt(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        valid: outcome.valid,
        brokenSelector: outcome.brokenSelector,
        repairedSelector: outcome.repairedSelector,
        algorithm: outcome.algorithm,
        event: outcome.event,
      });
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch9Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;

      const limitParam = Number(ctx.url.searchParams.get("limit") ?? "50");
      const offsetParam = Number(ctx.url.searchParams.get("offset") ?? "0");
      const items = service.listRepairs(
        auth.principal.tenantId,
        Number.isFinite(limitParam) ? limitParam : 50,
        Number.isFinite(offsetParam) ? offsetParam : 0,
      );
      ctx.json(ctx.res, 200, {
        items,
        count: items.length,
        usageTotal: service.getUsageTotal(auth.principal.tenantId),
      });
      return;
    }

    if (method === "POST" && subPath === "/") {
      const auth = authenticateBatch9Route(db, ctx, WRITE_PERMISSIONS);
      if (!auth.ok) return;

      const rawBody = await ctx.readBody(ctx.req);
      const parsed = CreateSelectorRepairSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "INVALID_REQUEST",
          error: "Invalid selector auto-repair creation payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.createRepair(
        auth.principal.tenantId,
        auth.principal.actorId,
        parsed.data,
      );
      if (!outcome.ok) {
        if (outcome.status === 429 && outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(
          ctx.res,
          outcome.status,
          outcome.envelope ?? {
            code: outcome.code,
            error: outcome.error,
            retryAfterSec: outcome.retryAfterSec,
            details: outcome.details,
          },
        );
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        record: outcome.record,
        replayed: outcome.replayed,
        event: outcome.event,
      });
      return;
    }

    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch9Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;

      const repairId = decodeURIComponent(streamMatch[1]);
      const repair = service.getRepair(auth.principal.tenantId, repairId);
      if (!repair) {
        ctx.json(ctx.res, 404, {
          code: "REPAIR_NOT_FOUND",
          error: `Selector auto-repair '${repairId}' was not found.`,
        });
        return;
      }

      writeSseStream(ctx.res, service.buildStreamFrames(repair));
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const repairId = decodeURIComponent(idMatch[1]);

      if (method === "GET") {
        const auth = authenticateBatch9Route(db, ctx, READ_PERMISSIONS);
        if (!auth.ok) return;

        const repair = service.getRepair(auth.principal.tenantId, repairId);
        if (!repair) {
          ctx.json(ctx.res, 404, {
            code: "REPAIR_NOT_FOUND",
            error: `Selector auto-repair '${repairId}' was not found.`,
          });
          return;
        }
        ctx.json(ctx.res, 200, { record: repair });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch9Route(db, ctx, WRITE_PERMISSIONS);
        if (!auth.ok) return;

        const rawBody = await ctx.readBody(ctx.req);
        const parsed = UpdateSelectorRepairSchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "INVALID_REQUEST",
            error: "Invalid selector auto-repair update payload.",
            issues: parsed.error.issues,
          });
          return;
        }

        const outcome = service.updateRepair(auth.principal.tenantId, repairId, parsed.data);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }
        ctx.json(ctx.res, 200, { record: outcome.record });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch9Route(db, ctx, WRITE_PERMISSIONS);
        if (!auth.ok) return;

        const outcome = service.deleteRepair(auth.principal.tenantId, repairId);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id: outcome.deletedId });
        return;
      }
    }

    return PASS;
  };
}

export const selectorAutoRepairRoutes: RouteHandler = createSelectorAutoRepairRoute();
