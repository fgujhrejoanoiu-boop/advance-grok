import type { DatabaseSync } from "node:sqlite";
import {
  CreatePwaSyncSchema,
  F34_ALIAS_BASE,
  F34_API_BASE,
  F34_CONTRACT,
  F34_FEATURE_ID,
  SignPushAlertSchema,
  UpdatePwaSyncSchema,
  type PwaSyncResult,
} from "../../mobile/pwa/offline_first_responsive_pwa_push_alerts_schema.ts";
import { OfflinePwaService } from "../../mobile/pwa/offline_first_responsive_pwa_push_alerts_service.ts";
import {
  authenticateBatch7Route,
  getSharedBatch7Db,
  writeSseStream,
} from "../prod/batch7-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface OfflinePwaRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function matchSubpath(pathname: string): string | null {
  if (pathname === F34_API_BASE || pathname === F34_ALIAS_BASE) {
    return "";
  }
  if (pathname.startsWith(`${F34_API_BASE}/`)) {
    return pathname.slice(F34_API_BASE.length);
  }
  if (pathname.startsWith(`${F34_ALIAS_BASE}/`)) {
    return pathname.slice(F34_ALIAS_BASE.length);
  }
  return null;
}

async function readJsonBody(ctx: RouteContext): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err) {
    const status =
      typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
        ? err.status
        : 400;
    const message = err instanceof Error ? err.message : "Invalid JSON body.";
    ctx.json(ctx.res, status, { error: message, code: "INVALID_JSON" });
    return { ok: false };
  }
}

