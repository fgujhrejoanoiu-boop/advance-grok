import type { DatabaseSync } from "node:sqlite";
import {
  AdvanceOnboardingStageSchema,
  CreateOnboardingSessionSchema,
  DryRunImportSchema,
  F19_ALIAS_BASE,
  F19_API_BASE,
  ONBOARDING_STAGES,
  type OnboardingStage,
} from "../../ux/onboarding/zero_friction_importer_interactive_templates_schema.ts";
import {
  OnboardingImporterService,
  OnboardingServiceError,
} from "../../ux/onboarding/zero_friction_importer_interactive_templates_service.ts";
import {
  authenticateBatch1Route,
  getSharedBatch4Db,
  writeSseStream,
  type SlidingWindowCircuitBreaker,
  type TenantTokenBucketLimiter,
} from "../prod/batch4-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface OnboardingImporterRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
  flagOverrides?: Record<string, boolean>;
}

function matchOnboardingPath(
  pathname: string,
): { matched: false } | { matched: true; subPath: string } {
  for (const base of [F19_API_BASE, F19_ALIAS_BASE]) {
    if (pathname === base || pathname === `${base}/`) {
      return { matched: true, subPath: "" };
    }
    if (pathname.startsWith(`${base}/`)) {
      return { matched: true, subPath: pathname.slice(base.length + 1) };
    }
  }
  return { matched: false };
}

function isOnboardingStage(value: string): value is OnboardingStage {
  return (ONBOARDING_STAGES as readonly string[]).includes(value);
}

function sendServiceError(ctx: RouteContext, err: unknown): void {
  if (err instanceof OnboardingServiceError) {
    if (err.status === 429 && err.retryAfterSec !== undefined) {
      ctx.res.setHeader("Retry-After", String(err.retryAfterSec));
    }
    ctx.json(ctx.res, err.status, {
      error: err.message,
      code: err.code,
      ...(err.envelope ? { fallbackEnvelope: err.envelope } : {}),
    });
    return;
  }

  ctx.json(ctx.res, 500, {
    error: err instanceof Error ? err.message : "Internal server error.",
    code: "INTERNAL_ERROR",
  });
}

async function readJsonBody(ctx: RouteContext): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body: unknown = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err) {
    const status =
      typeof err === "object" &&
      err !== null &&
      "status" in err &&
      typeof (err as { status: unknown }).status === "number"
        ? (err as { status: number }).status
        : 400;
    ctx.json(ctx.res, status, {
      error: err instanceof Error ? err.message : "Invalid JSON request body.",
      code: status === 413 ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON",
    });
    return { ok: false };
  }
}

export function createOnboardingImporterRoute(deps?: OnboardingImporterRouteDeps): RouteHandler {
  const db = deps?.db ?? getSharedBatch4Db(deps?.env);
  const service = new OnboardingImporterService({
    db,
    breaker: deps?.breaker,
    limiter: deps?.limiter,
    flagOverrides: deps?.flagOverrides,
  });

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const match = matchOnboardingPath(ctx.path);
    if (!match.matched) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();
    const subPath = match.subPath;

    if ((subPath === "health" || subPath === "healthz") && method === "GET") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      try {
        ctx.json(ctx.res, 200, { ok: true, ...service.health() });
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    if (subPath === "audit/verify" && method === "GET") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      try {
        const result = service.verifyAuditChain(auth.principal.tenantId);
        ctx.json(ctx.res, 200, result);
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    if (subPath === "templates" && method === "GET") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      try {
        const templates = service.listTemplates();
        ctx.json(ctx.res, 200, { templates, count: templates.length });
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    if (subPath === "import/preview" && method === "POST") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const bodyResult = await readJsonBody(ctx);
      if (!bodyResult.ok) return;

      const parsed = DryRunImportSchema.safeParse(bodyResult.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Validation failed for dry-run import payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }

      try {
        const preview = service.previewImport(auth.principal.tenantId, parsed.data);
        ctx.json(ctx.res, 200, preview);
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    if (subPath === "" && method === "GET") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      try {
        const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
        const rawLimit = ctx.url.searchParams.get("limit");
        const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 25;
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 25;
        const rawStage = ctx.url.searchParams.get("stage");
        const stage = rawStage && isOnboardingStage(rawStage) ? rawStage : undefined;

        const page = service.listSessions(auth.principal.tenantId, { cursor, limit, stage });
        ctx.json(ctx.res, 200, page);
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    if (subPath === "" && method === "POST") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const bodyResult = await readJsonBody(ctx);
      if (!bodyResult.ok) return;

      const parsed = CreateOnboardingSessionSchema.safeParse(bodyResult.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Validation failed for onboarding session payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }

      try {
        const outcome = service.createSession(
          auth.principal.tenantId,
          auth.principal.actorId,
          parsed.data,
        );
        ctx.json(ctx.res, outcome.replayed ? 200 : 201, outcome);
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    const segments = subPath.split("/");

    if (segments.length === 2 && segments[0] && segments[1] === "stream" && method === "GET") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const id = decodeURIComponent(segments[0]);
      try {
        const frames = service.buildSseFrames(auth.principal.tenantId, id);
        writeSseStream(ctx.res, frames);
      } catch (err) {
        sendServiceError(ctx, err);
      }
      return;
    }

    if (segments.length === 1 && segments[0]) {
      const id = decodeURIComponent(segments[0]);

      if (method === "GET") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;

        try {
          const record = service.getSession(auth.principal.tenantId, id);
          ctx.json(ctx.res, 200, { record });
        } catch (err) {
          sendServiceError(ctx, err);
        }
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        const bodyResult = await readJsonBody(ctx);
        if (!bodyResult.ok) return;

        const parsed = AdvanceOnboardingStageSchema.safeParse(bodyResult.body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Validation failed for onboarding stage update payload.",
            code: "VALIDATION_ERROR",
            issues: parsed.error.issues,
          });
          return;
        }

        try {
          const outcome = service.advanceStage(
            auth.principal.tenantId,
            auth.principal.actorId,
            id,
            parsed.data,
          );
          ctx.json(ctx.res, 200, outcome);
        } catch (err) {
          sendServiceError(ctx, err);
        }
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        try {
          const outcome = service.deleteSession(auth.principal.tenantId, id);
          ctx.json(ctx.res, 200, outcome);
        } catch (err) {
          sendServiceError(ctx, err);
        }
        return;
      }
    }

    return PASS;
  };
}

let cachedDefaultRoute: RouteHandler | null = null;

export const onboardingImporterRoutes: RouteHandler = async (
  ctx: RouteContext,
): Promise<typeof PASS | void> => {
  if (cachedDefaultRoute === null) {
    cachedDefaultRoute = createOnboardingImporterRoute();
  }
  return cachedDefaultRoute(ctx);
};
