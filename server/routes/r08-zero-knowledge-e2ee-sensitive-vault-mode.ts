import type { DatabaseSync } from "node:sqlite";
import {
  CheckVaultPermissionSchema,
  CreateE2eeVaultEntrySchema,
  DecryptVaultEntrySchema,
  F18_ALIAS_BASE,
  F18_API_BASE,
  F18_CONTRACT,
  F18_FEATURE_ID,
  RotateVaultKeySchema,
  UpsertVaultTupleSchema,
} from "../../security/e2ee/r08_zero_knowledge_e2ee_sensitive_vault_mode_schema.ts";
import { E2eeVaultService } from "../../security/e2ee/r08_zero_knowledge_e2ee_sensitive_vault_mode_service.ts";
import {
  authenticateBatch1Route,
  getSharedBatch4Db,
  type TenantTokenBucketLimiter,
  writeSseStream,
} from "../prod/batch4-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface CreateE2eeVaultRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimiter?: TenantTokenBucketLimiter;
  flagOverrides?: Record<string, boolean>;
}

function extractSubPath(pathname: string): string | null {
  const normalized = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  for (const prefix of [F18_API_BASE, F18_ALIAS_BASE]) {
    if (normalized === prefix) {
      return "";
    }
    if (normalized.startsWith(`${prefix}/`)) {
      return normalized.slice(prefix.length);
    }
  }
  return null;
}

async function parseJsonBody(ctx: RouteContext): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err) {
    const status =
      typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
        ? err.status
        : 400;
    const message = err instanceof Error ? err.message : "Invalid request body.";
    ctx.json(ctx.res, status, { code: "INVALID_REQUEST_BODY", error: message });
    return { ok: false };
  }
}

