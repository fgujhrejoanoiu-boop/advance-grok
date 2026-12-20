import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch7Route,
  getSharedBatch7Db,
  writeSseStream,
} from "../prod/batch7-runtime.ts";
import {
  ExecuteHookSchema,
  F32_ALIAS_BASE,
  F32_API_BASE,
  F32_FEATURE_ID,
  InstallPluginSchema,
  UpdatePluginSchema,
} from "../../plugins/runtime/sandboxed_plugin_marketplace_hook_runtime_schema.ts";
import { SandboxedPluginService } from "../../plugins/runtime/sandboxed_plugin_marketplace_hook_runtime_service.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface SandboxedPluginRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function matchBasePrefix(pathname: string): string | null {
  if (pathname === F32_API_BASE || pathname.startsWith(`${F32_API_BASE}/`)) {
    return F32_API_BASE;
  }
  if (pathname === F32_ALIAS_BASE || pathname.startsWith(`${F32_ALIAS_BASE}/`)) {
    return F32_ALIAS_BASE;
  }
  return null;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function readJsonOrRespondError(ctx: RouteContext): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body: unknown = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err) {
    const status =
      err !== null && typeof err === "object" && "status" in err && typeof err.status === "number"
        ? err.status
        : 400;
    const message = err instanceof Error ? err.message : "Invalid JSON request body.";
    ctx.json(ctx.res, status, { code: "INVALID_REQUEST", error: message });
    return { ok: false };
  }
}

export function createSandboxedPluginRoute(deps?: SandboxedPluginRouteDeps): RouteHandler {
  let cachedService: SandboxedPluginService | null = null;
  let cachedDb: DatabaseSync | null = null;

  const getRuntime = (): { db: DatabaseSync; service: SandboxedPluginService } => {
    if (cachedDb === null) {
      cachedDb = deps?.db ?? getSharedBatch7Db(deps?.env);
    }
    if (cachedService === null) {
      cachedService = new SandboxedPluginService(cachedDb, {
        env: deps?.env,
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const matchedBase = matchBasePrefix(ctx.path);
    if (matchedBase === null) {
      return PASS;
    }

    const suffix = ctx.path.slice(matchedBase.length);
    const { db, service } = getRuntime();

    // GET .../health & GET .../healthz
    if (ctx.method === "GET" && (suffix === "/health" || suffix === "/healthz")) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    // GET .../audit/verify
    if (ctx.method === "GET" && suffix === "/audit/verify") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const verification = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, verification);
      return;
    }

    // POST .../execute
    if (ctx.method === "POST" && suffix === "/execute") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const raw = await readJsonOrRespondError(ctx);
      if (!raw.ok) return;
      const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
      const findPollutedKey = (value: unknown): string | null => {
        if (value === null || typeof value !== "object") return null;
        if (Array.isArray(value)) {
          for (const item of value) {
            const hit = findPollutedKey(item);
            if (hit) return hit;
          }
          return null;
        }
        for (const key of Object.keys(value as Record<string, unknown>)) {
          if (forbiddenKeys.has(key)) return key;
          const hit = findPollutedKey((value as Record<string, unknown>)[key]);
          if (hit) return hit;
        }
        return null;
      };
      const rawPollutedKey = findPollutedKey(raw.body);
      if (rawPollutedKey !== null) {
        ctx.json(ctx.res, 400, {
          code: "PROTOTYPE_POLLUTION_REJECTED",
          error: `Forbidden prototype key rejected: ${rawPollutedKey}`,
        });
        return;
      }
      const parsed = ExecuteHookSchema.safeParse(raw.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid execute hook payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const outcome = service.executeHook(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        if (outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
          envelope: outcome.envelope,
        });
        return;
      }
      ctx.json(ctx.res, outcome.status, outcome.data);
      return;
    }

    // GET ... (list)
    if (ctx.method === "GET" && (suffix === "" || suffix === "/")) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const limitParam = Number(ctx.url.searchParams.get("limit") ?? "50");
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 50;
      const items = service.listPlugins(auth.principal.tenantId, limit);
      ctx.json(ctx.res, 200, { items, count: items.length });
      return;
    }

    // POST ... (install)
    if (ctx.method === "POST" && (suffix === "" || suffix === "/")) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const raw = await readJsonOrRespondError(ctx);
      if (!raw.ok) return;
      const parsed = InstallPluginSchema.safeParse(raw.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid plugin install payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const outcome = service.installPlugin(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        if (outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
          envelope: outcome.envelope,
        });
        return;
      }
      ctx.json(ctx.res, outcome.status, outcome.data);
      return;
    }

    // GET .../:id/stream
    const streamMatch = /^\/([^/]+)\/stream$/.exec(suffix);
    if (ctx.method === "GET" && streamMatch !== null) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const id = safeDecode(streamMatch[1] ?? "");
      const extension = service.getPlugin(auth.principal.tenantId, id);
      if (!extension) {
        ctx.json(ctx.res, 404, {
          code: "NOT_FOUND",
          error: "Installed extension not found for tenant.",
        });
        return;
      }
      writeSseStream(ctx.res, [
        {
          id: `${extension.id}-1`,
          event: "extension.snapshot",
          data: {
            featureId: F32_FEATURE_ID,
            extensionId: extension.id,
            pluginId: extension.pluginId,
            pluginVersion: extension.pluginVersion,
            status: extension.status,
            capabilities: extension.capabilities,
            version: extension.version,
          },
        },
        {
          id: `${extension.id}-2`,
          event: "extension.audit",
          data: {
            prevChecksum: extension.prevChecksum,
            auditChecksum: extension.auditChecksum,
            coldStartMs: extension.coldStartMs,
            degradedFallbackUsed: extension.degradedFallbackUsed,
          },
        },
      ]);
      return;
    }

    // .../:id
    const idMatch = /^\/([^/]+)$/.exec(suffix);
    if (idMatch !== null) {
      const id = safeDecode(idMatch[1] ?? "");

      if (ctx.method === "GET") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const extension = service.getPlugin(auth.principal.tenantId, id);
        if (!extension) {
          ctx.json(ctx.res, 404, {
            code: "NOT_FOUND",
            error: "Installed extension not found for tenant.",
          });
          return;
        }
        ctx.json(ctx.res, 200, { extension });
        return;
      }

      if (ctx.method === "PATCH") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const raw = await readJsonOrRespondError(ctx);
        if (!raw.ok) return;
        const parsed = UpdatePluginSchema.safeParse(raw.body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid plugin update payload.",
            issues: parsed.error.issues,
          });
          return;
        }
        const outcome = service.updatePlugin(auth.principal.tenantId, id, parsed.data);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }
        ctx.json(ctx.res, outcome.status, outcome.data);
        return;
      }

      if (ctx.method === "DELETE") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const outcome = service.deletePlugin(auth.principal.tenantId, id);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }
        ctx.json(ctx.res, outcome.status, outcome.data);
        return;
      }
    }

    return PASS;
  };
}

export const sandboxedPluginRoutes: RouteHandler = createSandboxedPluginRoute();
