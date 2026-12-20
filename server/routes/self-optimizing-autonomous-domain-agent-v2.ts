import type { DatabaseSync } from "node:sqlite";
import {
  CreateAutonomousRunSchema,
  F35_ALIAS_BASE,
  F35_API_BASE,
  F35_CONTRACT,
  F35_FEATURE_ID,
  UpdateAutonomousRunSchema,
} from "../../ai/autonomous-v2/self_optimizing_autonomous_domain_agent_v2_schema.ts";
import {
  AutonomousAgentV2Error,
  AutonomousAgentV2Service,
} from "../../ai/autonomous-v2/self_optimizing_autonomous_domain_agent_v2_service.ts";
import {
  authenticateBatch7Route,
  getSharedBatch7Db,
  getValidatedSigningSecret,
  writeSseStream,
} from "../prod/batch7-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface AutonomousAgentV2RouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function matchBasePath(reqPath: string): string | null {
  if (reqPath === F35_API_BASE || reqPath.startsWith(`${F35_API_BASE}/`)) {
    return reqPath.slice(F35_API_BASE.length);
  }
  if (reqPath === F35_ALIAS_BASE || reqPath.startsWith(`${F35_ALIAS_BASE}/`)) {
    return reqPath.slice(F35_ALIAS_BASE.length);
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

export function createAutonomousAgentV2Route(
  deps: AutonomousAgentV2RouteDeps = {},
): RouteHandler {
  let cachedDb: DatabaseSync | null = null;
  let cachedService: AutonomousAgentV2Service | null = null;

  const ensureInitialized = (): { db: DatabaseSync; service: AutonomousAgentV2Service } => {
    const envSource = deps.env ?? process.env;
    // Lazy secret validation on first request (never eager at module import time)
    getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", envSource);
    if (!cachedDb) {
      cachedDb = deps.db ?? getSharedBatch7Db(envSource);
    }
    if (!cachedService) {
      cachedService = new AutonomousAgentV2Service({
        db: cachedDb,
        rateLimitCapacity: deps.rateLimitCapacity,
      });
    }
    return { db: cachedDb, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const tail = matchBasePath(ctx.path);
    if (tail === null) {
      return PASS;
    }

    const { db, service } = ensureInitialized();
    const method = ctx.method.toUpperCase();
    const subPath = tail === "" ? "/" : tail;

    // Health endpoints
    if ((subPath === "/health" || subPath === "/healthz") && method === "GET") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth());
      return;
    }

    // Audit chain verification
    if (subPath === "/audit/verify" && method === "GET") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const verification = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, verification.valid ? 200 : 409, {
        featureId: F35_FEATURE_ID,
        contract: F35_CONTRACT,
        tenantId: auth.principal.tenantId,
        ...verification,
      });
      return;
    }

    // Collection routes: GET (list), POST (create/execute)
    if (subPath === "/") {
      if (method === "GET") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const rawLimit = ctx.url.searchParams.get("limit");
        const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
        const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
        const runs = service.listRuns(auth.principal.tenantId, limit);
        ctx.json(ctx.res, 200, {
          featureId: F35_FEATURE_ID,
          contract: F35_CONTRACT,
          runs,
          count: runs.length,
        });
        return;
      }

      if (method === "POST") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const rate = service.checkRateLimit(auth.principal.tenantId);
        if (!rate.allowed) {
          ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
          ctx.json(ctx.res, 429, {
            code: "RATE_LIMIT_EXCEEDED",
            error: "Tenant rate limit exceeded for R15-F35.",
            retryAfterSec: rate.retryAfterSec,
          });
          return;
        }

        let rawBody: unknown;
        try {
          rawBody = await ctx.readBody(ctx.req);
        } catch {
          ctx.json(ctx.res, 400, {
            code: "INVALID_JSON",
            error: "Request body must be valid JSON.",
          });
          return;
        }

        const parsed = CreateAutonomousRunSchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid autonomous agent run payload.",
            issues: parsed.error.issues,
          });
          return;
        }

        try {
          const outcome = service.createRun(auth.principal.tenantId, parsed.data);
          ctx.json(ctx.res, outcome.idempotentReplay ? 200 : 201, {
            featureId: F35_FEATURE_ID,
            contract: F35_CONTRACT,
            idempotentReplay: outcome.idempotentReplay,
            run: outcome.run,
            event: outcome.event,
            ses2Envelope: outcome.ses2Envelope,
          });
        } catch (err) {
          if (err instanceof AutonomousAgentV2Error) {
            ctx.json(ctx.res, err.status, {
              code: err.code,
              error: err.message,
              ses2Envelope: err.envelope,
            });
            return;
          }
          throw err;
        }
        return;
      }

      return PASS;
    }

    // Stream route: GET /:id/stream
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (streamMatch && method === "GET") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const runId = safeDecode(streamMatch[1] ?? "");
      try {
        const run = service.getRun(auth.principal.tenantId, runId);
        const frames = [
          {
            id: `${run.id}:0`,
            event: "run.started",
            data: {
              runId: run.id,
              domain: run.domain,
              spinupMs: run.result.spinupMs,
              slaPassed: run.result.slaPassed,
              sandboxMode: run.result.sandboxMode,
            },
          },
          ...run.result.steps.map((step) => ({
            id: `${run.id}:${step.stepIndex}`,
            event: "step.executed",
            data: step,
          })),
          {
            id: `${run.id}:final`,
            event: "run.completed",
            data: {
              runId: run.id,
              status: run.status,
              stepCount: run.stepCount,
              rewardScore: run.rewardScore,
              degradedFallbackUsed: run.degradedFallbackUsed,
              auditChecksum: run.auditChecksum,
            },
          },
        ];
        writeSseStream(ctx.res, frames);
      } catch (err) {
        if (err instanceof AutonomousAgentV2Error) {
          ctx.json(ctx.res, err.status, { code: err.code, error: err.message });
          return;
        }
        throw err;
      }
      return;
    }

    // Item routes: GET /:id, PATCH /:id, DELETE /:id
    const itemMatch = /^\/([^/]+)$/.exec(subPath);
    if (itemMatch) {
      const runId = safeDecode(itemMatch[1] ?? "");

      if (method === "GET") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        try {
          const run = service.getRun(auth.principal.tenantId, runId);
          ctx.json(ctx.res, 200, {
            featureId: F35_FEATURE_ID,
            contract: F35_CONTRACT,
            run,
          });
        } catch (err) {
          if (err instanceof AutonomousAgentV2Error) {
            ctx.json(ctx.res, err.status, { code: err.code, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        let rawBody: unknown;
        try {
          rawBody = await ctx.readBody(ctx.req);
        } catch {
          ctx.json(ctx.res, 400, {
            code: "INVALID_JSON",
            error: "Request body must be valid JSON.",
          });
          return;
        }
        const parsed = UpdateAutonomousRunSchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid autonomous run update payload.",
            issues: parsed.error.issues,
          });
          return;
        }
        try {
          const run = service.updateRun(auth.principal.tenantId, runId, parsed.data);
          ctx.json(ctx.res, 200, {
            featureId: F35_FEATURE_ID,
            contract: F35_CONTRACT,
            run,
          });
        } catch (err) {
          if (err instanceof AutonomousAgentV2Error) {
            ctx.json(ctx.res, err.status, { code: err.code, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        try {
          service.deleteRun(auth.principal.tenantId, runId);
          ctx.json(ctx.res, 200, {
            featureId: F35_FEATURE_ID,
            deleted: true,
            id: runId,
          });
        } catch (err) {
          if (err instanceof AutonomousAgentV2Error) {
            ctx.json(ctx.res, err.status, { code: err.code, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }
    }

    return PASS;
  };
}

export const autonomousAgentV2Routes: RouteHandler = createAutonomousAgentV2Route();
