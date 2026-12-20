import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch1Route,
  getSharedBatch4Db,
  writeSseStream,
} from "../prod/batch4-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";
import {
  ContractCompatibilitySchema,
  CreateApiKeyGrantSchema,
  F16_ALIAS_BASE,
  F16_API_BASE,
  F16_EVENT_TYPE,
  UpdateApiKeyGrantSchema,
  VerifyApiKeyGrantSchema,
} from "../../sdk/v1/frozen_v1_0_openapi_grpc_typed_client_sdks_schema.ts";
import { FrozenSdkContractService } from "../../sdk/v1/frozen_v1_0_openapi_grpc_typed_client_sdks_service.ts";

function stripBase(pathname: string): string | null {
  for (const prefix of [F16_API_BASE, F16_ALIAS_BASE]) {
    if (pathname === prefix) {
      return "/";
    }
    if (pathname.startsWith(`${prefix}/`)) {
      return pathname.slice(prefix.length);
    }
  }
  return null;
}

export function createFrozenSdkContractRoute(deps?: {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}): RouteHandler {
  let service: FrozenSdkContractService | null = null;
  let boundDb: DatabaseSync | null = deps?.db ?? null;

  const ensureService = (): { db: DatabaseSync; svc: FrozenSdkContractService } => {
    const db = boundDb ?? getSharedBatch4Db(deps?.env);
    if (boundDb === null) {
      boundDb = db;
    }
    if (service === null) {
      service = new FrozenSdkContractService(db, {
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db, svc: service };
  };

  return async (ctx: RouteContext) => {
    const subPath = stripBase(ctx.url.pathname);
    if (subPath === null) {
      return PASS;
    }

    const { db, svc } = ensureService();
    const method = ctx.method.toUpperCase();

    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      ctx.json(ctx.res, 200, svc.healthSnapshot());
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      ctx.json(ctx.res, 200, svc.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    if (method === "GET" && subPath === "/spec") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      ctx.json(ctx.res, 200, svc.generateFrozenSpec());
      return;
    }

    if (method === "POST" && subPath === "/compatibility") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      const body = JSON.parse((await ctx.readBody(ctx.req)) || "{}") as Record<string, unknown>;
      const parsed = ContractCompatibilitySchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid compatibility payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      ctx.json(ctx.res, 200, svc.checkBackwardCompatibility(parsed.data));
      return;
    }

    if (method === "POST" && subPath === "/verify-key") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      const body = JSON.parse((await ctx.readBody(ctx.req)) || "{}") as Record<string, unknown>;
      const parsed = VerifyApiKeyGrantSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid key verification payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const result = svc.verifyIssuedKey(auth.principal.tenantId, parsed.data);
      ctx.json(ctx.res, result.valid ? 200 : 401, result);
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      const limitRaw = ctx.url.searchParams.get("limit");
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 20;
      const page = svc.listGrants(
        auth.principal.tenantId,
        Number.isFinite(limit) ? limit : 20,
        cursor,
      );
      ctx.json(ctx.res, 200, page);
      return;
    }

    if (method === "POST" && subPath === "/") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) {
        return;
      }
      const rawBody = JSON.parse((await ctx.readBody(ctx.req)) || "{}") as Record<string, unknown>;
      const headerIdem = ctx.req.headers["idempotency-key"];
      const merged = {
        ...rawBody,
        ...(typeof headerIdem === "string" && headerIdem.trim().length > 0
          ? { idempotencyKey: headerIdem.trim() }
          : {}),
      };
      const parsed = CreateApiKeyGrantSchema.safeParse(merged);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid API key grant payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const res = svc.createGrant(auth.principal.tenantId, parsed.data);
      if (!res.ok) {
        ctx.json(ctx.res, res.status, { code: res.code, error: res.error });
        return;
      }
      ctx.json(ctx.res, res.status, res.data);
      return;
    }

    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      const grant = svc.getGrant(auth.principal.tenantId, streamMatch[1]!);
      if (!grant) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "API key grant not found." });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${grant.id}:1`,
          event: F16_EVENT_TYPE,
          data: { phase: "spec_frozen", grantId: grant.id, contractVersion: grant.contractVersion },
        },
        {
          id: `${grant.id}:2`,
          event: F16_EVENT_TYPE,
          data: { phase: "completed", grantId: grant.id, auditChecksum: grant.auditChecksum },
        },
      ]);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (!idMatch) {
      return PASS;
    }
    const grantId = idMatch[1]!;

    if (method === "GET") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) {
        return;
      }
      const grant = svc.getGrant(auth.principal.tenantId, grantId);
      if (!grant) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "API key grant not found." });
        return;
      }
      ctx.json(ctx.res, 200, grant);
      return;
    }

    if (method === "PATCH") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) {
        return;
      }
      const body = JSON.parse((await ctx.readBody(ctx.req)) || "{}") as Record<string, unknown>;
      const parsed = UpdateApiKeyGrantSchema.safeParse(body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid grant update payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const res = svc.updateGrant(auth.principal.tenantId, grantId, parsed.data);
      if (!res.ok) {
        ctx.json(ctx.res, res.status, { code: res.code, error: res.error });
        return;
      }
      ctx.json(ctx.res, res.status, res.data);
      return;
    }

    if (method === "DELETE") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) {
        return;
      }
      const deleted = svc.deleteGrant(auth.principal.tenantId, grantId);
      if (!deleted) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "API key grant not found." });
        return;
      }
      ctx.json(ctx.res, 200, { deleted: true, id: grantId });
      return;
    }

    return PASS;
  };
}

export const frozenSdkContractRoutes: RouteHandler = createFrozenSdkContractRoute();
