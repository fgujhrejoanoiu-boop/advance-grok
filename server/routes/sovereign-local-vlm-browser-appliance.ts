import {
  F59_ALIAS_BASE,
  F59_API_BASE,
  F59_FEATURE_ID,
} from "../../core/sovereign-vlm/sovereign_local_vlm_browser_appliance_schema.ts";
import {
  SovereignVlmService,
  SovereignVlmServiceError,
} from "../../core/sovereign-vlm/sovereign_local_vlm_browser_appliance_service.ts";
import {
  authenticateBatch12Route,
  buildSes2ErrorEnvelope,
} from "../prod/batch12-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function matchSubpath(pathname: string): string | null {
  if (pathname === F59_API_BASE || pathname === F59_ALIAS_BASE) {
    return "";
  }
  if (pathname.startsWith(`${F59_API_BASE}/`)) {
    return pathname.slice(F59_API_BASE.length);
  }
  if (pathname.startsWith(`${F59_ALIAS_BASE}/`)) {
    return pathname.slice(F59_ALIAS_BASE.length);
  }
  return null;
}

function readIdempotencyKey(ctx: RouteContext, body: unknown): string {
  const headerVal = ctx.req.headers["idempotency-key"];
  if (typeof headerVal === "string" && headerVal.trim().length > 0) {
    return headerVal.trim();
  }
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const candidate = (body as Record<string, unknown>).idempotencyKey;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "";
}

async function parseJsonBody(ctx: RouteContext): Promise<unknown> {
  const raw = await ctx.readBody(ctx.req);
  if (raw.trim().length === 0) {
    return {};
  }
  return JSON.parse(raw) as unknown;
}

function sendServiceError(ctx: RouteContext, err: unknown): void {
  if (err instanceof SovereignVlmServiceError) {
    ctx.json(ctx.res, err.status, {
      ok: false,
      error: err.envelope,
    });
    return;
  }
  const message = err instanceof Error ? err.message : "Unexpected error.";
  ctx.json(ctx.res, 500, {
    ok: false,
    error: buildSes2ErrorEnvelope("INTERNAL_ERROR", message, {
      retryable: true,
      degradedFallbackUsed: false,
    }),
  });
}

export function createSovereignLocalVlmRoute(
  service: SovereignVlmService = new SovereignVlmService(),
): RouteHandler {
  return async (ctx: RouteContext) => {
    const subpath = matchSubpath(ctx.path);
    if (subpath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const isWrite = method === "POST" || method === "PATCH";
    const requiredScope = isWrite && subpath !== "/receipt/verify" ? "r15:write" : "r15:read";

    const auth = authenticateBatch12Route(service.db, ctx, [requiredScope]);
    if (!auth.ok) return;

    const tenantId = auth.principal.tenantId;

    try {
      if (method === "GET" && subpath === "/health") {
        ctx.json(ctx.res, 200, {
          ok: true,
          data: service.getHealth(),
        });
        return PASS;
      }

      if (method === "GET" && subpath === "/audit/verify") {
        const verification = service.verifyAuditChain(tenantId);
        const status = verification.valid ? 200 : 409;
        ctx.json(ctx.res, status, {
          ok: verification.valid,
          featureId: F59_FEATURE_ID,
          data: verification,
        });
        return PASS;
      }

      if (method === "POST" && subpath === "/receipt/verify") {
        let body: unknown;
        try {
          body = await parseJsonBody(ctx);
        } catch {
          ctx.json(ctx.res, 400, {
            ok: false,
            error: buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON.", {
              retryable: false,
              degradedFallbackUsed: false,
            }),
          });
          return PASS;
        }
        const verification = service.verifyReceipt(tenantId, body);
        ctx.json(ctx.res, verification.valid ? 200 : 401, {
          ok: verification.valid,
          data: verification,
        });
        return PASS;
      }

      if (method === "POST" && (subpath === "" || subpath === "/run")) {
        let body: unknown;
        try {
          body = await parseJsonBody(ctx);
        } catch {
          ctx.json(ctx.res, 400, {
            ok: false,
            error: buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON.", {
              retryable: false,
              degradedFallbackUsed: false,
            }),
          });
          return PASS;
        }
        const idempotencyKey = readIdempotencyKey(ctx, body);
        const record = service.runAppliance(tenantId, idempotencyKey, body);
        ctx.json(ctx.res, record.idempotentReplay ? 200 : 201, {
          ok: true,
          data: record,
        });
        return PASS;
      }

      if (method === "GET" && (subpath === "" || subpath === "/runs")) {
        const limitParam = ctx.url.searchParams.get("limit");
        const limit = limitParam !== null ? Number(limitParam) : 50;
        const safeLimit = Number.isFinite(limit) ? limit : 50;
        const records = service.listByTenant(tenantId, safeLimit);
        ctx.json(ctx.res, 200, {
          ok: true,
          data: records,
          count: records.length,
        });
        return PASS;
      }

      const idMatch = /^\/([^/]+)$/.exec(subpath);
      if (idMatch !== null) {
        const id = decodeURIComponent(idMatch[1]);
        if (method === "GET") {
          const record = service.getById(tenantId, id);
          if (record === null) {
            ctx.json(ctx.res, 404, {
              ok: false,
              error: buildSes2ErrorEnvelope("NOT_FOUND", `Run "${id}" not found.`, {
                retryable: false,
                degradedFallbackUsed: false,
              }),
            });
            return PASS;
          }
          ctx.json(ctx.res, 200, { ok: true, data: record });
          return PASS;
        }

        if (method === "PATCH") {
          let body: unknown;
          try {
            body = await parseJsonBody(ctx);
          } catch {
            ctx.json(ctx.res, 400, {
              ok: false,
              error: buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON.", {
                retryable: false,
                degradedFallbackUsed: false,
              }),
            });
            return PASS;
          }
          const updated = service.updateById(tenantId, id, body);
          ctx.json(ctx.res, 200, { ok: true, data: updated });
          return PASS;
        }
      }

      ctx.json(ctx.res, 404, {
        ok: false,
        error: buildSes2ErrorEnvelope("ROUTE_NOT_FOUND", `Unsupported F59 route: ${method} ${subpath}`, {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      });
      return PASS;
    } catch (err) {
      sendServiceError(ctx, err);
      return PASS;
    }
  };
}

export const sovereignLocalVlmRoutes: RouteHandler = createSovereignLocalVlmRoute();
