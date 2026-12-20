import type { DatabaseSync } from "node:sqlite";
import {
  CheckEntitlementSchema,
  CreateBillingEntitlementSchema,
  F20_ALIAS_BASE,
  F20_API_BASE,
  F20_CONTRACT,
  F20_EVENT_TYPE,
  F20_FEATURE_ID,
  RecordWindowUsageSchema,
  StripeWebhookSchema,
  UpdateBillingEntitlementSchema,
} from "../../billing/metering/stripe_usage_metering_self_serve_billing_schema.ts";
import { BillingMeteringService } from "../../billing/metering/stripe_usage_metering_self_serve_billing_service.ts";
import {
  authenticateBatch1Route,
  getSharedBatch4Db,
  writeSseStream,
} from "../prod/batch4-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface BillingMeteringRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimiterCapacity?: number;
  rateLimiterRefillPerSec?: number;
  featureFlagOverrides?: Record<string, boolean>;
}

const MAX_WEBHOOK_BODY_BYTES = 1_000_000;

function extractSubPath(pathname: string): string | null {
  for (const base of [F20_API_BASE, F20_ALIAS_BASE]) {
    if (pathname === base) {
      return "";
    }
    if (pathname.startsWith(`${base}/`)) {
      return pathname.slice(base.length);
    }
  }
  return null;
}

async function readWebhookRawAndJson(
  ctx: RouteContext,
): Promise<{ ok: true; rawBody: string; parsed: unknown } | { ok: false; status: number; error: string }> {
  const req = ctx.req;
  if (typeof req.on === "function" && req.readable !== false) {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let settled = false;

      const finish = (
        result:
          | { ok: true; rawBody: string; parsed: unknown }
          | { ok: false; status: number; error: string },
      ) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      req.on("data", (chunk: unknown) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
        bytes += buf.length;
        if (bytes > MAX_WEBHOOK_BODY_BYTES) {
          finish({ ok: false, status: 413, error: "Webhook payload too large." });
          return;
        }
        chunks.push(buf);
      });

      req.on("end", () => {
        if (settled) return;
        const rawBody = Buffer.concat(chunks).toString("utf8");
        try {
          const parsed: unknown = rawBody ? JSON.parse(rawBody) : {};
          finish({ ok: true, rawBody, parsed });
        } catch {
          finish({ ok: false, status: 400, error: "Invalid JSON body." });
        }
      });

      req.on("error", (err: unknown) => {
        finish({
          ok: false,
          status: 400,
          error: err instanceof Error ? err.message : "Failed to read webhook payload.",
        });
      });
    });
  }

  try {
    const parsed: unknown = await ctx.readBody(ctx.req);
    const rawBody = typeof parsed === "string" ? parsed : JSON.stringify(parsed ?? {});
    return { ok: true, rawBody, parsed };
  } catch (err: unknown) {
    const status =
      typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
        ? err.status
        : 400;
    return {
      ok: false,
      status,
      error: err instanceof Error ? err.message : "Invalid JSON body.",
    };
  }
}

async function readJsonSafely(
  ctx: RouteContext,
): Promise<{ ok: true; body: unknown } | { ok: false; status: number; error: string }> {
  try {
    const body: unknown = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err: unknown) {
    const status =
      typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
        ? err.status
        : 400;
    return {
      ok: false,
      status,
      error: err instanceof Error ? err.message : "Invalid JSON body.",
    };
  }
}

