import type { DatabaseSync } from "node:sqlite";
import {
  CreateCheckpointRequestSchema,
  F60_ALIAS_BASE,
  F60_API_BASE,
  UpdateCheckpointRequestSchema,
  VerifyReceiptRequestSchema,
} from "../../core/s3-checkpoint/stateful_suspend_to_s3_browser_checkpoints_schema.ts";
import {
  S3BrowserCheckpointsService,
  type S3CheckpointServiceOptions,
} from "../../core/s3-checkpoint/stateful_suspend_to_s3_browser_checkpoints_service.ts";
import {
  authenticateBatch12Route,
  buildSes2ErrorEnvelope,
  getSharedBatch12Db,
} from "../prod/batch12-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface S3CheckpointRouteOptions extends S3CheckpointServiceOptions {
  db?: DatabaseSync;
  service?: S3BrowserCheckpointsService;
}

function extractSubPath(pathname: string): string | null {
  if (pathname === F60_API_BASE || pathname === `${F60_API_BASE}/`) {
    return "/";
  }
  if (pathname.startsWith(`${F60_API_BASE}/`)) {
    return pathname.slice(F60_API_BASE.length);
  }
  if (pathname === F60_ALIAS_BASE || pathname === `${F60_ALIAS_BASE}/`) {
    return "/";
  }
  if (pathname.startsWith(`${F60_ALIAS_BASE}/`)) {
    return pathname.slice(F60_ALIAS_BASE.length);
  }
  return null;
}

function parseJsonBody(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

export function createS3BrowserCheckpointsRoute(
  options: S3CheckpointRouteOptions = {},
): RouteHandler {
  let cachedDb: DatabaseSync | null = options.db ?? null;
  let cachedService: S3BrowserCheckpointsService | null = options.service ?? null;

  const resolveRuntime = (): { db: DatabaseSync; service: S3BrowserCheckpointsService } => {
    if (!cachedDb) {
      cachedDb = getSharedBatch12Db(options.env ?? process.env);
    }
    if (!cachedService) {
      cachedService = new S3BrowserCheckpointsService(cachedDb, options);
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext) => {
    const subPath = extractSubPath(ctx.path);
    if (subPath === null) {
      return PASS;
    }

    const { db, service } = resolveRuntime();
    const method = ctx.method.toUpperCase();

    const isWrite = method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE";
    const requiredScopes = isWrite ? ["r15:write"] : ["r15:read"];
    const auth = authenticateBatch12Route(db, ctx, requiredScopes);
    if (!auth.ok) return;

    const tenantId = auth.principal.tenantId;

    if (method === "POST" && subPath === "/receipt/verify") {
      const parsedBody = parseJsonBody(await ctx.readBody(ctx.req));
      if (!parsedBody.ok) {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON", {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return PASS;
      }
      const validated = VerifyReceiptRequestSchema.safeParse(parsedBody.value);
      if (!validated.success) {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("VALIDATION_ERROR", validated.error.message, {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return PASS;
      }
      const result = service.verifyReceipt(
        tenantId,
        validated.data.checkpointId,
        validated.data.receiptHmac,
      );
      if (!result.ok) {
        ctx.json(ctx.res, result.status, result.error);
        return PASS;
      }
      ctx.json(ctx.res, result.status, result.data);
      return PASS;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const result = service.verifyAuditChain(tenantId);
      if (!result.ok) {
        ctx.json(ctx.res, result.status, result.error);
        return PASS;
      }
      ctx.json(ctx.res, result.status, result.data);
      return PASS;
    }

    if (method === "GET" && subPath === "/telemetry") {
      ctx.json(ctx.res, 200, service.getTelemetrySnapshot());
      return PASS;
    }

    if (method === "POST" && (subPath === "/" || subPath === "/checkpoints")) {
      const parsedBody = parseJsonBody(await ctx.readBody(ctx.req));
      if (!parsedBody.ok) {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON", {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return PASS;
      }
      const validated = CreateCheckpointRequestSchema.safeParse(parsedBody.value);
      if (!validated.success) {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("VALIDATION_ERROR", validated.error.message, {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return PASS;
      }
      const result = service.createCheckpoint(tenantId, validated.data);
      if (!result.ok) {
        ctx.json(ctx.res, result.status, result.error);
        return PASS;
      }
      ctx.json(ctx.res, result.status, {
        checkpoint: result.data,
        replayed: result.replayed ?? false,
        cloudEvent: result.cloudEvent,
      });
      return PASS;
    }

    if (method === "GET" && (subPath === "/" || subPath === "/checkpoints")) {
      const limitRaw = ctx.url.searchParams.get("limit");
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
      const result = service.listCheckpoints(tenantId, Number.isFinite(limit) ? limit : 50);
      if (!result.ok) {
        ctx.json(ctx.res, result.status, result.error);
        return PASS;
      }
      ctx.json(ctx.res, result.status, { checkpoints: result.data });
      return PASS;
    }

    const idMatch = /^\/(?:checkpoints\/)?([^/]+)$/.exec(subPath);
    if (idMatch) {
      const checkpointId = decodeURIComponent(idMatch[1]);
      if (method === "GET") {
        const result = service.getCheckpoint(tenantId, checkpointId);
        if (!result.ok) {
          ctx.json(ctx.res, result.status, result.error);
          return PASS;
        }
        ctx.json(ctx.res, result.status, { checkpoint: result.data });
        return PASS;
      }
      if (method === "PATCH") {
        const parsedBody = parseJsonBody(await ctx.readBody(ctx.req));
        if (!parsedBody.ok) {
          ctx.json(
            ctx.res,
            400,
            buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON", {
              retryable: false,
              degradedFallbackUsed: false,
            }),
          );
          return PASS;
        }
        const validated = UpdateCheckpointRequestSchema.safeParse(parsedBody.value);
        if (!validated.success) {
          ctx.json(
            ctx.res,
            400,
            buildSes2ErrorEnvelope("VALIDATION_ERROR", validated.error.message, {
              retryable: false,
              degradedFallbackUsed: false,
            }),
          );
          return PASS;
        }
        const result = service.updateCheckpoint(tenantId, checkpointId, validated.data);
        if (!result.ok) {
          ctx.json(ctx.res, result.status, result.error);
          return PASS;
        }
        ctx.json(ctx.res, result.status, { checkpoint: result.data });
        return PASS;
      }
    }

    ctx.json(
      ctx.res,
      404,
      buildSes2ErrorEnvelope("ROUTE_NOT_FOUND", `Unsupported route: ${method} ${ctx.path}`, {
        retryable: false,
        degradedFallbackUsed: false,
      }),
    );
    return PASS;
  };
}

export const s3BrowserCheckpointsRoutes: RouteHandler = createS3BrowserCheckpointsRoute();
