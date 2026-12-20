import type { DatabaseSync } from "node:sqlite";
import {
  F08_ALIAS_BASE,
  F08_API_BASE,
  F08_FEATURE_ID,
  F08_V1_ACTUATE_BASE,
  F08_V1_SHORT_BASE,
} from "../../core/headless/headless_v1_actuate_rest_mcp_api_schema.ts";
import {
  HeadlessActuateService,
  type ServiceErrorResult,
} from "../../core/headless/headless_v1_actuate_rest_mcp_api_service.ts";
import {
  authenticateBatch2Route,
  getDefaultBatch2Db,
  writeSseStream,
  type OtelSpanRingBuffer,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch2-runtime.ts";
import type { VerifiedPrincipal } from "../security/tenant-auth-guard.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface HeadlessActuateRouteDeps {
  db?: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
  spans?: OtelSpanRingBuffer;
  featureFlags?: Readonly<Record<string, boolean>>;
}

const F08_BASE_PREFIXES = [
  F08_API_BASE,
  F08_ALIAS_BASE,
  F08_V1_ACTUATE_BASE,
  F08_V1_SHORT_BASE,
] as const;

function extractSubPath(pathname: string): string | null {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  for (const prefix of F08_BASE_PREFIXES) {
    if (normalized === prefix) return "";
    if (normalized.startsWith(`${prefix}/`)) {
      return normalized.slice(prefix.length + 1);
    }
  }
  return null;
}

function hasAnyPermission(
  principal: VerifiedPrincipal,
  acceptedPermissions: readonly string[],
): boolean {
  if (principal.permissions.includes("*")) {
    return true;
  }
  return acceptedPermissions.some((perm) => principal.permissions.includes(perm));
}

function authenticateWithAcceptedPermissions(
  db: DatabaseSync,
  ctx: RouteContext,
  primaryPermission: string,
  legacyPermission: string,
): { ok: true; principal: VerifiedPrincipal } | { ok: false } {
  const auth = authenticateBatch2Route(db, ctx, []);
  if (!auth.ok) return auth;

  if (!hasAnyPermission(auth.principal, [primaryPermission, legacyPermission])) {
    ctx.json(ctx.res, 403, {
      code: "FORBIDDEN_PERMISSION",
      error: `Missing required permission (${primaryPermission}).`,
    });
    return { ok: false };
  }
  return auth;
}

async function readJsonBodySafe(
  ctx: RouteContext,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body: unknown = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err: unknown) {
    const status =
      typeof err === "object" &&
      err !== null &&
      "status" in err &&
      typeof (err as { status: unknown }).status === "number"
        ? (err as { status: number }).status
        : 400;
    const message = err instanceof Error ? err.message : "Invalid JSON body.";
    ctx.json(ctx.res, status, { code: "INVALID_JSON_BODY", error: message });
    return { ok: false };
  }
}

function sendServiceError(ctx: RouteContext, err: ServiceErrorResult): void {
  if (err.status === 429 && err.retryAfterSec !== undefined) {
    ctx.res.setHeader("Retry-After", String(err.retryAfterSec));
  }
  ctx.json(ctx.res, err.status, {
    code: err.code,
    error: err.error,
    ...(err.retryAfterSec !== undefined ? { retryAfterSec: err.retryAfterSec } : {}),
  });
}

