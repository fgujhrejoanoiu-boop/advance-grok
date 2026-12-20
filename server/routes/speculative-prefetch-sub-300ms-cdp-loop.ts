import type { DatabaseSync } from "node:sqlite";
import {
  F57_ALIAS_BASE,
  F57_API_BASE,
} from "../../core/speculative-cdp/speculative_prefetch_sub_300ms_cdp_loop_schema.ts";
import {
  SpeculativeCdpLoopService,
  type SpeculativeCdpLoopServiceOptions,
} from "../../core/speculative-cdp/speculative_prefetch_sub_300ms_cdp_loop_service.ts";
import {
  authenticateBatch12Route,
  buildSes2ErrorEnvelope,
  getSharedBatch12Db,
} from "../prod/batch12-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface SpeculativeCdpLoopRouteDeps {
  db?: DatabaseSync;
  service?: SpeculativeCdpLoopService;
  serviceOptions?: Omit<SpeculativeCdpLoopServiceOptions, "db">;
}

function matchBasePath(pathname: string): string | null {
  if (pathname === F57_API_BASE || pathname.startsWith(`${F57_API_BASE}/`)) {
    return pathname.slice(F57_API_BASE.length);
  }
  if (pathname === F57_ALIAS_BASE || pathname.startsWith(`${F57_ALIAS_BASE}/`)) {
    return pathname.slice(F57_ALIAS_BASE.length);
  }
  return null;
}

async function readJsonBody(ctx: RouteContext): Promise<unknown> {
  const raw = await ctx.readBody(ctx.req);
  if (!raw || raw.trim().length === 0) return {};
  return JSON.parse(raw) as unknown;
}

export function createSpeculativeCdpLoopRoute(deps: SpeculativeCdpLoopRouteDeps = {}): RouteHandler {
  return async (ctx: RouteContext) => {
    const suffix = matchBasePath(ctx.path);
    if (suffix === null) {
      return PASS;
    }

    const db = deps.db ?? getSharedBatch12Db();
    const service =
      deps.service ??
      new SpeculativeCdpLoopService({
        db,
        adapter: deps.serviceOptions?.adapter,
        circuitBreaker: deps.serviceOptions?.circuitBreaker,
        rateLimiter: deps.serviceOptions?.rateLimiter,
        spanBuffer: deps.serviceOptions?.spanBuffer,
        env: deps.serviceOptions?.env,
      });

    const isWrite = ctx.method === "POST" || ctx.method === "PATCH" || ctx.method === "PUT";
    const requiredPerms = isWrite ? ["r15:write"] : ["r15:read"];
    const auth = authenticateBatch12Route(db, ctx, requiredPerms);
    if (!auth.ok) return;

    const tenantId = auth.principal.tenantId;

    // POST {base} -> execute speculative CDP loop batch
    if ((suffix === "" || suffix === "/") && ctx.method === "POST") {
      let body: unknown;
      try {
        body = await readJsonBody(ctx);
      } catch {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON.", {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return PASS;
      }
      const outcome = await service.executeLoop(tenantId, body);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, outcome.error);
        return PASS;
      }
      ctx.json(ctx.res, outcome.status, outcome.data);
      return PASS;
    }

    // GET {base} -> list tenant loops
    if ((suffix === "" || suffix === "/") && ctx.method === "GET") {
      const limitParam = ctx.url.searchParams.get("limit");
      const parsedLimit = limitParam ? Number(limitParam) : 50;
      const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
      const outcome = service.listLoops(tenantId, limit);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, outcome.error);
        return PASS;
      }
      ctx.json(ctx.res, outcome.status, outcome.data);
      return PASS;
    }

    // POST {base}/receipt/verify -> verify HMAC-SHA256 receipt
    if (suffix === "/receipt/verify" && ctx.method === "POST") {
      let body: unknown;
      try {
        body = await readJsonBody(ctx);
      } catch {
        ctx.json(
          ctx.res,
          400,
          buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON.", {
            retryable: false,
            degradedFallbackUsed: false,
          }),
        );
        return PASS;
      }
      const outcome = service.verifyReceipt(tenantId, body);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, outcome.error);
        return PASS;
      }
      ctx.json(ctx.res, outcome.status, outcome.data);
      return PASS;
    }

    // GET {base}/audit/verify -> verify tenant audit chain
    if (suffix === "/audit/verify" && ctx.method === "GET") {
      const report = service.verifyAuditChain(tenantId);
      ctx.json(ctx.res, report.valid ? 200 : 409, report);
      return PASS;
    }

    // GET {base}/telemetry -> snapshot recent OTEL spans
    if (suffix === "/telemetry" && ctx.method === "GET") {
      ctx.json(ctx.res, 200, service.getObservabilitySnapshot());
      return PASS;
    }

    // GET/PATCH {base}/:id
    const idMatch = /^\/([^/]+)$/.exec(suffix);
    if (idMatch) {
      const loopId = decodeURIComponent(idMatch[1] ?? "");
      if (ctx.method === "GET") {
        const outcome = service.getLoop(tenantId, loopId);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, outcome.error);
          return PASS;
        }
        ctx.json(ctx.res, outcome.status, outcome.data);
        return PASS;
      }

      if (ctx.method === "PATCH") {
        let body: unknown;
        try {
          body = await readJsonBody(ctx);
        } catch {
          ctx.json(
            ctx.res,
            400,
            buildSes2ErrorEnvelope("INVALID_JSON", "Request body must be valid JSON.", {
              retryable: false,
              degradedFallbackUsed: false,
            }),
          );
          return PASS;
        }
        const outcome = service.updateLoop(tenantId, loopId, body);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, outcome.error);
          return PASS;
        }
        ctx.json(ctx.res, outcome.status, outcome.data);
        return PASS;
      }
    }

    ctx.json(
      ctx.res,
      405,
      buildSes2ErrorEnvelope("METHOD_NOT_ALLOWED", `Unsupported route: ${ctx.method} ${ctx.path}`, {
        retryable: false,
        degradedFallbackUsed: false,
      }),
    );
    return PASS;
  };
}

export const speculativeCdpLoopRoutes: RouteHandler = createSpeculativeCdpLoopRoute();
