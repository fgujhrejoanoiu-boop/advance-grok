import type { DatabaseSync } from "node:sqlite";
import {
  CreateNlExecutionSchema,
  F80_ALIAS_BASE,
  F80_API_BASE,
  F80_FEATURE_ID,
  UpdateNlExecutionSchema,
  VerifyNlExecutionReceiptSchema,
} from "../../agent/nl-execution/autonomous_natural_language_ai_execution_schema.ts";
import { NlAiExecutionService } from "../../agent/nl-execution/autonomous_natural_language_ai_execution_service.ts";
import {
  authenticateBatch16Route,
  getSharedBatch16Db,
  writeSseStream,
} from "../prod/batch16-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function stripBase(pathname: string): string | null {
  if (pathname === F80_API_BASE || pathname.startsWith(`${F80_API_BASE}/`)) {
    return pathname.slice(F80_API_BASE.length) || "/";
  }
  if (pathname === F80_ALIAS_BASE || pathname.startsWith(`${F80_ALIAS_BASE}/`)) {
    return pathname.slice(F80_ALIAS_BASE.length) || "/";
  }
  return null;
}

export function createNlAiExecutionRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  let cachedDb: DatabaseSync | null = deps?.db ?? null;
  let cachedService: NlAiExecutionService | null = null;
  const getRuntime = () => {
    if (!cachedDb) cachedDb = getSharedBatch16Db(deps?.env);
    if (!cachedService) {
      cachedService = new NlAiExecutionService(cachedDb, {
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
      const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { ok: true, data: service.getHealth() });
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, {
        ok: true,
        data: service.verifyAuditChain(auth.principal.tenantId),
      });
      return;
    }

    if (method === "POST" && subPath === "/receipt/verify") {
      const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const parsed = VerifyNlExecutionReceiptSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          ok: false,
          error: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }
      const valid = service.verifyReceipt(
        auth.principal.tenantId,
        parsed.data.goalSummary,
        parsed.data.plannedSteps,
        parsed.data.executionReceiptHmac,
      );
      if (!valid) {
        ctx.json(ctx.res, 401, {
          ok: false,
          valid: false,
          error: "INVALID_EXECUTION_RECEIPT",
        });
        return;
      }
      ctx.json(ctx.res, 200, { ok: true, valid: true });
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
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
      const auth = authenticateBatch16Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const parsed = CreateNlExecutionSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          ok: false,
          error: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }
      const outcome = service.planExecution(auth.principal.tenantId, parsed.data);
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
      const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const record = service.getById(auth.principal.tenantId, streamMatch[1]);
      if (!record) {
        ctx.json(ctx.res, 404, { ok: false, error: "NOT_FOUND" });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${record.id}-plan`,
          event: "nl_ai_execution.planned",
          data: {
            featureId: F80_FEATURE_ID,
            id: record.id,
            goalSummary: record.goalSummary,
            plannedSteps: record.plannedSteps,
            guardrailStatus: record.guardrailStatus,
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
        const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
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
        const auth = authenticateBatch16Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        let raw: unknown;
        try {
          raw = JSON.parse(await ctx.readBody(ctx.req));
        } catch {
          ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
          return;
        }
        const parsed = UpdateNlExecutionSchema.safeParse(raw);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            ok: false,
            error: "VALIDATION_ERROR",
            issues: parsed.error.issues,
          });
          return;
        }
        const updated = service.updateStatus(
          auth.principal.tenantId,
          id,
          parsed.data.expectedVersion,
          parsed.data.status,
          parsed.data.notes,
        );
        if ("error" in updated) {
          ctx.json(ctx.res, updated.status, { ok: false, error: updated.error });
          return;
        }
        ctx.json(ctx.res, 200, { ok: true, data: updated.record });
        return;
      }
      if (method === "DELETE") {
        const auth = authenticateBatch16Route(db, ctx, ["r15:write"]);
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

export const nlAiExecutionRoutes: RouteHandler = createNlAiExecutionRoute();
