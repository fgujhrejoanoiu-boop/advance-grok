import type { DatabaseSync } from "node:sqlite";
import {
  CreateDesktopProfileSchema,
  F39_ALIAS_BASE,
  F39_API_BASE,
  F39_EVENT_TYPE,
  F39_FEATURE_ID,
  UpdateDesktopProfileSchema,
  VerifyUpdaterSchema,
} from "../../apps/desktop/src/companion/standalone_desktop_application_schema.ts";
import {
  DesktopCompanionService,
  type DesktopCompanionServiceOptions,
} from "../../apps/desktop/src/companion/standalone_desktop_application_service.ts";
import {
  authenticateBatch8Route,
  getSharedBatch8Db,
  writeSseStream,
} from "../prod/batch8-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface StandaloneDesktopAppRouteOptions extends DesktopCompanionServiceOptions {
  db?: DatabaseSync;
}

const READ_PERMS = ["desktop:read"] as const;
const WRITE_PERMS = ["desktop:write"] as const;
const DELETE_PERMS = ["desktop:delete"] as const;

function matchBasePath(pathname: string): string | null {
  for (const base of [F39_API_BASE, F39_ALIAS_BASE]) {
    if (pathname === base) {
      return "/";
    }
    if (pathname.startsWith(`${base}/`)) {
      return pathname.slice(base.length);
    }
  }
  return null;
}

async function readJsonBody(ctx: RouteContext): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    const raw = await ctx.readBody(ctx.req);
    if (!raw || raw.trim().length === 0) {
      return { ok: true, data: {} };
    }
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

