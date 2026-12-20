import type { DatabaseSync } from "node:sqlite";
import {
  F26_ALIAS_BASE,
  F26_API_BASE,
  F26_FEATURE_ID,
  InboundReplySchema,
  SendBrandedEmailSchema,
  UpdateEmailDeliverySchema,
} from "../../comms/email/r25_branded_email_edge_inbound_reply_pipe_schema.ts";
import { BrandedEmailEdgeService } from "../../comms/email/r25_branded_email_edge_inbound_reply_pipe_service.ts";
import {
  authenticateBatch6Route,
  getSharedBatch6Db,
  writeSseStream,
} from "../prod/batch6-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function stripBase(pathname: string): string | null {
  if (pathname === F26_API_BASE || pathname.startsWith(`${F26_API_BASE}/`)) {
    return pathname.slice(F26_API_BASE.length) || "/";
  }
  if (pathname === F26_ALIAS_BASE || pathname.startsWith(`${F26_ALIAS_BASE}/`)) {
    return pathname.slice(F26_ALIAS_BASE.length) || "/";
  }
  return null;
}

export function createBrandedEmailEdgeRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  let cachedDb: DatabaseSync | null = deps?.db ?? null;
  let cachedService: BrandedEmailEdgeService | null = null;
  const getRuntime = () => {
    if (!cachedDb) cachedDb = getSharedBatch6Db(deps?.env);
    if (!cachedService) {
      cachedService = new BrandedEmailEdgeService(cachedDb, {
        env: deps?.env,
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext) => {
    const subPath = stripBase(ctx.url.pathname);
    if (subPath === null) {
      return PASS;
    }
    const { db, service } = getRuntime();

    const method = ctx.method.toUpperCase();

    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { ok: true, data: service.getHealth() });
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const report = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, { ok: true, data: report });
      return;
    }

    if (method === "GET" && subPath === "/dkim/public-key") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, { ok: true, data: { pem: service.getDkimPublicKeyPem() } });
      return;
    }

    if (method === "POST" && subPath === "/inbound") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const parsed = InboundReplySchema.safeParse(raw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const res = service.ingestInboundReply(auth.principal.tenantId, parsed.data);
      if (res.status !== 201) {
        ctx.json(ctx.res, res.status, { ok: false, error: res.error });
        return;
      }
      ctx.json(ctx.res, 201, {
        ok: true,
        data: res.record,
        threadId: res.threadId,
        dkimVerified: res.dkimVerified,
      });
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limit = Number(ctx.url.searchParams.get("limit") ?? "20");
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const page = service.listByTenant(auth.principal.tenantId, Number.isFinite(limit) ? limit : 20, cursor);
      ctx.json(ctx.res, 200, { ok: true, data: page.items, nextCursor: page.nextCursor });
      return;
    }

    if (method === "POST" && subPath === "/") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
        return;
      }
      const parsed = SendBrandedEmailSchema.safeParse(raw);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
        return;
      }
      const outcome = service.sendBrandedEmail(auth.principal.tenantId, parsed.data);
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
        replyToToken: outcome.replyToToken,
        event: outcome.event,
      });
      return;
    }

    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const record = service.getById(auth.principal.tenantId, streamMatch[1]);
      if (!record) {
        ctx.json(ctx.res, 404, { ok: false, error: "NOT_FOUND" });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${record.id}-evt`,
          event: "email.delivery",
          data: {
            featureId: F26_FEATURE_ID,
            id: record.id,
            status: record.status,
            enqueueMs: record.enqueueMs,
          },
        },
      ]);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const id = idMatch[1];
      if (method === "GET") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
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
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        let raw: unknown;
        try {
          raw = JSON.parse(await ctx.readBody(ctx.req));
        } catch {
          ctx.json(ctx.res, 400, { ok: false, error: "INVALID_JSON" });
          return;
        }
        const parsed = UpdateEmailDeliverySchema.safeParse(raw);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, { ok: false, error: "VALIDATION_ERROR", issues: parsed.error.issues });
          return;
        }
        const updated = service.updateStatus(
          auth.principal.tenantId,
          id,
          parsed.data.expectedVersion,
          parsed.data.status,
        );
        if ("error" in updated) {
          ctx.json(ctx.res, updated.status, { ok: false, error: updated.error });
          return;
        }
        ctx.json(ctx.res, 200, { ok: true, data: updated.record });
        return;
      }
      if (method === "DELETE") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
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

export const brandedEmailEdgeRoutes: RouteHandler = createBrandedEmailEdgeRoute();
