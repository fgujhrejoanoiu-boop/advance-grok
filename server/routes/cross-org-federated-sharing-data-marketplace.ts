import type { DatabaseSync } from "node:sqlite";
import {
  CreateFederationLinkSchema,
  F37_ALIAS_BASE,
  F37_API_BASE,
  F37_CONTRACT,
  F37_FEATURE_ID,
  UpdateFederationLinkSchema,
  VerifyHandshakeSchema,
} from "../../enterprise/federation/cross_org_federated_sharing_data_marketplace_schema.ts";
import {
  FederationLinkError,
  FederationLinkService,
} from "../../enterprise/federation/cross_org_federated_sharing_data_marketplace_service.ts";
import {
  authenticateBatch8Route,
  getSharedBatch8Db,
  getValidatedSigningSecret,
  writeSseStream,
} from "../prod/batch8-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface FederationLinkRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function matchBasePath(reqPath: string): string | null {
  if (reqPath === F37_API_BASE || reqPath.startsWith(`${F37_API_BASE}/`)) {
    return reqPath.slice(F37_API_BASE.length);
  }
  if (reqPath === F37_ALIAS_BASE || reqPath.startsWith(`${F37_ALIAS_BASE}/`)) {
    return reqPath.slice(F37_ALIAS_BASE.length);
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

export function createFederationLinkRoute(
  deps: FederationLinkRouteDeps = {},
): RouteHandler {
  let cachedDb: DatabaseSync | null = null;
  let cachedService: FederationLinkService | null = null;

  const ensureInitialized = (): { db: DatabaseSync; service: FederationLinkService } => {
    const envSource = deps.env ?? process.env;
    // Lazy secret validation on first request (never eager at module import time)
    getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", envSource);
    if (!cachedDb) {
      cachedDb = deps.db ?? getSharedBatch8Db(envSource);
    }
    if (!cachedService) {
      cachedService = new FederationLinkService({
        db: cachedDb,
        env: envSource,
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
      const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth());
      return;
    }

    // Audit chain verification
    if (subPath === "/audit/verify" && method === "GET") {
      const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const verification = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, verification.valid ? 200 : 409, {
        featureId: F37_FEATURE_ID,
        contract: F37_CONTRACT,
        tenantId: auth.principal.tenantId,
        ...verification,
      });
      return;
    }

    // Handshake HMAC verification
    if (subPath === "/handshake/verify" && method === "POST") {
      const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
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
      const parsed = VerifyHandshakeSchema.safeParse(rawBody);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid handshake verification payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const result = service.verifyHandshake(auth.principal.tenantId, parsed.data);
      if (!result.valid) {
        ctx.json(ctx.res, 401, {
          featureId: F37_FEATURE_ID,
          contract: F37_CONTRACT,
          code: "INVALID_HANDSHAKE_HMAC",
          error: "Handshake HMAC signature verification failed.",
          ...result,
        });
        return;
      }
      ctx.json(ctx.res, 200, {
        featureId: F37_FEATURE_ID,
        contract: F37_CONTRACT,
        ...result,
      });
      return;
    }

    // Collection routes: GET (list), POST (create)
    if (subPath === "/") {
      if (method === "GET") {
        const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const rawLimit = ctx.url.searchParams.get("limit");
        const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
        const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
        const links = service.listFederationLinks(auth.principal.tenantId, limit);
        ctx.json(ctx.res, 200, {
          featureId: F37_FEATURE_ID,
          contract: F37_CONTRACT,
          links,
          count: links.length,
        });
        return;
      }

      if (method === "POST") {
        const auth = authenticateBatch8Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const rate = service.checkRateLimit(auth.principal.tenantId);
        if (!rate.allowed) {
          ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
          ctx.json(ctx.res, 429, {
            code: "RATE_LIMIT_EXCEEDED",
            error: "Tenant rate limit exceeded for R15-F37.",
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

        const parsed = CreateFederationLinkSchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid federation link payload.",
            issues: parsed.error.issues,
          });
          return;
        }

        try {
          const outcome = service.createFederationLink(
            auth.principal.tenantId,
            parsed.data,
          );
          ctx.json(ctx.res, outcome.idempotentReplay ? 200 : 201, {
            featureId: F37_FEATURE_ID,
            contract: F37_CONTRACT,
            idempotentReplay: outcome.idempotentReplay,
            link: outcome.link,
            event: outcome.event,
            ses2Envelope: outcome.ses2Envelope,
          });
        } catch (err) {
          if (err instanceof FederationLinkError) {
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

    // SSE stream route: GET /:id/stream
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (streamMatch && method === "GET") {
      const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const linkId = safeDecode(streamMatch[1] ?? "");
      try {
        const link = service.getFederationLink(auth.principal.tenantId, linkId);
        const frames = [
          {
            id: `${link.id}:0`,
            event: "link.negotiated",
            data: {
              linkId: link.id,
              partnerOrgId: link.partnerOrgId,
              negotiatedCapabilities: link.negotiatedCapabilities,
              negotiationLatencyMs: link.negotiationLatencyMs,
              slaPassed: link.result.slaPassed,
            },
          },
          {
            id: `${link.id}:1`,
            event: "handshake.signed",
            data: {
              linkId: link.id,
              algorithm: link.result.handshakeAlgorithm,
              handshakeHmac: link.handshakeHmac,
              rebacScope: link.result.rebacScope,
            },
          },
          {
            id: `${link.id}:final`,
            event: "link.ready",
            data: {
              linkId: link.id,
              status: link.status,
              version: link.version,
              expiresAt: link.result.expiresAt,
              auditChecksum: link.auditChecksum,
            },
          },
        ];
        writeSseStream(ctx.res, frames);
      } catch (err) {
        if (err instanceof FederationLinkError) {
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
      const linkId = safeDecode(itemMatch[1] ?? "");

      if (method === "GET") {
        const auth = authenticateBatch8Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        try {
          const link = service.getFederationLink(auth.principal.tenantId, linkId);
          ctx.json(ctx.res, 200, {
            featureId: F37_FEATURE_ID,
            contract: F37_CONTRACT,
            link,
          });
        } catch (err) {
          if (err instanceof FederationLinkError) {
            ctx.json(ctx.res, err.status, { code: err.code, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch8Route(db, ctx, ["r15:write"]);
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
        const parsed = UpdateFederationLinkSchema.safeParse(rawBody);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid federation link update payload.",
            issues: parsed.error.issues,
          });
          return;
        }
        try {
          const link = service.updateFederationLink(
            auth.principal.tenantId,
            linkId,
            parsed.data,
          );
          ctx.json(ctx.res, 200, {
            featureId: F37_FEATURE_ID,
            contract: F37_CONTRACT,
            link,
          });
        } catch (err) {
          if (err instanceof FederationLinkError) {
            ctx.json(ctx.res, err.status, { code: err.code, error: err.message });
            return;
          }
          throw err;
        }
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch8Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        try {
          service.deleteFederationLink(auth.principal.tenantId, linkId);
          ctx.json(ctx.res, 200, {
            featureId: F37_FEATURE_ID,
            deleted: true,
            id: linkId,
          });
        } catch (err) {
          if (err instanceof FederationLinkError) {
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

export const federationLinkRoutes: RouteHandler = createFederationLinkRoute();
