import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch11Route,
  getSharedBatch11Db,
  getValidatedSigningSecret,
  type OtelSpanRingBuffer,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch11-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";
import {
  F52_ALIAS_BASE,
  F52_API_BASE,
  F52_EVENT_TYPE,
  F52_FEATURE_ID,
} from "../../security/profile-vault/encrypted_persistent_profile_cookie_vault_schema.ts";
import type { EncryptedProfileCookieVaultAdapter } from "../../security/profile-vault/encrypted_persistent_profile_cookie_vault_adapter.ts";
import {
  EncryptedProfileCookieVaultService,
  ProfileVaultServiceError,
} from "../../security/profile-vault/encrypted_persistent_profile_cookie_vault_service.ts";

export { F52_ALIAS_BASE, F52_API_BASE, F52_EVENT_TYPE, F52_FEATURE_ID };

export interface ProfileCookieVaultRouteOptions {
  db?: DatabaseSync;
  signingSecret?: string;
  adapter?: EncryptedProfileCookieVaultAdapter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  rateLimiter?: TenantTokenBucketLimiter;
  spanBuffer?: OtelSpanRingBuffer;
}

function matchBasePath(pathname: string): string | null {
  if (pathname === F52_API_BASE || pathname.startsWith(`${F52_API_BASE}/`)) {
    return pathname.slice(F52_API_BASE.length);
  }
  if (pathname === F52_ALIAS_BASE || pathname.startsWith(`${F52_ALIAS_BASE}/`)) {
    return pathname.slice(F52_ALIAS_BASE.length);
  }
  return null;
}

function handleServiceError(ctx: RouteContext, error: unknown): void {
  if (error instanceof ProfileVaultServiceError) {
    if (error.envelope) {
      ctx.json(ctx.res, error.status, error.envelope);
      return;
    }
    ctx.json(ctx.res, error.status, {
      error: error.message,
      code: error.code,
    });
    return;
  }
  const message = error instanceof Error ? error.message : "Internal server error.";
  ctx.json(ctx.res, 500, {
    error: message,
    code: "F52_INTERNAL_ERROR",
  });
}

export function createProfileCookieVaultRoute(
  options?: ProfileCookieVaultRouteOptions,
): RouteHandler {
  let cachedDb: DatabaseSync | null = options?.db ?? null;
  let cachedService: EncryptedProfileCookieVaultService | null = null;

  function resolveDb(): DatabaseSync {
    if (!cachedDb) {
      cachedDb = getSharedBatch11Db();
    }
    return cachedDb;
  }

  function resolveService(): EncryptedProfileCookieVaultService {
    if (!cachedService) {
      const signingSecret = options?.signingSecret ?? getValidatedSigningSecret();
      cachedService = new EncryptedProfileCookieVaultService({
        db: resolveDb(),
        signingSecret,
        adapter: options?.adapter,
        circuitBreaker: options?.circuitBreaker,
        rateLimiter: options?.rateLimiter,
        spanBuffer: options?.spanBuffer,
      });
    }
    return cachedService;
  }

  return async (ctx: RouteContext) => {
    const suffix = matchBasePath(ctx.path);
    if (suffix === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const db = resolveDb();

    try {
      // POST <base>
      if (suffix === "" && method === "POST") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const body = await ctx.readBody(ctx.req);
        const service = resolveService();
        const result = service.createOrSealVault(auth.principal.tenantId, body);
        ctx.json(ctx.res, result.status, {
          record: result.record,
          idempotentReplay: result.idempotentReplay,
        });
        return;
      }

      // GET <base>
      if (suffix === "" && method === "GET") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const limitParam = Number(ctx.url.searchParams.get("limit") ?? "50");
        const offsetParam = Number(ctx.url.searchParams.get("offset") ?? "0");
        const service = resolveService();
        const records = service.listByTenant(
          auth.principal.tenantId,
          Number.isFinite(limitParam) ? limitParam : 50,
          Number.isFinite(offsetParam) ? offsetParam : 0,
        );
        ctx.json(ctx.res, 200, { records, count: records.length });
        return;
      }

      // POST <base>/receipt/verify
      if (suffix === "/receipt/verify" && method === "POST") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const body = await ctx.readBody(ctx.req);
        const service = resolveService();
        const verification = service.verifyReceipt(auth.principal.tenantId, body);
        ctx.json(ctx.res, verification.valid ? 200 : 401, verification);
        return;
      }

      // GET <base>/audit/verify
      if (suffix === "/audit/verify" && method === "GET") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const service = resolveService();
        const verification = service.verifyAuditChain(auth.principal.tenantId);
        ctx.json(ctx.res, 200, verification);
        return;
      }

      // GET <base>/telemetry
      if (suffix === "/telemetry" && method === "GET") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const service = resolveService();
        const snapshot = service.getTelemetrySnapshot(auth.principal.tenantId);
        ctx.json(ctx.res, 200, snapshot);
        return;
      }

      // POST <base>/:id/hydrate
      const hydrateMatch = /^\/([^/]+)\/hydrate$/.exec(suffix);
      if (hydrateMatch && method === "POST") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const id = decodeURIComponent(hydrateMatch[1]);
        const body = await ctx.readBody(ctx.req);
        const service = resolveService();
        const hydrated = service.hydrateVault(auth.principal.tenantId, id, body);
        ctx.json(ctx.res, 200, hydrated);
        return;
      }

      // GET <base>/:id
      const idMatch = /^\/([^/]+)$/.exec(suffix);
      if (idMatch && method === "GET") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const id = decodeURIComponent(idMatch[1]);
        const service = resolveService();
        const record = service.getById(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, {
            error: `Profile vault ${id} not found.`,
            code: "F52_NOT_FOUND",
          });
          return;
        }
        ctx.json(ctx.res, 200, { record });
        return;
      }

      // PATCH <base>/:id
      if (idMatch && method === "PATCH") {
        const auth = authenticateBatch11Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const id = decodeURIComponent(idMatch[1]);
        const body = await ctx.readBody(ctx.req);
        const service = resolveService();
        const record = service.updateVault(auth.principal.tenantId, id, body);
        ctx.json(ctx.res, 200, { record });
        return;
      }

      ctx.json(ctx.res, 404, {
        error: `Route not found: ${method} ${ctx.path}`,
        code: "F52_ROUTE_NOT_FOUND",
      });
      return;
    } catch (error) {
      handleServiceError(ctx, error);
      return;
    }
  };
}

export const profileCookieVaultRoutes: RouteHandler = createProfileCookieVaultRoute();
