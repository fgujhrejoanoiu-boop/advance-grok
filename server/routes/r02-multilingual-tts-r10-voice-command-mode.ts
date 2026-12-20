import type { DatabaseSync } from "node:sqlite";
import {
  authenticateBatch6Route,
  evaluateBatch6FeatureFlag,
  getSharedBatch6Db,
  writeSseStream,
} from "../prod/batch6-runtime.ts";
import {
  CreateAudioSessionSchema,
  F29_ALIAS_BASE,
  F29_API_BASE,
  F29_CONTRACT,
  F29_FEATURE_ID,
  UpdateAudioSessionSchema,
  VadEndpointSchema,
  VoiceCommandSchema,
} from "../../voice/multimodal/r02_multilingual_tts_r10_voice_command_mode_schema.ts";
import {
  detectVadEndpoint,
  parseVoiceCommand,
  VoiceMultimodalService,
} from "../../voice/multimodal/r02_multilingual_tts_r10_voice_command_mode_service.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

export interface VoiceMultimodalRouteDeps {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

function matchBasePrefix(pathname: string): string | null {
  if (pathname === F29_API_BASE || pathname.startsWith(`${F29_API_BASE}/`)) {
    return F29_API_BASE;
  }
  if (pathname === F29_ALIAS_BASE || pathname.startsWith(`${F29_ALIAS_BASE}/`)) {
    return F29_ALIAS_BASE;
  }
  return null;
}

function parseJsonBody(raw: string): { ok: true; data: unknown } | { ok: false } {
  if (!raw || raw.trim().length === 0) {
    return { ok: false };
  }
  try {
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

export function createVoiceMultimodalRoute(deps?: VoiceMultimodalRouteDeps): RouteHandler {
  let cachedService: VoiceMultimodalService | null = null;
  let cachedDb: DatabaseSync | null = null;

  const getRuntime = (): { db: DatabaseSync; service: VoiceMultimodalService } => {
    const db = deps?.db ?? getSharedBatch6Db(deps?.env);
    if (!cachedService || cachedDb !== db) {
      cachedDb = db;
      cachedService = new VoiceMultimodalService(db, {
        rateLimitCapacity: deps?.rateLimitCapacity,
      });
    }
    return { db, service: cachedService };
  };

  return async (ctx: RouteContext): Promise<typeof PASS | void> => {
    const base = matchBasePrefix(ctx.url.pathname);
    if (!base) {
      return PASS;
    }

    const suffix = ctx.url.pathname.slice(base.length);
    const method = ctx.method.toUpperCase();
    const { db, service } = getRuntime();

    // GET .../health and .../healthz
    if (method === "GET" && (suffix === "/health" || suffix === "/healthz")) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      ctx.json(ctx.res, 200, {
        ok: true,
        featureId: F29_FEATURE_ID,
        contract: F29_CONTRACT,
        tenantId: auth.principal.tenantId,
        circuitState: service.breaker.getState(),
        otelBufferSize: service.otelBuffer.size(),
        flags: {
          sileroVadEndpointing: evaluateBatch6FeatureFlag("r15.f29.silero_vad_endpointing"),
          streamingOpusPcm: evaluateBatch6FeatureFlag("r15.f29.streaming_opus_pcm"),
        },
      });
      return;
    }

    // GET .../audit/verify
    if (method === "GET" && suffix === "/audit/verify") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const result = service.verifyAuditChain(auth.principal.tenantId);
      ctx.json(ctx.res, 200, {
        featureId: F29_FEATURE_ID,
        tenantId: auth.principal.tenantId,
        audit: result,
      });
      return;
    }

    // POST .../vad
    if (method === "POST" && suffix === "/vad") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const parsedJson = parseJsonBody(await ctx.readBody(ctx.req));
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Request body must be valid JSON." });
        return;
      }
      const parsed = VadEndpointSchema.safeParse(parsedJson.data);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid VAD endpoint payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const result = detectVadEndpoint(parsed.data);
      ctx.json(ctx.res, 200, {
        featureId: F29_FEATURE_ID,
        vad: result,
      });
      return;
    }