export function createHeadlessActuateRoute(deps?: HeadlessActuateRouteDeps): RouteHandler {
  let cachedService: HeadlessActuateService | null = null;

  const resolveRuntime = (): { db: DatabaseSync; service: HeadlessActuateService } => {
    const db = deps?.db ?? getDefaultBatch2Db();
    if (cachedService === null) {
      cachedService = new HeadlessActuateService({
        db,
        ...(deps?.breaker ? { breaker: deps.breaker } : {}),
        ...(deps?.limiter ? { limiter: deps.limiter } : {}),
        ...(deps?.spans ? { spans: deps.spans } : {}),
        ...(deps?.featureFlags ? { featureFlags: deps.featureFlags } : {}),
      });
    }
    return { db, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subPath = extractSubPath(ctx.path);
    if (subPath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    if ((subPath === "health" || subPath === "healthz") && method === "GET") {
      const { db, service } = resolveRuntime();
      const auth = authenticateWithAcceptedPermissions(db, ctx, "r15:read", "read");
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    if (subPath === "audit/verify" && method === "GET") {
      const { db, service } = resolveRuntime();
      const auth = authenticateWithAcceptedPermissions(db, ctx, "r15:read", "read");
      if (!auth.ok) return;
      const out = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, out.status, out);
      return;
    }

    if (subPath === "mcp" && method === "POST") {
      const { db, service } = resolveRuntime();
      const auth = authenticateBatch2Route(db, ctx, []);
      if (!auth.ok) return;

      const bodyResult = await readJsonBodySafe(ctx);
      if (!bodyResult.ok) return;

      const rawMethod =
        typeof bodyResult.body === "object" &&
        bodyResult.body !== null &&
        "method" in bodyResult.body &&
        typeof (bodyResult.body as { method: unknown }).method === "string"
          ? (bodyResult.body as { method: string }).method
          : "";

      const primaryPerm = rawMethod === "tools/call" ? "r15:write" : "r15:read";
      const legacyPerm = rawMethod === "tools/call" ? "execute" : "read";
      if (!hasAnyPermission(auth.principal, [primaryPerm, legacyPerm])) {
        ctx.json(ctx.res, 403, {
          code: "FORBIDDEN_PERMISSION",
          error: `Missing required permission (${primaryPerm}).`,
        });
        return;
      }

      const out = service.handleMcpRpc(
        auth.principal.tenantId,
        bodyResult.body,
        auth.principal.actorId,
      );
      if (out.status === 429 && out.retryAfterSec !== undefined) {
        ctx.res.setHeader("Retry-After", String(out.retryAfterSec));
      }
      ctx.json(ctx.res, out.status, out.response);
      return;
    }

    if (subPath.endsWith("/stream") && method === "GET") {
      const rawId = subPath.slice(0, -"/stream".length);
      if (rawId.length > 0 && !rawId.includes("/")) {
        let id: string;
        try {
          id = decodeURIComponent(rawId);
        } catch {
          ctx.json(ctx.res, 400, { code: "INVALID_ID", error: "Malformed actuation id encoding." });
          return;
        }

        const { db, service } = resolveRuntime();
        const auth = authenticateWithAcceptedPermissions(db, ctx, "r15:read", "read");
        if (!auth.ok) return;

        const out = service.buildProgressFrames(auth.principal.tenantId, id);
        if (!out.ok) {
          sendServiceError(ctx, out);
          return;
        }
        writeSseStream(ctx.res, out.frames);
        return;
      }
    }

    if (subPath === "" && method === "GET") {
      const { db, service } = resolveRuntime();
      const auth = authenticateWithAcceptedPermissions(db, ctx, "r15:read", "read");
      if (!auth.ok) return;

      const rawLimit = ctx.url.searchParams.get("limit");
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;

      const out = service.listActuations(auth.principal.tenantId, limit);
      if (!out.ok) {
        sendServiceError(ctx, out);
        return;
      }
      ctx.json(ctx.res, out.status, {
        featureId: F08_FEATURE_ID,
        items: out.items,
        count: out.items.length,
      });
      return;
    }

    if (subPath === "" && method === "POST") {
      const { db, service } = resolveRuntime();
      const auth = authenticateWithAcceptedPermissions(db, ctx, "r15:write", "execute");
      if (!auth.ok) return;

      const bodyResult = await readJsonBodySafe(ctx);
      if (!bodyResult.ok) return;

      const out = service.createActuation(
        auth.principal.tenantId,
        auth.principal.actorId,
        bodyResult.body,
      );
      if (!out.ok) {
        sendServiceError(ctx, out);
        return;
      }
      ctx.json(ctx.res, out.status, {
        featureId: F08_FEATURE_ID,
        replayed: out.replayed,
        record: out.record,
        event: out.event,
        usageUnitsTotal: out.usageUnitsTotal,
        ...(out.ses2Error ? { ses2Error: out.ses2Error } : {}),
      });
      return;
    }

    if (
      subPath.length > 0 &&
      !subPath.includes("/") &&
      subPath !== "health" &&
      subPath !== "healthz" &&
      subPath !== "mcp"
    ) {
      let id: string;
      try {
        id = decodeURIComponent(subPath);
      } catch {
        ctx.json(ctx.res, 400, { code: "INVALID_ID", error: "Malformed actuation id encoding." });
        return;
      }

      if (method === "GET") {
        const { db, service } = resolveRuntime();
        const auth = authenticateWithAcceptedPermissions(db, ctx, "r15:read", "read");
        if (!auth.ok) return;

        const out = service.getActuation(auth.principal.tenantId, id);
        if (!out.ok) {
          sendServiceError(ctx, out);
          return;
        }
        ctx.json(ctx.res, out.status, {
          featureId: F08_FEATURE_ID,
          record: out.record,
        });
        return;
      }

      if (method === "PATCH") {
        const { db, service } = resolveRuntime();
        const auth = authenticateWithAcceptedPermissions(db, ctx, "r15:write", "execute");
        if (!auth.ok) return;

        const bodyResult = await readJsonBodySafe(ctx);
        if (!bodyResult.ok) return;

        const out = service.updateActuation(auth.principal.tenantId, id, bodyResult.body);
        if (!out.ok) {
          sendServiceError(ctx, out);
          return;
        }
        ctx.json(ctx.res, out.status, {
          featureId: F08_FEATURE_ID,
          record: out.record,
          event: out.event,
        });
        return;
      }

      if (method === "DELETE") {
        const { db, service } = resolveRuntime();
        const auth = authenticateWithAcceptedPermissions(db, ctx, "r15:write", "execute");
        if (!auth.ok) return;

        const out = service.deleteActuation(auth.principal.tenantId, id);
        if (!out.ok) {
          sendServiceError(ctx, out);
          return;
        }
        ctx.json(ctx.res, out.status, {
          featureId: F08_FEATURE_ID,
          deleted: true,
          deletedId: out.deletedId,
          usageUnitsTotal: out.usageUnitsTotal,
        });
        return;
      }
    }

    return PASS;
  };
}

export const headlessActuateRoutes: RouteHandler = createHeadlessActuateRoute();