export function createBillingMeteringRoute(deps: BillingMeteringRouteDeps = {}): RouteHandler {
  const db = deps.db ?? getSharedBatch4Db(deps.env);
  const service = new BillingMeteringService({
    db,
    env: deps.env,
    rateLimiterCapacity: deps.rateLimiterCapacity,
    rateLimiterRefillPerSec: deps.rateLimiterRefillPerSec,
    featureFlagOverrides: deps.featureFlagOverrides,
  });

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subPath = extractSubPath(ctx.path);
    if (subPath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    // 1. GET .../health and GET .../healthz
    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    // 2. GET .../audit/verify
    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const result = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, {
        featureId: F20_FEATURE_ID,
        tenantId: auth.principal.tenantId,
        ...result,
      });
      return;
    }

    // 3. GET ... (cursor-paginated list)
    if (method === "GET" && subPath === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const limitParam = ctx.url.searchParams.get("limit");
      const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : undefined;
      const page = service.listEntitlements(auth.principal.tenantId, {
        cursor,
        limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
      });
      ctx.json(ctx.res, 200, {
        featureId: F20_FEATURE_ID,
        contract: F20_CONTRACT,
        items: page.items,
        nextCursor: page.nextCursor,
      });
      return;
    }

    // 4. POST ... (create tenant billing entitlement)
    if (method === "POST" && subPath === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const rate = service.checkRateLimit(auth.principal.tenantId, 1);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMITED",
          error: "Tenant rate limit exceeded.",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }

      const raw = await readJsonSafely(ctx);
      if (!raw.ok) {
        ctx.json(ctx.res, raw.status, { code: "INVALID_JSON", error: raw.error });
        return;
      }

      const parsed = CreateBillingEntitlementSchema.safeParse(raw.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid billing entitlement request.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.createEntitlement(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        featureId: F20_FEATURE_ID,
        contract: F20_CONTRACT,
        replayed: outcome.replayed,
        degradedFallbackUsed: outcome.degradedFallbackUsed,
        ses2Error: outcome.ses2Error,
        data: outcome.record,
        cloudEvent: outcome.cloudEvent,
      });
      return;
    }

    // 5. POST .../usage (record windowed usage units)
    if (method === "POST" && subPath === "/usage") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const rate = service.checkRateLimit(auth.principal.tenantId, 1);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMITED",
          error: "Tenant rate limit exceeded.",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }

      const raw = await readJsonSafely(ctx);
      if (!raw.ok) {
        ctx.json(ctx.res, raw.status, { code: "INVALID_JSON", error: raw.error });
        return;
      }

      const parsed = RecordWindowUsageSchema.safeParse(raw.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid usage window payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.recordUsageWindow(auth.principal.tenantId, parsed.data, false);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
          remainingUnits: outcome.remainingUnits,
          quotaLimit: outcome.quotaLimit,
          usageConsumed: outcome.usageConsumed,
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        featureId: F20_FEATURE_ID,
        usageWindow: outcome.windowRecord,
        entitlement: outcome.entitlement,
        totalWindowUnits: outcome.totalWindowUnits,
        cloudEvent: outcome.cloudEvent,
      });
      return;
    }

    // 6. POST .../entitlements/check (cached entitlement check < 10ms SLA)
    if (method === "POST" && subPath === "/entitlements/check") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const raw = await readJsonSafely(ctx);
      if (!raw.ok) {
        ctx.json(ctx.res, raw.status, { code: "INVALID_JSON", error: raw.error });
        return;
      }

      const parsed = CheckEntitlementSchema.safeParse(raw.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid entitlement check payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.checkEntitlement(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      ctx.json(ctx.res, 200, {
        featureId: F20_FEATURE_ID,
        ...outcome.result,
      });
      return;
    }

    // 7. POST .../webhooks/stripe (Stripe HMAC-SHA256 signed webhook handler)
    if (method === "POST" && subPath === "/webhooks/stripe") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const raw = await readWebhookRawAndJson(ctx);
      if (!raw.ok) {
        ctx.json(ctx.res, raw.status, { code: "INVALID_JSON", error: raw.error });
        return;
      }

      const parsed = StripeWebhookSchema.safeParse(raw.parsed);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid Stripe webhook payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const stripeSig = ctx.req.headers["stripe-signature"];
      const outcome = service.handleStripeWebhook(
        auth.principal.tenantId,
        raw.rawBody,
        stripeSig,
        parsed.data,
      );

      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        featureId: F20_FEATURE_ID,
        verified: outcome.verified,
        eventType: outcome.eventType,
        stripeEventId: outcome.stripeEventId,
        data: outcome.record,
        cloudEvent: outcome.cloudEvent,
      });
      return;
    }

    // 8. GET .../:id/stream (SSE stream)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const entitlementId = decodeURIComponent(streamMatch[1]!);
      const found = service.getEntitlement(auth.principal.tenantId, entitlementId);
      if (!found) {
        ctx.json(ctx.res, 404, {
          code: "NOT_FOUND",
          error: "Billing entitlement not found.",
        });
        return;
      }

      writeSseStream(ctx.res, [
        {
          id: `${found.record.id}:snapshot`,
          event: F20_EVENT_TYPE,
          data: {
            stage: "entitlement.snapshot",
            entitlementId: found.record.id,
            planTier: found.record.planTier,
            quotaLimit: found.record.quotaLimit,
            usageConsumed: found.record.usageConsumed,
            status: found.record.status,
          },
        },
        {
          id: `${found.record.id}:windows`,
          event: F20_EVENT_TYPE,
          data: {
            stage: "usage.aggregated",
            windowCount: found.usageWindows.length,
            totalWindowUnits: found.totalWindowUnits,
            remainingUnits: Math.max(0, found.record.quotaLimit - found.record.usageConsumed),
          },
        },
        {
          id: `${found.record.id}:complete`,
          event: "complete",
          data: {
            featureId: F20_FEATURE_ID,
            entitlementId: found.record.id,
            version: found.record.version,
          },
        },
      ]);
      return;
    }

    // 9, 10, 11: Single-resource routes /:id
    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const entitlementId = decodeURIComponent(idMatch[1]!);

      // 9. GET .../:id
      if (method === "GET") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;

        const found = service.getEntitlement(auth.principal.tenantId, entitlementId);
        if (!found) {
          ctx.json(ctx.res, 404, {
            code: "NOT_FOUND",
            error: "Billing entitlement not found.",
          });
          return;
        }

        ctx.json(ctx.res, 200, {
          featureId: F20_FEATURE_ID,
          contract: F20_CONTRACT,
          data: found.record,
          usageWindows: found.usageWindows,
          totalWindowUnits: found.totalWindowUnits,
        });
        return;
      }

      // 10. PATCH .../:id
      if (method === "PATCH") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        const rate = service.checkRateLimit(auth.principal.tenantId, 1);
        if (!rate.allowed) {
          ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
          ctx.json(ctx.res, 429, {
            code: "RATE_LIMITED",
            error: "Tenant rate limit exceeded.",
            retryAfterSec: rate.retryAfterSec,
          });
          return;
        }

        const raw = await readJsonSafely(ctx);
        if (!raw.ok) {
          ctx.json(ctx.res, raw.status, { code: "INVALID_JSON", error: raw.error });
          return;
        }

        const parsed = UpdateBillingEntitlementSchema.safeParse(raw.body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid billing entitlement update payload.",
            issues: parsed.error.issues,
          });
          return;
        }

        const outcome = service.updateEntitlement(
          auth.principal.tenantId,
          entitlementId,
          parsed.data,
        );
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }

        ctx.json(ctx.res, 200, {
          featureId: F20_FEATURE_ID,
          data: outcome.record,
          cloudEvent: outcome.cloudEvent,
        });
        return;
      }

      // 11. DELETE .../:id
      if (method === "DELETE") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        const rate = service.checkRateLimit(auth.principal.tenantId, 1);
        if (!rate.allowed) {
          ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
          ctx.json(ctx.res, 429, {
            code: "RATE_LIMITED",
            error: "Tenant rate limit exceeded.",
            retryAfterSec: rate.retryAfterSec,
          });
          return;
        }

        const deleted = service.deleteEntitlement(auth.principal.tenantId, entitlementId);
        if (!deleted) {
          ctx.json(ctx.res, 404, {
            code: "NOT_FOUND",
            error: "Billing entitlement not found.",
          });
          return;
        }

        ctx.json(ctx.res, 200, {
          featureId: F20_FEATURE_ID,
          deleted: true,
          id: entitlementId,
        });
        return;
      }
    }

    return PASS;
  };
}

let defaultBillingMeteringHandler: RouteHandler | null = null;

export const billingMeteringRoutes: RouteHandler = async (ctx: RouteContext) => {
  if (defaultBillingMeteringHandler === null) {
    defaultBillingMeteringHandler = createBillingMeteringRoute();
  }
  return defaultBillingMeteringHandler(ctx);
};