    // POST .../command
    if (method === "POST" && suffix === "/command") {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const parsedJson = parseJsonBody(await ctx.readBody(ctx.req));
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Request body must be valid JSON." });
        return;
      }
      const parsed = VoiceCommandSchema.safeParse(parsedJson.data);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid voice command payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const command = parseVoiceCommand(parsed.data);
      ctx.json(ctx.res, 200, {
        featureId: F29_FEATURE_ID,
        command,
      });
      return;
    }

    // GET ... (cursor-paginated list)
    if (method === "GET" && (suffix === "" || suffix === "/")) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const cursor = ctx.url.searchParams.get("cursor");
      const rawLimit = ctx.url.searchParams.get("limit");
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 20;
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 20;
      const listed = service.repo.listByTenant({
        tenantId: auth.principal.tenantId,
        cursor,
        limit,
      });
      ctx.json(ctx.res, 200, {
        featureId: F29_FEATURE_ID,
        items: listed.items,
        nextCursor: listed.nextCursor,
      });
      return;
    }

    // POST ... (create audio session)
    if (method === "POST" && (suffix === "" || suffix === "/")) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
      if (!auth.ok) return;
      const parsedJson = parseJsonBody(await ctx.readBody(ctx.req));
      if (!parsedJson.ok) {
        ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Request body must be valid JSON." });
        return;
      }
      const parsed = CreateAudioSessionSchema.safeParse(parsedJson.data);
      if (!parsed.success) {
        ctx.json(ctx.res, 400, {
          code: "VALIDATION_ERROR",
          error: "Invalid audio session payload.",
          issues: parsed.error.issues,
        });
        return;
      }
      const outcome = service.createSession(auth.principal.tenantId, parsed.data);
      if (!outcome.ok) {
        if (outcome.retryAfterSec !== undefined) {
          ctx.res.setHeader("Retry-After", String(outcome.retryAfterSec));
        }
        ctx.json(ctx.res, outcome.status, {
          code: outcome.code,
          error: outcome.error,
          ...(outcome.retryAfterSec !== undefined ? { retryAfterSec: outcome.retryAfterSec } : {}),
        });
        return;
      }
      ctx.json(ctx.res, outcome.status, {
        featureId: F29_FEATURE_ID,
        contract: F29_CONTRACT,
        replayed: outcome.replayed,
        session: outcome.record,
        event: outcome.event,
        ...(outcome.degradedError ? { degradedError: outcome.degradedError } : {}),
      });
      return;
    }

    // GET .../:id/stream (SSE stream emitting audio chunk metadata frames)
    const streamMatch = /^\/([^/]+)\/stream$/.exec(suffix);
    if (method === "GET" && streamMatch) {
      const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
      if (!auth.ok) return;
      const sessionId = decodeURIComponent(streamMatch[1] ?? "");
      const record = service.repo.findById(auth.principal.tenantId, sessionId);
      if (!record) {
        ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Audio session not found." });
        return;
      }
      const frames: Array<{ id: string; event: string; data: Record<string, unknown> }> = record.result.chunks.map((chunk) => ({
        id: `${record.id}-${chunk.sequence}`,
        event: "audio.chunk",
        data: {
          sessionId: record.id,
          sequence: chunk.sequence,
          codec: chunk.codec,
          locale: chunk.locale,
          byteLength: chunk.byteLength,
          durationMs: chunk.durationMs,
          sha256: chunk.sha256,
        },
      }));
      frames.push({
        id: `${record.id}-done`,
        event: "audio.done",
        data: {
          sessionId: record.id,
          chunkCount: record.chunkCount,
          ttfaMs: record.ttfaMs,
          digestSha256: record.result.digestSha256,
          degradedFallbackUsed: record.degradedFallbackUsed,
        },
      });
      writeSseStream(ctx.res, frames);
      return;
    }

    // /:id routes
    const idMatch = /^\/([^/]+)$/.exec(suffix);
    if (idMatch) {
      const sessionId = decodeURIComponent(idMatch[1] ?? "");

      if (method === "GET") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:read"]);
        if (!auth.ok) return;
        const record = service.repo.findById(auth.principal.tenantId, sessionId);
        if (!record) {
          ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Audio session not found." });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F29_FEATURE_ID,
          session: record,
        });
        return;
      }

      if (method === "PATCH") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const parsedJson = parseJsonBody(await ctx.readBody(ctx.req));
        if (!parsedJson.ok) {
          ctx.json(ctx.res, 400, { code: "INVALID_JSON", error: "Request body must be valid JSON." });
          return;
        }
        const parsed = UpdateAudioSessionSchema.safeParse(parsedJson.data);
        if (!parsed.success) {
          ctx.json(ctx.res, 400, {
            code: "VALIDATION_ERROR",
            error: "Invalid update payload.",
            issues: parsed.error.issues,
          });
          return;
        }
        const updated = service.repo.updateWithOptimisticLock(
          auth.principal.tenantId,
          sessionId,
          parsed.data.expectedVersion,
          parsed.data.status,
          new Date().toISOString(),
        );
        if (!updated.ok) {
          if (updated.reason === "not_found") {
            ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Audio session not found." });
            return;
          }
          ctx.json(ctx.res, 409, {
            code: "OPTIMISTIC_LOCK_CONFLICT",
            error: `Version conflict: expected ${parsed.data.expectedVersion}, current is ${updated.currentVersion ?? "unknown"}.`,
          });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F29_FEATURE_ID,
          session: updated.record,
        });
        return;
      }

      if (method === "DELETE") {
        const auth = authenticateBatch6Route(db, ctx, ["r15:write"]);
        if (!auth.ok) return;
        const deleted = service.repo.deleteById(auth.principal.tenantId, sessionId);
        if (!deleted) {
          ctx.json(ctx.res, 404, { code: "NOT_FOUND", error: "Audio session not found." });
          return;
        }
        ctx.json(ctx.res, 200, {
          featureId: F29_FEATURE_ID,
          deleted: true,
          id: sessionId,
        });
        return;
      }
    }

    return PASS;
  };
}

export const voiceMultimodalRoutes: RouteHandler = createVoiceMultimodalRoute();
