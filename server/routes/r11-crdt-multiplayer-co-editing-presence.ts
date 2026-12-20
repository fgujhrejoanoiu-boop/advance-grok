import type { DatabaseSync } from "node:sqlite";
import {
  ApplyCrdtDeltaSchema,
  CreateCrdtSnapshotSchema,
  F22_ALIAS_BASE,
  F22_API_BASE,
  F22_EVENT_TYPE,
  F22_FEATURE_ID,
  SyncStateVectorSchema,
  UpsertPresenceSchema,
} from "../../collab/crdt/r11_crdt_multiplayer_co_editing_presence_schema.ts";
import { CrdtCollabService } from "../../collab/crdt/r11_crdt_multiplayer_co_editing_presence_service.ts";
import {
  authenticateBatch5Route,
  getSharedBatch5Db,
  writeSseStream,
} from "../prod/batch5-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface CrdtCollabRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function matchBasePrefix(pathname: string): string | null {
  if (pathname === F22_API_BASE || pathname.startsWith(`${F22_API_BASE}/`)) {
    return F22_API_BASE;
  }
  if (pathname === F22_ALIAS_BASE || pathname.startsWith(`${F22_ALIAS_BASE}/`)) {
    return F22_ALIAS_BASE;
  }
  return null;
}

async function parseJsonBody(ctx: RouteContext): Promise<{ ok: true; data: unknown } | { ok: false }> {
  const raw = await ctx.readBody(ctx.req);
  if (!raw || raw.trim().length === 0) {
    return { ok: false };
  }
  try {
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

export function createCrdtCollabRoute(deps?: CrdtCollabRouteDeps): RouteHandler {
  const db = deps?.db ?? getSharedBatch5Db(deps?.env);
  const service = new CrdtCollabService(db, {
    rateLimitCapacity: deps?.rateLimitCapacity,
  });

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const pathname = ctx.url.pathname;
    const base = matchBasePrefix(pathname);
    if (!base) {
      return PASS;
    }

    const subPath = pathname.slice(base.length);
    const method = ctx.method.toUpperCase();

    // GET .../health | .../healthz
    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth());
      return;
    }

    // GET .../audit/verify
    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const report = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, report.ok ? 200 : 409, {
        featureId: F22_FEATURE_ID,
        ...report,
      });
      return;
    }

    // POST .../presence
    if (method === "POST" && subPath === "/presence") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Request body must be valid JSON." });
        return;
      }
      const parsed = UpsertPresenceSchema.safeParse(parsedBody.data);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { code: "VALIDATION_ERROR", error: parsed.error.message });
        return;
      }
      const outcome = service.upsertPresence(auth.principal.tenantId, parsed.data);
      if (!outcome.ok || !outcome.session) {
        ctx.json(ctx.res, outcome.statusCode, {
          code: outcome.code ?? "PRESENCE_ERROR",
          error: outcome.error ?? "Failed to update presence session.",
        });
        return;
      }
      ctx.json(ctx.res, 200, outcome.session);
      return;
    }

    // GET .../presence?docId=...
    if (method === "GET" && subPath === "/presence") {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const docId = ctx.url.searchParams.get("docId")?.trim() ?? "";
      if (docId.length === 0) {
        ctx.json(ctx.res, 400, { code: "MISSING_DOC_ID", error: "Query parameter docId is required." });
        return;
      }
      const list = service.listActivePresence(auth.principal.tenantId, docId);
      ctx.json(ctx.res, 200, list);
      return;
    }

    // GET ... (cursor-paginated list)
    if (method === "GET" && (subPath === "" || subPath === "/")) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const limitParam = Number(ctx.url.searchParams.get("limit") ?? "20");
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 20;
      const page = service.listSnapshots(auth.principal.tenantId, cursor, limit);
      ctx.json(ctx.res, 200, page);
      return;
    }

    // POST ... (create CRDT snapshot)
    if (method === "POST" && (subPath === "" || subPath === "/")) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const rate = service.checkRateLimit(auth.principal.tenantId);
      if (!rate.allowed) {
        ctx.res.setHeader("Retry-After", String(rate.retryAfterSec));
        ctx.json(ctx.res, 429, {
          code: "RATE_LIMITED",
          error: "Tenant rate limit exceeded.",
          retryAfterSec: rate.retryAfterSec,
        });
        return;
      }
      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Request body must be valid JSON." });
        return;
      }
      const parsed = CreateCrdtSnapshotSchema.safeParse(parsedBody.data);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { code: "VALIDATION_ERROR", error: parsed.error.message });
        return;
      }
      const outcome = service.createSnapshot(auth.principal.tenantId, parsed.data);
      if (!outcome.ok || !outcome.snapshot) {
        ctx.json(ctx.res, outcome.statusCode, {
          code: outcome.code ?? "CREATE_FAILED",
          error: outcome.error ?? "Failed to create CRDT snapshot.",
        });
        return;
      }
      ctx.json(ctx.res, outcome.statusCode, {
        ...outcome.snapshot,
        replayed: outcome.replayed ?? false,
        event: outcome.event,
        ...(outcome.errorEnvelope ? { errorEnvelope: outcome.errorEnvelope } : {}),
      });
      return;
    }

    // POST .../:id/sync
    const syncMatch = /^\/([^/]+)\/sync$/.exec(subPath);
    if (method === "POST" && syncMatch) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const id = decodeURIComponent(syncMatch[1] ?? "");
      const parsedBody = await parseJsonBody(ctx);
      if (!parsedBody.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Request body must be valid JSON." });
        return;
      }
      const parsed = SyncStateVectorSchema.safeParse(parsedBody.data);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, { code: "VALIDATION_ERROR", error: parsed.error.message });
        return;
      }
      const outcome = service.syncStateVector(
        auth.principal.tenantId,
        id,
        parsed.data.remoteStateVector,
      );
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.statusCode, {
          code: outcome.code ?? "SYNC_FAILED",
          error: outcome.error ?? "State vector sync failed.",
        });
        return;
      }
      ctx.json(ctx.res, 200, {
        snapshotId: outcome.snapshotId,
        docId: outcome.docId,
        serverStateVector: outcome.serverStateVector,
        missingOperations: outcome.missingOperations,
        missingCount: outcome.missingCount,
        snapshotDigest: outcome.snapshotDigest,
      });
      return;
    }

    // GET .../:id/stream (SSE)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const id = decodeURIComponent(streamMatch[1] ?? "");
      const snapshot = service.getSnapshot(auth.principal.tenantId, id);
      if (!snapshot) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "CRDT snapshot not found." });
        return;
      }
      const activePresence = service.listActivePresence(auth.principal.tenantId, snapshot.docId);
      writeSseStream(ctx.res, [
        {
          id: `${snapshot.id}:v${snapshot.version}`,
          event: F22_EVENT_TYPE,
          data: {
            snapshotId: snapshot.id,
            docId: snapshot.docId,
            version: snapshot.version,
            snapshotDigest: snapshot.snapshotDigest,
            stateVector: snapshot.stateVector,
          },
        },
        {
          id: `${snapshot.id}:presence`,
          event: "presence",
          data: {
            docId: snapshot.docId,
            activeCount: activePresence.activeCount,
            sessions: activePresence.sessions,
          },
        },
      ]);
      return;
    }

    // Item routes: GET/PATCH/DELETE .../:id
    const itemMatch = /^\/([^/]+)$/.exec(subPath);
    if (itemMatch) {
      const id = decodeURIComponent(itemMatch[1] ?? "");
      if (id === "health" || id === "healthz" || id === "presence") {
        return PASS;
      }

      if (method === "GET") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const snapshot = service.getSnapshot(auth.principal.tenantId, id);
        if (!snapshot) {
          ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "CRDT snapshot not found." });
          return;
        }
        ctx.json(ctx.res, 200, snapshot);
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const parsedBody = await parseJsonBody(ctx);
        if (!parsedBody.ok) {
          ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Request body must be valid JSON." });
          return;
        }
        const parsed = ApplyCrdtDeltaSchema.safeParse(parsedBody.data);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, { code: "VALIDATION_ERROR", error: parsed.error.message });
          return;
        }
        const outcome = service.applyDelta(auth.principal.tenantId, id, parsed.data);
        if (!outcome.ok || !outcome.snapshot) {
          ctx.json(ctx.res, outcome.statusCode, {
            code: outcome.code ?? "UPDATE_FAILED",
            error: outcome.error ?? "Failed to apply CRDT delta.",
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          ...outcome.snapshot,
          event: outcome.event,
        });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch5Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deleteSnapshot(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "CRDT snapshot not found." });
          return;
        }
        ctx.json(ctx.res, 200, { deleted: true, id });
        return;
      }
    }

    return PASS;
  };
}

export const crdtCollabRoutes: RouteHandler = createCrdtCollabRoute();
