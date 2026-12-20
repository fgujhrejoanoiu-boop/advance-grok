import type { DatabaseSync } from "node:sqlite";
import {
  F17_ALIAS_BASE,
  F17_API_BASE,
  F17_FEATURE_ID,
} from "../../db/storage/postgres_object_store_partitioning_backup_schema.ts";
import { StoragePartitionService } from "../../db/storage/postgres_object_store_partitioning_backup_service.ts";
import {
  authenticateBatch1Route,
  getSharedBatch4Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  writeSseStream,
} from "../prod/batch4-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface StoragePartitionRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimiter?: TenantTokenBucketLimiter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  featureFlagOverrides?: Record<string, boolean>;
}

function extractSubPath(pathname: string): string | null {
  for (const base of [F17_API_BASE, F17_ALIAS_BASE]) {
    if (pathname === base || pathname === `${base}/`) {
      return "";
    }
    if (pathname.startsWith(`${base}/`)) {
      return pathname.slice(base.length);
    }
  }
  return null;
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

async function readJsonBodySafe(
  ctx: RouteContext,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body = await ctx.readBody(ctx.req);
    return { ok: true, body };
  } catch (err) {
    const status =
      typeof err === "object" &&
      err !== null &&
      "status" in err &&
      typeof (err as { status: unknown }).status === "number"
        ? (err as { status: number }).status
        : 400;
    const message = err instanceof Error ? err.message : "Invalid request body.";
    ctx.json(ctx.res, status, { error: message, code: "INVALID_BODY" });
    return { ok: false };
  }
}

