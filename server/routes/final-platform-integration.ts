import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch8Route,
  getSharedBatch8Db,
  writeSseStream,
} from "../prod/batch8-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";
import {
  CreatePlatformBindingSchema,
  F40_ALIAS_BASE,
  F40_API_BASE,
  UpdatePlatformBindingSchema,
  VerifyBindingAttestationSchema,
} from "../../platform/integration/final_platform_integration_schema.ts";
import {
  FinalPlatformIntegrationService,
  type FinalPlatformIntegrationServiceOptions,
} from "../../platform/integration/final_platform_integration_service.ts";

const READ_PERMISSIONS = ["platform:integration:read"] as const;
const WRITE_PERMISSIONS = ["platform:integration:write"] as const;

export interface CreatePlatformIntegrationRouteOptions extends FinalPlatformIntegrationServiceOptions {
  db?: DatabaseSync;
  service?: FinalPlatformIntegrationService;
}

function matchBasePath(pathname: string): string | null {
  for (const base of [F40_API_BASE, F40_ALIAS_BASE]) {
    if (pathname === base) {
      return "/";
    }
    if (pathname.startsWith(`${base}/`)) {
      return pathname.slice(base.length);
    }
  }
  return null;
}

export function createPlatformIntegrationRoute(
  options?: CreatePlatformIntegrationRouteOptions,
): RouteHandler {
  let cachedService: FinalPlatformIntegrationService | null = options?.service ?? null;
  let cachedDb: DatabaseSync | null = options?.db ?? null;

  const resolveDeps = (): { db: DatabaseSync; service: FinalPlatformIntegrationService } => {
    if (!cachedDb) {
      cachedDb = getSharedBatch8Db(options?.env ?? process.env);
    }
    if (!cachedService) {
      cachedService = new FinalPlatformIntegrationService(cachedDb, options);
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
      const auth = authenticateBatch8Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth());
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch8Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    if (method === "POST" && subPath === "/attestation/verify") {
      const auth = authenticateBatch8Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;

      const rawBody = await ctx.readBody(ctx.req);
      const parsed = VerifyBindingAttestationSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "INVALID_REQUEST",
          error: "Invalid binding attestation verification payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.verifyBindingAttestation(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        valid: outcome.valid,
        targetPlatform: outcome.targetPlatform,
        waveId: outcome.waveId,
        algorithm: outcome.algorithm,
        event: outcome.event,
      });
      return;
    }

    if (method === "GET" && subPath === "/") {
      const auth = authenticateBatch8Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;

      const limitParam = Number(ctx.url.searchParams.get("limit") ?? "50");
      const offsetParam = Number(ctx.url.searchParams.get("offset") ?? "0");
      const items = service.listBindings(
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
      const auth = authenticateBatch8Route(db, ctx, WRITE_PERMISSIONS);
      if (!auth.ok) return;

      const rawBody = await ctx.readBody(ctx.req);
      const parsed = CreatePlatformBindingSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "INVALID_REQUEST",
          error: "Invalid platform binding creation payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.createBinding(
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
      const auth = authenticateBatch8Route(db, ctx, READ_PERMISSIONS);
      if (!auth.ok) return;

      const bindingId = decodeURIComponent(streamMatch[1]);
      const binding = service.getBinding(auth.principal.tenantId, bindingId);
      if (!binding) {
        ctx.json(ctx.res, 404, {
          code: "BINDING_NOT_FOUND",
          error: `Platform integration binding '${bindingId}' was not found.`,
        });
        return;
      }

      writeSseStream(ctx.res, service.buildStreamFrames(binding));
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const bindingId = decodeURIComponent(idMatch[1]);

      if (method === "GET") {
        const auth = authenticateBatch8Route(db, ctx, READ_PERMISSIONS);
        if (!auth.ok) return;

        const binding = service.getBinding(auth.principal.tenantId, bindingId);
        if (!binding) {
          ctx.json(ctx.res, 404, {
            code: "BINDING_NOT_FOUND",
            error: `Platform integration binding '${bindingId}' was not found.`,
          });
          return;
        }
        ctx.json(ctx.res, 200, { record: binding });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch8Route(db, ctx, WRITE_PERMISSIONS);
        if (!auth.ok) return;

        const rawBody = await ctx.readBody(ctx.req);
        const parsed = UpdatePlatformBindingSchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "INVALID_REQUEST",
            error: "Invalid platform binding update payload.",
            issues: parsed.error.issues,
          });
          return;
        }

        const outcome = service.updateBinding(auth.principal.tenantId, bindingId, parsed.data);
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
        const auth = authenticateBatch8Route(db, ctx, WRITE_PERMISSIONS);
        if (!auth.ok) return;

        const outcome = service.deleteBinding(auth.principal.tenantId, bindingId);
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

export const platformIntegrationRoutes: RouteHandler = createPlatformIntegrationRoute();