export function createE2eeVaultRoute(deps?: CreateE2eeVaultRouteDeps): RouteHandler {
  let cachedDb: DatabaseSync | null = deps?.db ?? null;
  let cachedService: E2eeVaultService | null = null;

  const getRuntime = (): { db: DatabaseSync; service: E2eeVaultService } => {
    const db = cachedDb ?? getSharedBatch4Db(deps?.env);
    cachedDb = db;
    if (!cachedService) {
      cachedService = new E2eeVaultService({
        db,
        env: deps?.env,
        rateLimiter: deps?.rateLimiter,
        flagOverrides: deps?.flagOverrides,
      });
    }
    return { db, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subPath = extractSubPath(ctx.path);
    if (subPath === null) {
      return PASS;
    }

    const { db, service } = getRuntime();
    const method = ctx.method.toUpperCase();

    // GET /health or /healthz
    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth(auth.principal.tenantId));
      return;
    }

    // GET /audit/verify
    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const result = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, {
        featureId: F18_FEATURE_ID,
        contract: F18_CONTRACT,
        tenantId: auth.principal.tenantId,
        ...result,
      });
      return;
    }

    // GET /tuples
    if (method === "GET" && subPath === "/tuples") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const objectId = ctx.url.searchParams.get("objectId") ?? undefined;
      const listing = service.listTuples(auth.principal.tenantId, objectId);
      ctx.json(ctx.res, 200, {
        featureId: F18_FEATURE_ID,
        ...listing,
      });
      return;
    }

    // POST /tuples
    if (method === "POST" && subPath === "/tuples") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const limit = service.checkRateLimit(auth.principal.tenantId);
      if (!limit.allowed) {
        ctx.res.setHeader("Retry-After", String(limit.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMIT_EXCEEDED",
          error: "Tenant rate limit exceeded.",
          retryAfterSec: limit.retryAfterSec,
        });
        return;
      }

      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) return;
      const parsed = UpsertVaultTupleSchema.safeParse(parsedBody.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid ReBAC tuple payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const result = service.upsertTuple(auth.principal.tenantId, parsed.data);
      ctx.json(ctx.res, 201, {
        featureId: F18_FEATURE_ID,
        ...result,
      });
      return;
    }

    // POST /check
    if (method === "POST" && subPath === "/check") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) return;
      const parsed = CheckVaultPermissionSchema.safeParse(parsedBody.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid ReBAC permission check payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const decision = service.checkPermission(auth.principal.tenantId, parsed.data);
      ctx.json(ctx.res, 200, {
        featureId: F18_FEATURE_ID,
        ...decision,
      });
      return;
    }

    // GET "" (list tenant sealed entries without plaintext)
    if (method === "GET" && subPath === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const rawLimit = ctx.url.searchParams.get("limit");
      const limit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
      const listing = service.listEntries(auth.principal.tenantId, {
        cursor,
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      ctx.json(ctx.res, 200, {
        featureId: F18_FEATURE_ID,
        contract: F18_CONTRACT,
        ...listing,
      });
      return;
    }

    // POST "" (seal secret)
    if (method === "POST" && subPath === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;

      const limit = service.checkRateLimit(auth.principal.tenantId);
      if (!limit.allowed) {
        ctx.res.setHeader("Retry-After", String(limit.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMIT_EXCEEDED",
          error: "Tenant rate limit exceeded.",
          retryAfterSec: limit.retryAfterSec,
        });
        return;
      }

      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) return;
      const parsed = CreateE2eeVaultEntrySchema.safeParse(parsedBody.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid vault seal payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.sealSecret(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
          ...(outcome.ses2Error ? { ses2Error: outcome.ses2Error } : {}),
        });
        return;
      }

      ctx.json(ctx.res, outcome.replayed ? 200 : 201, {
        featureId: F18_FEATURE_ID,
        contract: F18_CONTRACT,
        replayed: outcome.replayed,
        entry: outcome.entry,
        ownerTuple: outcome.ownerTuple,
        event: outcome.event,
        ...(outcome.ses2Error ? { ses2Error: outcome.ses2Error } : {}),
      });
      return;
    }

    // POST /:id/decrypt
    const decryptMatch = /^\/([^/]+)\/decrypt$/.exec(subPath);
    if (method === "POST" && decryptMatch && decryptMatch[1]) {
      const entryId = decodeURIComponent(decryptMatch[1]);
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const limit = service.checkRateLimit(auth.principal.tenantId);
      if (!limit.allowed) {
        ctx.res.setHeader("Retry-After", String(limit.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMIT_EXCEEDED",
          error: "Tenant rate limit exceeded.",
          retryAfterSec: limit.retryAfterSec,
        });
        return;
      }

      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) return;
      const parsed = DecryptVaultEntrySchema.safeParse(parsedBody.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid decrypt payload.",
          issues: parsed.error.issues,
        });
        return;
      }

      const outcome = service.decryptSecret(auth.principal.tenantId, entryId, parsed.data);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
          ...(outcome.decision ? { decision: outcome.decision } : {}),
        });
        return;
      }

      ctx.json(ctx.res, 200, {
        featureId: F18_FEATURE_ID,
        id: outcome.id,
        vaultKeyId: outcome.vaultKeyId,
        classification: outcome.classification,
        plaintextSecret: outcome.plaintextSecret,
        zedToken: outcome.decision.zedToken,
        decisionLatencyMs: outcome.decision.decisionLatencyMs,
        cacheHit: outcome.decision.cacheHit,
        grantedVia: outcome.decision.grantedVia,
      });
      return;
    }

    // GET /:id/stream (SSE)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch && streamMatch[1]) {
      const entryId = decodeURIComponent(streamMatch[1]);
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;

      const entry = service.getEntry(auth.principal.tenantId, entryId);
      if (!entry) {
        ctx.json(ctx.res, 404, {
          code: "VAULT_ENTRY_NOT_FOUND",
          error: "Vault entry not found for tenant.",
        });
        return;
      }

      const tuplesSnapshot = service.listTuples(auth.principal.tenantId, entryId);
      const audit = service.verifyAuditChain(auth.principal.tenantId);

      writeSseStream(ctx.res, [
        {
          id: `${entry.id}-1`,
          event: "vault.sealed_state",
          data: {
            id: entry.id,
            vaultKeyId: entry.vaultKeyId,
            classification: entry.classification,
            status: entry.status,
            version: entry.version,
          },
        },
        {
          id: `${entry.id}-2`,
          event: "vault.rebac_snapshot",
          data: {
            tupleCount: tuplesSnapshot.tuples.length,
            maxZedToken: tuplesSnapshot.maxZedToken,
          },
        },
        {
          id: `${entry.id}-3`,
          event: "vault.audit_verified",
          data: {
            valid: audit.valid,
            checkedCount: audit.checkedCount,
          },
        },
      ]);
      return;
    }

    // Single-segment /:id routes (GET, PATCH, DELETE)
    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch && idMatch[1]) {
      const entryId = decodeURIComponent(idMatch[1]);

      if (method === "GET") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const entry = service.getEntry(auth.principal.tenantId, entryId);
        if (!entry) {
          ctx.json(ctx.res, 404, {
            code: "VAULT_ENTRY_NOT_FOUND",
            error: "Vault entry not found for tenant.",
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F18_FEATURE_ID,
          entry,
        });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;

        const limit = service.checkRateLimit(auth.principal.tenantId);
        if (!limit.allowed) {
          ctx.res.setHeader("Retry-After", String(limit.retryAfterSec));
          ctx.json(ctx.res, 429, {
            code: "RATE_LIMIT_EXCEEDED",
            error: "Tenant rate limit exceeded.",
            retryAfterSec: limit.retryAfterSec,
          });
          return;
        }

        const parsedBody = await parseJsonBody(ctx);
        if (!parsedBody.ok) return;
        const parsed = RotateVaultKeySchema.safeParse(parsedBody.body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid key rotation payload.",
            issues: parsed.error.issues,
          });
          return;
        }

        const outcome = service.rotateVaultKey(auth.principal.tenantId, entryId, parsed.data);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            code: outcome.code,
            error: outcome.error,
          });
          return;
        }

        ctx.json(ctx.res, 200, {
          featureId: F18_FEATURE_ID,
          entry: outcome.entry,
          event: outcome.event,
        });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteEntry(auth.principal.tenantId, entryId);
        if (!deleted) {
          ctx.json(ctx.res, 404, {
            code: "VAULT_ENTRY_NOT_FOUND",
            error: "Vault entry not found for tenant.",
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F18_FEATURE_ID,
          deleted: true,
          id: entryId,
          usagePreserved: true,
        });
        return;
      }
    }

    return PASS;
  };
}

export const e2eeVaultRoutes: RouteHandler = createE2eeVaultRoute();
