import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch16Route,
  getSharedBatch16Db,
  writeSseStream,
} from "../prod/batch16-runtime.ts";
import {
  CreateHarEvalSchema,
  F77_ALIAS_BASE,
  F77_API_BASE,
  F77_FEATURE_ID,
  UpdateHarEvalSchema,
  VerifyHarEvalReceiptSchema,
} from "../../core/eval-harness/recorded_har_offline_agent_eval_harness_schema.ts";
import { HarEvalHarnessService } from "../../core/eval-harness/recorded_har_offline_agent_eval_harness_service.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface HarEvalHarnessRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function sendJson(ctx: RouteContext, status: number, payload: unknown): void {
  ctx.res.setHeader("Cache-Control", "no-store");
  ctx.res.setHeader("Content-Type", "application/json; charset=utf-8");
  ctx.res.statusCode = status;
  ctx.res.end(JSON.stringify(payload));
}

async function readJsonBody(ctx: RouteContext): Promise<unknown> {
  if (typeof ctx.readBody === "function") {
    const raw = await ctx.readBody();
    return raw ? JSON.parse(raw) : {};
  }
  return {};
}

function matchPath(pathname: string): string | null {
  if (pathname === F77_API_BASE || pathname.startsWith(`${F77_API_BASE}/`)) {
    return pathname.slice(F77_API_BASE.length) || "/";
  }
  if (pathname === F77_ALIAS_BASE || pathname.startsWith(`${F77_ALIAS_BASE}/`)) {
    return pathname.slice(F77_ALIAS_BASE.length) || "/";
  }
  return null;
}

export function createHarEvalHarnessRoute(deps?: HarEvalHarnessRouteDeps): RouteHandler {
  let service: HarEvalHarnessService | null = null;
  const getService = (): { db: DatabaseSync; svc: HarEvalHarnessService } => {
    const db = deps?.db ?? getSharedBatch16Db(deps?.env);
    if (!service) {
      service = new HarEvalHarnessService(db, {
        env: deps?.env,
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db, svc: service };
  };

  return async (ctx: RouteContext) => {
    const url = new URL(ctx.req.url ?? "/", "http://localhost");
    const subPath = matchPath(url.pathname);
    if (subPath === null) return PASS;

    const { db, svc } = getService();
    const method = (ctx.req.method ?? "GET").toUpperCase();

    if (method === "GET" && subPath === "/health") {
      const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      sendJson(ctx, 200, svc.health(auth.principal.tenantId));
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      sendJson(ctx, 200, svc.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    if (method === "POST" && subPath === "/receipt/verify") {
      const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const body = await readJsonBody(ctx);
      const parsed = VerifyHarEvalReceiptSchema.safeParse(body);
      if (!parsed.success) {
        sendJson(ctx, 400, { code: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const valid = svc.verifyReceipt(auth.principal.tenantId, parsed.data);
      sendJson(ctx, valid ? 200 : 401, { valid, featureId: F77_FEATURE_ID });
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limit = Number(url.searchParams.get("limit") ?? "20");
      const cursor = url.searchParams.get("cursor") ?? undefined;
      sendJson(ctx, 200, svc.listByTenant(auth.principal.tenantId, limit, cursor));
      return;
    }

    if (method === "POST" && subPath === "/") {
      const auth = authenticateBatch16Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const rawBody = await readJsonBody(ctx);
      const bodyObj =
        rawBody && typeof rawBody === "object" ? (rawBody as Record<string, unknown>) : {};
      const idemHeader = ctx.req.headers["idempotency-key"];
      const merged =
        typeof idemHeader === "string" && !bodyObj.idempotencyKey
          ? { ...bodyObj, idempotencyKey: idemHeader }
          : bodyObj;
      const parsed = CreateHarEvalSchema.safeParse(merged);
      if (!parsed.success) {
        sendJson(ctx, 400, { code: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const outcome = svc.runOfflineEval(auth.principal.tenantId, parsed.data);
      if ("error" in outcome) {
        sendJson(ctx, outcome.status, outcome.error);
        return;
      }
      sendJson(ctx, outcome.status, {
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
      const rec = svc.getById(auth.principal.tenantId, streamMatch[1]);
      if (!rec) {
        sendJson(ctx, 404, { code: "NOT_FOUND", message: "HAR eval record not found" });
        return;
      }
      writeSseStream(ctx.res, [
        { event: "eval_snapshot", data: { id: rec.id, passRatePct: rec.passRatePct, status: rec.status } },
        { event: "eval_receipt", data: { evalReceiptHmac: rec.evalReceiptHmac, frozenClockIso: rec.frozenClockIso } },
      ]);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const id = idMatch[1];
      if (method === "GET") {
        const auth = authenticateBatch16Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const rec = svc.getById(auth.principal.tenantId, id);
        if (!rec) {
          sendJson(ctx, 404, { code: "NOT_FOUND", message: "HAR eval record not found" });
          return;
        }
        sendJson(ctx, 200, { data: rec });
        return;
      }
      if (method === "PATCH") {
        const auth = authenticateBatch16Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const body = await readJsonBody(ctx);
        const parsed = UpdateHarEvalSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(ctx, 400, { code: "VALIDATION_ERROR", issues: parsed.error.issues });
          return;
        }
        const outcome = svc.updateStatus(auth.principal.tenantId, id, parsed.data);
        if ("error" in outcome) {
          sendJson(ctx, outcome.status, outcome.error);
          return;
        }
        sendJson(ctx, 200, { data: outcome.record });
        return;
      }
      if (method === "DELETE") {
        const auth = authenticateBatch16Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = svc.deleteRecord(auth.principal.tenantId, id);
        if (!deleted) {
          sendJson(ctx, 404, { code: "NOT_FOUND", message: "HAR eval record not found" });
          return;
        }
        sendJson(ctx, 200, { deleted: true, id });
        return;
      }
    }

    sendJson(ctx, 405, { code: "METHOD_NOT_ALLOWED", message: `Unsupported ${method} ${subPath}` });
  };
}

export const harEvalHarnessRoutes: RouteHandler = createHarEvalHarnessRoute();