export function createStoragePartitionRoute(deps?: StoragePartitionRouteDeps): RouteHandler {
  const db = deps?.db ?? getSharedBatch4Db(deps?.env);
  const service = new StoragePartitionService({
    db,
    rateLimiter: deps?.rateLimiter,
    circuitBreaker: deps?.circuitBreaker,
    featureFlagOverrides: deps?.featureFlagOverrides,
  });

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const subPath = extractSubPath(ctx.path);
    if (subPath === null) {
      return PASS;
    }

    const method = ctx.method.toUpperCase();

    if (method === "GET" && (subPath === "/health" || subPath === "/healthz")) {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, service.getHealth());
      return;
    }

    if (method === "GET" && subPath === "/audit/verify") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const report = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, {
        featureId: F17_FEATURE_ID,
        tenantId: auth.principal.tenantId,
        ...report,
      });
      return;
    }

    if (method === "GET" && subPath === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const cursor = ctx.url.searchParams.get("cursor") ?? undefined;
      const limitParam = ctx.url.searchParams.get("limit");
      const parsedLimit = limitParam !== null ? Number.parseInt(limitParam, 10) : undefined;
      const limit = parsedLimit !== undefined && !Number.isNaN(parsedLimit) ? parsedLimit : undefined;
      const page = service.listPartitions(auth.principal.tenantId, { cursor, limit });
      ctx.json(ctx.res, 200, {
        featureId: F17_FEATURE_ID,
        items: page.items,
        nextCursor: page.nextCursor,
      });
      return;
    }

    if (method === "POST" && subPath === "") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const bodyResult = await readJsonBodySafe(ctx);
      if (!bodyResult.ok) return;

      const outcome = service.createPartition(auth.principal.tenantId, bodyResult.body);
      if (!outcome.ok) {
        if (outcome.status === 429 && outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(ctx.res, outcome.status, {
          error: outcome.error,
          code: outcome.code,
          ...(outcome.retryAfterSec !== undefined ? { retryAfterSec: outcome.retryAfterSec } : {}),
          ...(outcome.details !== undefined ? { details: outcome.details } : {}),
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        featureId: F17_FEATURE_ID,
        replayed: outcome.replayed,
        degraded_fallback_used: outcome.degraded_fallback_used,
        partition: outcome.partition,
        ...(outcome.errorEnvelope ? { errorEnvelope: outcome.errorEnvelope } : {}),
        event: outcome.event,
      });
      return;
    }

    if (method === "POST" && subPath === "/backups") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const bodyResult = await readJsonBodySafe(ctx);
      if (!bodyResult.ok) return;

      const outcome = service.createBackupManifest(auth.principal.tenantId, bodyResult.body);
      if (!outcome.ok) {
        if (outcome.status === 429 && outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(ctx.res, outcome.status, {
          error: outcome.error,
          code: outcome.code,
          ...(outcome.details !== undefined ? { details: outcome.details } : {}),
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        featureId: F17_FEATURE_ID,
        manifest: outcome.manifest,
        event: outcome.event,
      });
      return;
    }

    const backupsMatch = /^\/backups\/([^/]+)$/.exec(subPath);
    if (method === "GET" && backupsMatch) {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const partitionId = decodeSegment(backupsMatch[1] ?? "");
      if (!partitionId) {
        ctx.json(ctx.res, 400, { error: "Invalid partitionId path parameter.", code: "INVALID_PATH" });
        return;
      }
      const manifests = service.listBackupManifests(auth.principal.tenantId, partitionId);
      if (manifests === null) {
        ctx.json(ctx.res, 404, { error: "Storage partition not found.", code: "NOT_FOUND" });
        return;
      }
      ctx.json(ctx.res, 200, {
        featureId: F17_FEATURE_ID,
        partitionId,
        manifests,
      });
      return;
    }

    if (method === "POST" && subPath === "/pitr/verify") {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const bodyResult = await readJsonBodySafe(ctx);
      if (!bodyResult.ok) return;

      const outcome = service.verifyPitr(auth.principal.tenantId, bodyResult.body);
      if (!outcome.ok) {
        ctx.json(ctx.res, outcome.status, {
          error: outcome.error,
          code: outcome.code,
          ...(outcome.details !== undefined ? { details: outcome.details } : {}),
        });
        return;
      }

      ctx.json(ctx.res, outcome.status, {
        featureId: F17_FEATURE_ID,
        pitr: outcome.pitr,
      });
      return;
    }

    const streamMatch = /^\/([^/]+)\/stream$/.exec(subPath);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const id = decodeSegment(streamMatch[1] ?? "");
      if (!id) {
        ctx.json(ctx.res, 400, { error: "Invalid partition id.", code: "INVALID_PATH" });
        return;
      }
      const partition = service.getPartition(auth.principal.tenantId, id);
      if (!partition) {
        ctx.json(ctx.res, 404, { error: "Storage partition not found.", code: "NOT_FOUND" });
        return;
      }
      const manifests = service.listBackupManifests(auth.principal.tenantId, id) ?? [];
      writeSseStream(ctx.res, [
        {
          id: `${partition.id}-1`,
          event: "partition.verified",
          data: {
            partitionId: partition.id,
            tableName: partition.tableName,
            shardBucket: partition.shardBucket,
            lifecycleStatus: partition.lifecycleStatus,
            version: partition.version,
          },
        },
        {
          id: `${partition.id}-2`,
          event: "backup.manifests.checked",
          data: {
            partitionId: partition.id,
            manifestCount: manifests.length,
            latestManifestSha256: manifests[0]?.manifestSha256 ?? null,
          },
        },
        {
          id: `${partition.id}-3`,
          event: "pitr.ready",
          data: {
            partitionId: partition.id,
            ready: manifests.length > 0,
            backupPrefixUri: partition.result.backupPrefixUri,
          },
        },
      ]);
      return;
    }

    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (idMatch) {
      const id = decodeSegment(idMatch[1] ?? "");
      if (!id || id === "health" || id === "healthz" || id === "backups" || id === "pitr" || id === "audit") {
        return PASS;
      }

      if (method === "GET") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const partition = service.getPartition(auth.principal.tenantId, id);
        if (!partition) {
          ctx.json(ctx.res, 404, { error: "Storage partition not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F17_FEATURE_ID,
          partition,
        });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const bodyResult = await readJsonBodySafe(ctx);
        if (!bodyResult.ok) return;

        const outcome = service.updatePartitionLifecycle(auth.principal.tenantId, id, bodyResult.body);
        if (!outcome.ok) {
          ctx.json(ctx.res, outcome.status, {
            error: outcome.error,
            code: outcome.code,
            ...(outcome.details !== undefined ? { details: outcome.details } : {}),
          });
          return;
        }

        ctx.json(ctx.res, outcome.status, {
          featureId: F17_FEATURE_ID,
          partition: outcome.partition,
          event: outcome.event,
        });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch1Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.deletePartition(auth.principal.tenantId, id);
        if (!deleted) {
          ctx.json(ctx.res, 404, { error: "Storage partition not found.", code: "NOT_FOUND" });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F17_FEATURE_ID,
          deleted: true,
          id,
        });
        return;
      }
    }

    return PASS;
  };
}

let cachedDefaultRoute: RouteHandler | null = null;

export const storagePartitionRoutes: RouteHandler = async (ctx: RouteContext) => {
  if (cachedDefaultRoute === null) {
    cachedDefaultRoute = createStoragePartitionRoute();
  }
  return cachedDefaultRoute(ctx);
};