export function createStandaloneDesktopAppRoute(
  options?: StandaloneDesktopAppRouteOptions,
): RouteHandler {
  let cachedDb: DatabaseSync | null = options?.db ?? null;
  let cachedService: DesktopCompanionService | null = null;

  const getRuntime = (): { db: DatabaseSync; service: DesktopCompanionService } => {
    const db = cachedDb ?? getSharedBatch8Db(options?.env);
    cachedDb = db;
    if (!cachedService) {
      cachedService = new DesktopCompanionService(db, options);
    }
    return { db, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subPath = matchBasePath(ctx.path);
    if (subPath === null) {
      return PASS;
    }

    const { db, service } = getRuntime();
    const method = ctx.method.toUpperCase();

    if ((subPath === "/health" || subPath === "/healthz") && method === "GET") {
      ctx.json(ctx.res, 200, service.getHealth());
      return;
    }

    if (subPath === "/audit/verify" && method === "GET") {
      const auth = authenticateBatch8Route(db, ctx, READ_PERMS);
      if (!auth.ok) return;
      const rl = service.consumeRateLimit(auth.principal.tenantId);
      if (!rl.allowed) {
        ctx.res.setHeader("Retry-After", String(rl.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMITED",
          error: "Too many desktop companion requests.",
          retryAfterSec: rl.retryAfterSec,
        });
        return;
      }
      ctx.json(ctx.res, 200, service.verifyAuditChain(auth.principal.tenantId));
      return;
    }

    if (subPath === "/updater/verify" && method === "POST") {
      const auth = authenticateBatch8Route(db, ctx, READ_PERMS);
      if (!auth.ok) return;
      const rl = service.consumeRateLimit(auth.principal.tenantId);
      if (!rl.allowed) {
        ctx.res.setHeader("Retry-After", String(rl.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMITED",
          error: "Too many desktop companion requests.",
          retryAfterSec: rl.retryAfterSec,
        });
        return;
      }
      const parsedBody = await readJsonBody(ctx);
      if (!parsedBody.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Malformed JSON body." });
        return;
      }
      const validated = VerifyUpdaterSchema.safeParse(parsedBody.data);
      if (!validated.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid updater verification payload.",
          issues: validated.error.issues,
        });
        return;
      }
      const result = service.verifyUpdaterSignature(validated.data);
      ctx.json(ctx.res, result.valid ? 200 : 401, {
        ...result,
        ...(result.valid ? {} : { code: "INVALID_UPDATER_SIGNATURE", error: "HMAC signature mismatch." }),
      });
      return;
    }

    if (subPath === "/" && method === "GET") {
      const auth = authenticateBatch8Route(db, ctx, READ_PERMS);
      if (!auth.ok) return;
      const rl = service.consumeRateLimit(auth.principal.tenantId);
      if (!rl.allowed) {
        ctx.res.setHeader("Retry-After", String(rl.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMITED",
          error: "Too many desktop companion requests.",
          retryAfterSec: rl.retryAfterSec,
        });
        return;
      }
      const limitParam = Number(ctx.url.searchParams.get("limit") ?? "50");
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 50;
      const profiles = service.listProfiles(auth.principal.tenantId, limit);
      ctx.json(ctx.res, 200, { featureId: F39_FEATURE_ID, items: profiles, count: profiles.length });
      return;
    }

    if (subPath === "/" && method === "POST") {
      const auth = authenticateBatch8Route(db, ctx, WRITE_PERMS);
      if (!auth.ok) return;
      const rl = service.consumeRateLimit(auth.principal.tenantId);
      if (!rl.allowed) {
        ctx.res.setHeader("Retry-After", String(rl.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMITED",
          error: "Too many desktop companion requests.",
          retryAfterSec: rl.retryAfterSec,
        });
        return;
      }
      const parsedBody = await readJsonBody(ctx);
      if (!parsedBody.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Malformed JSON body." });
        return;
      }
      const validated = CreateDesktopProfileSchema.safeParse(parsedBody.data);
      if (!validated.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid desktop companion profile payload.",
          issues: validated.error.issues,
        });
        return;
      }
      const outcome = service.createProfile(auth.principal.tenantId, validated.data);
      ctx.json(ctx.res, outcome.status, outcome.body);
      return;
    }

    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (streamMatch && method === "GET") {
      const auth = authenticateBatch8Route(db, ctx, READ_PERMS);
      if (!auth.ok) return;
      const rl = service.consumeRateLimit(auth.principal.tenantId);
      if (!rl.allowed) {
        ctx.res.setHeader("Retry-After", String(rl.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMITED",
          error: "Too many desktop companion requests.",
          retryAfterSec: rl.retryAfterSec,
        });
        return;
      }
      const id = decodeURIComponent(streamMatch[1] ?? "");
      const profile = service.getProfile(auth.principal.tenantId, id);
      if (!profile) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Desktop companion profile not found." });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${profile.id}-1`,
          event: "companion.connected",
          data: { featureId: F39_FEATURE_ID, profileId: profile.id, status: profile.status },
        },
        {
          id: `${profile.id}-2`,
          event: F39_EVENT_TYPE,
          data: {
            profileId: profile.id,
            platformOs: profile.platformOs,
            airGappedMode: profile.airGappedMode,
            syncVectorClock: profile.offlineReconciliation.syncVectorClock,
          },
        },
        {
          id: `${profile.id}-3`,
          event: "companion.complete",
          data: { profileId: profile.id, auditChecksum: profile.auditChecksum },
        },
      ]);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1] ?? "");

      if (method === "GET") {
        const auth = authenticateBatch8Route(db, ctx, READ_PERMS);
        if (!auth.ok) return;
        const rl = service.consumeRateLimit(auth.principal.tenantId);
        if (!rl.allowed) {
          ctx.res.setHeader("Retry-After", String(rl.retryAfterSec));
          ctx.json(ctx.res, 429, {
            code: "RATE_LIMITED",
            error: "Too many desktop companion requests.",
            retryAfterSec: rl.retryAfterSec,
          });
          return;
        }
        const profile = service.getProfile(auth.principal.tenantId, id);
        if (!profile) {
          ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Desktop companion profile not found." });
          return;
        }
        ctx.json(ctx.res, 200, profile);
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch8Route(db, ctx, WRITE_PERMS);
        if (!auth.ok) return;
        const rl = service.consumeRateLimit(auth.principal.tenantId);
        if (!rl.allowed) {
          ctx.res.setHeader("Retry-After", String(rl.retryAfterSec));
          ctx.json(ctx.res, 429, {
            code: "RATE_LIMITED",
            error: "Too many desktop companion requests.",
            retryAfterSec: rl.retryAfterSec,
          });
          return;
        }
        const parsedBody = await readJsonBody(ctx);
        if (!parsedBody.ok) {
          ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Malformed JSON body." });
          return;
        }
        const validated = UpdateDesktopProfileSchema.safeParse(parsedBody.data);
        if (!validated.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid desktop companion update payload.",
            issues: validated.error.issues,
          });
          return;
        }
        const outcome = service.updateProfileStatus(auth.principal.tenantId, id, validated.data);
        ctx.json(ctx.res, outcome.status, outcome.body);
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch8Route(db, ctx, DELETE_PERMS);
        if (!auth.ok) return;
        const rl = service.consumeRateLimit(auth.principal.tenantId);
        if (!rl.allowed) {
          ctx.res.setHeader("Retry-After", String(rl.retryAfterSec));
          ctx.json(ctx.res, 429, {
            code: "RATE_LIMITED",
            error: "Too many desktop companion requests.",
            retryAfterSec: rl.retryAfterSec,
          });
          return;
        }
        const deleted = service.deleteProfile(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Desktop companion profile not found." });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id });
        return;
      }
    }

    return PASS;
  };
}

export const standaloneDesktopAppRoutes: RouteHandler = createStandaloneDesktopAppRoute();
