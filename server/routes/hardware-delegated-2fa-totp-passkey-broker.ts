import {
  authenticateBatch12Route,
  buildSes2ErrorEnvelope,
  getSharedBatch12Db,
} from "../prod/batch12-runtime.ts";
import {
  F58_ALIAS_BASE,
  F58_API_BASE,
  validateCreateRequest,
  validatePatchRequest,
  validateReceiptVerifyRequest,
} from "../../security/mfa-broker/hardware_delegated_2fa_totp_passkey_broker_schema.ts";
import { HardwareMfaBrokerService } from "../../security/mfa-broker/hardware_delegated_2fa_totp_passkey_broker_service.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

function matchBasePath(pathname: string): string | null {
  if (pathname === F58_API_BASE || pathname.startsWith(`${F58_API_BASE}/`)) {
    return pathname.slice(F58_API_BASE.length) || "/";
  }
  if (pathname === F58_ALIAS_BASE || pathname.startsWith(`${F58_ALIAS_BASE}/`)) {
    return pathname.slice(F58_ALIAS_BASE.length) || "/";
  }
  return null;
}

export interface CreateHardwareMfaBrokerRouteOptions {
  service?: HardwareMfaBrokerService;
}

export function createHardwareMfaBrokerRoute(
  options: CreateHardwareMfaBrokerRouteOptions = {},
): RouteHandler {
  const service =
    options.service ??
    new HardwareMfaBrokerService({
      db: getSharedBatch12Db(),
    });

  return async (ctx: RouteContext) => {
    const rawUrl = ctx.req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://localhost");
    const subPath = matchBasePath(parsedUrl.pathname);

    if (subPath === null) {
      return PASS;
    }

    const method = (ctx.req.method ?? "GET").toUpperCase();

    if (method === "GET" && subPath === "/health") {
      ctx.json(ctx.res, 200, service.health());
      return;
    }

    const requiredScopes = method === "GET" ? ["r15:read"] : ["r15:write"];
    const auth = authenticateBatch12Route(service.db, ctx, requiredScopes);
    if (!auth.ok) return;

    const tenantId = auth.principal.tenantId;

    if (method === "POST" && subPath === "/receipt/verify") {
      let body: unknown;
      try {
        body = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON", {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return;
      }

      const validated = validateReceiptVerifyRequest(body);
      if (!validated.ok) {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("VALIDATION_ERROR", validated.error, {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return;
      }

      const result = service.verifyReceipt(
        tenantId,
        validated.value.recordId,
        validated.value.receiptHmac,
      );
      ctx.json(ctx.res, result.status, result.body);
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const result = service.verifyAuditChain(tenantId);
      ctx.json(ctx.res, result.status, result.body);
      return;
    }

    if (method === "POST" && subPath === "/") {
      let body: unknown;
      try {
        body = JSON.parse(await ctx.readBody(ctx.req));
      } catch {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON", {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return;
      }

      const validated = validateCreateRequest(body);
      if (!validated.ok) {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("VALIDATION_ERROR", validated.error, {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return;
      }

      const result = service.createOrReplay(tenantId, validated.value);
      ctx.json(ctx.res, result.status, result.body);
      return;
    }

    if (method === "GET" && subPath === "/") {
      const limitParam = parsedUrl.searchParams.get("limit");
      const limit = limitParam ? Number(limitParam) : 50;
      const result = service.listByTenant(tenantId, Number.isFinite(limit) ? limit : 50);
      ctx.json(ctx.res, result.status, result.body);
      return;
    }

    const idMatch = /^\/([a-zA-Z0-9_-]+)$/.exec(subPath);
    if (idMatch) {
      const recordId = idMatch[1];
      if (method === "GET") {
        const result = service.getById(tenantId, recordId);
        ctx.json(ctx.res, result.status, result.body);
        return;
      }
      if (method === "PATCH") {
        let body: unknown;
        try {
          body = JSON.parse(await ctx.readBody(ctx.req));
        } catch {
          ctx.json(
            ctx.res,
            400,
            buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON", {
              retryable: false,
              degradedFallbackUsed: false,
            }),
          );
          return;
        }

        const validated = validatePatchRequest(body);
        if (!validated.ok) {
          ctx.json(
            ctx.res,
            400,
            buildSes2ErrorEnvelope("VALIDATION_ERROR", validated.error, {
              retryable: false,
              degradedFallbackUsed: false,
            }),
          );
          return;
        }

        const result = service.updateWithOptimisticLock(tenantId, recordId, validated.value);
        ctx.json(ctx.res, result.status, result.body);
        return;
      }
    }

    ctx.json(
      ctx.res,
      405,
      buildSes2ErrorEnvelope("METHOD_NOT_ALLOWED", `Unsupported route: ${method} ${subPath}`, {
        retryable: false,
        degradedFallbackUsed: false,
      }),
    );
  };
}

export const hardwareMfaBrokerRoutes: RouteHandler = createHardwareMfaBrokerRoute();