export function createOfflinePwaRoute(deps: OfflinePwaRouteDeps = {}): RouteHandler {
  let cachedDb: DatabaseSync | null = deps.db ?? null;
  let cachedService: OfflinePwaService | null = null;

  const getDb = (): DatabaseSync => {
    if (cachedDb === null) {
      cachedDb = getSharedBatch7Db(deps.env ?? process.env);
    }
    return cachedDb;
  };

  const getService = (): OfflinePwaService => {
    if (cachedService === null) {
      cachedService = new OfflinePwaService({
        db: getDb(),
        env: deps.env ?? process.env,
        rateLimitCapacity: deps.rateLimitCapacity,
      });
    }
    return cachedService;
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subpath = matchSubpath(ctx.path);
    if (subpath === null) {
      return PASS;
    }

    const db = getDb();

    // GET .../health or .../healthz
    if (ctx.method === "GET" && (subpath === "/health" || subpath === "/healthz")) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const service = getService();
      const health = service.getHealth(auth.principal.tenantId);
      ctx.json(ctx.res, 200, health);
      return;
    }

    // GET .../audit/verify
    if (ctx.method === "GET" && subpath === "/audit/verify") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const service = getService();
      const verification = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, {
        featureId: F34_FEATURE_ID,
        contract: F34_CONTRACT,
        ...verification,
      });
      return;
    }

    // POST .../push/sign
    if (ctx.method === "POST" && subpath === "/push/sign") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const service = getService();
      const rate = service.consumeRateLimit(auth.principal.tenantId);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: "Rate limit exceeded for tenant.",
          code: "RATE_LIMITED",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }
      const parsedBody = await readJsonBody(ctx);
      if (!parsedBody.ok) return;
      const parsed = SignPushAlertSchema.safeParse(parsedBody.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid push alert signing payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }
      const signed = service.signPushAlert(auth.principal.tenantId, parsed.data);
      ctx.json(ctx.res, 200, {
        featureId: F34_FEATURE_ID,
        alert: signed,
      });
      return;
    }

    // GET ... (list)
    if (ctx.method === "GET" && subpath === "") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const service = getService();
      const limitParam = ctx.url.searchParams.get("limit");
      const parsedLimit = limitParam ? Number(limitParam) : 50;
      const limit = Number.isFinite(parsedLimit) ? parsedLimit : 50;
      const deviceId = ctx.url.searchParams.get("deviceId") ?? undefined;
      const records = service.listRecords(auth.principal.tenantId, limit, deviceId);
      ctx.json(ctx.res, 200, {
        featureId: F34_FEATURE_ID,
        contract: F34_CONTRACT,
        items: records,
      });
      return;
    }

    // POST ... (reconcile offline mutation queue)
    if (ctx.method === "POST" && subpath === "") {
      const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const service = getService();
      const rate = service.consumeRateLimit(auth.principal.tenantId);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          error: "Rate limit exceeded for tenant.",
          code: "RATE_LIMITED",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }
      const parsedBody = await readJsonBody(ctx);
      if (!parsedBody.ok) return;
      const parsed = CreatePwaSyncSchema.safeParse(parsedBody.body);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          error: "Invalid offline PWA sync payload.",
          code: "VALIDATION_ERROR",
          issues: parsed.error.issues,
        });
        return;
      }
      const outcome = service.reconcileAndPersist(auth.principal.tenantId, parsed.data);
      if (outcome.kind === "idempotency_conflict") {
        ctx.json(ctx.res, 409, {
          error: outcome.message,
          code: "IDEMPOTENCY_CONFLICT",
        });
        return;
      }
      ctx.json(ctx.res, outcome.kind === "created" ? 201 : 200, {
        featureId: F34_FEATURE_ID,
        contract: F34_CONTRACT,
        replayed: outcome.kind === "replayed",
        record: outcome.record,
        result: outcome.result,
        cloudEvent: outcome.cloudEvent,
        ses2Error: outcome.ses2Error ?? null,
      });
      return;
    }

    // GET .../:id/stream (SSE)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subpath);
    if (ctx.method === "GET" && streamMatch) {
      const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const service = getService();
      const id = decodeURIComponent(streamMatch[1]);
      const record = service.getRecord(auth.principal.tenantId, id);
      if (!record) {
        ctx.json(ctx.res, 404, { error: "Sync record not found.", code: "NOT_FOUND" });
        return;
      }
      const result = JSON.parse(record.resultJson) as PwaSyncResult;
      writeSseStream(ctx.res, [
        {
          id: `${record.id}:1`,
          event: "sync.started",
          data: {
            id: record.id,
            deviceId: record.deviceId,
            lastKnownCursor: result.lastKnownCursor,
            receivedCount: result.receivedCount,
          },
        },
        {
          id: `${record.id}:2`,
          event: "sync.reconciled",
          data: {
            id: record.id,
            syncCursor: record.syncCursor,
            deduplicatedCount: result.deduplicatedCount,
            conflictCount: result.conflictCount,
            lighthousePwaScore: record.lighthousePwaScore,
          },
        },
        {
          id: `${record.id}:3`,
          event: "sync.completed",
          data: {
            id: record.id,
            status: record.status,
            degradedFallbackUsed: record.degradedFallbackUsed,
            auditChecksum: record.auditChecksum,
          },
        },
      ]);
      return;
    }

    // /:id routes
    const idMatch = /^\/([^/]+)$/.exec(subpath);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);

      if (ctx.method === "GET") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const service = getService();
        const record = service.getRecord(auth.principal.tenantId, id);
        if (!record) {
          ctx.json(ctx.res, 404, { error: "Sync record not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F34_FEATURE_ID,
          contract: F34_CONTRACT,
          record,
          result: JSON.parse(record.resultJson) as PwaSyncResult,
        });
        return;
      }

      if (ctx.method === "PATCH") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const service = getService();
        const parsedBody = await readJsonBody(ctx);
        if (!parsedBody.ok) return;
        const parsed = UpdatePwaSyncSchema.safeParse(parsedBody.body);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            error: "Invalid update payload.",
            code: "VALIDATION_ERROR",
            issues: parsed.error.issues,
          });
          return;
        }
        const updated = service.updateRecord(
          auth.principal.tenantId,
          id,
          parsed.data.expectedVersion,
          parsed.data.status,
        );
        if (updated.kind === "not_found") {
          ctx.json(ctx.res, 404, { error: "Sync record not found.", code: "NOT_FOUND" });
          return;
        }
        if (updated.kind === "conflict") {
          ctx.json(ctx.res, 409, {
            error: "Optimistic locking version mismatch.",
            code: "VERSION_CONFLICT",
            currentVersion: updated.currentVersion,
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F34_FEATURE_ID,
          contract: F34_CONTRACT,
          record: updated.record,
        });
        return;
      }

      if (ctx.method === "DELETE") {
        const auth = authenticateBatch7Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const service = getService();
        const deleted = service.deleteRecord(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { error: "Sync record not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id });
        return;
      }
    }

    return PASS;
  };
}

export const offlinePwaRoutes: RouteHandler = createOfflinePwaRoute();
