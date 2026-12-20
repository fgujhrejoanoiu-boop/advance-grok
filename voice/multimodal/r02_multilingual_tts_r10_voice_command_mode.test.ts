import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { getTenantUsageTotal, openBatch6Db } from "../../server/prod/batch6-runtime.ts";
import { PASS, type RouteContext } from "../../server/routes/pass.ts";
import { createVoiceMultimodalRoute } from "../../server/routes/r02-multilingual-tts-r10-voice-command-mode.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import { F29_ALIAS_BASE, F29_API_BASE, F29_FEATURE_ID } from "./r02_multilingual_tts_r10_voice_command_mode_schema.ts";

interface CapturedResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

function makeMockRes(): { res: ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { statusCode: 200, headers: {}, body: "" };
  const res = {
    headersSent: false,
    writableEnded: false,
    set statusCode(code: number) {
      captured.statusCode = code;
    },
    get statusCode(): number {
      return captured.statusCode;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      captured.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(",") : String(value);
      return this;
    },
    getHeader(name: string) {
      return captured.headers[name.toLowerCase()];
    },
    writeHead(code: number, headers?: Record<string, string>) {
      (this as { statusCode: number }).statusCode = code;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          captured.headers[k.toLowerCase()] = v;
        }
      }
      (this as { headersSent: boolean }).headersSent = true;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        captured.body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      (this as { writableEnded: boolean }).writableEnded = true;
      (this as { headersSent: boolean }).headersSent = true;
      return this;
    },
  };
  return { res: res as unknown as ServerResponse, captured };
}

function buildCtx(options: {
  method: string;
  path: string;
  rawKey?: string;
  body?: unknown;
  extraHeaders?: Record<string, string>;
}): { ctx: RouteContext; captured: CapturedResponse } {
  const { res, captured } = makeMockRes();
  const headers: Record<string, string> = {
    ...(options.rawKey ? { authorization: `Bearer ${options.rawKey}` } : {}),
    ...(options.extraHeaders ? options.extraHeaders : {}),
  };
  const req = {
    method: options.method,
    url: options.path,
    headers,
    socket: { remoteAddress: "10.0.0.1" },
  } as unknown as IncomingMessage;
  const url = new URL(options.path, "http://localhost");
  const rawBody = options.body === undefined ? "" : JSON.stringify(options.body);

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: options.method,
    auth: {
      authenticated: false,
      owner: false,
      role: "guest",
    } as unknown as RouteContext["auth"],
    json(targetRes, status, payload) {
      (targetRes as { statusCode: number }).statusCode = status;
      targetRes.setHeader("content-type", "application/json");
      targetRes.end(JSON.stringify(payload));
    },
    async readBody() {
      return rawBody;
    },
  };
  return { ctx, captured };
}

function generateSpeechWave(length: number, amplitude = 0.25): number[] {
  const samples: number[] = [];
  for (let i = 0; i < length; i++) {
    samples.push(Number((Math.sin((2 * Math.PI * 1000 * i) / 16000) * amplitude).toFixed(5)));
  }
  return samples;
}

describe("R15-F29 R02 Multilingual TTS & R10 Voice Command Mode", () => {
  let db: DatabaseSync;
  let tenantAKey: string;
  let tenantBKey: string;
  let route: ReturnType<typeof createVoiceMultimodalRoute>;

  beforeEach(() => {
    db = openBatch6Db(":memory:");
    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant_a",
      actorId: "actor_a",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant_b",
      actorId: "actor_b",
      roles: ["admin"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;
    route = createVoiceMultimodalRoute({ db, rateLimitCapacity: 5 });
  });

  it("returns health metadata and feature flags on /health and /healthz", async () => {
    const h1 = buildCtx({ method: "GET", path: `${F29_API_BASE}/health`, rawKey: tenantAKey });
    await route(h1.ctx);
    expect(h1.captured.statusCode).toBe(200);
    const body1 = JSON.parse(h1.captured.body) as { ok: boolean; featureId: string; flags: { sileroVadEndpointing: boolean } };
    expect(body1.ok).toBe(true);
    expect(body1.featureId).toBe(F29_FEATURE_ID);
    expect(body1.flags.sileroVadEndpointing).toBe(true);

    const h2 = buildCtx({ method: "GET", path: `${F29_ALIAS_BASE}/healthz`, rawKey: tenantAKey });
    await route(h2.ctx);
    expect(h2.captured.statusCode).toBe(200);
  });

  it("synthesizes multilingual TTS sessions for en-US, hi-IN, and ja-JP under 220ms TTFA SLA", async () => {
    const cases = [
      { key: "k-en-1", locale: "en-US", codec: "opus_24khz", text: "Hello Kestrel multimodal voice engine ready for streaming." },
      { key: "k-hi-1", locale: "hi-IN", codec: "pcm_16khz", text: "नमस्ते यह बहुभाषी आवाज परीक्षण है।" },
      { key: "k-ja-1", locale: "ja-JP", codec: "opus_24khz", text: "こんにちは、音声コマンドテストを開始します。" },
    ];
    for (const c of cases) {
      const { ctx, captured } = buildCtx({
        method: "POST",
        path: F29_API_BASE,
        rawKey: tenantAKey,
        body: {
          idempotencyKey: c.key,
          locale: c.locale,
          codec: c.codec,
          text: c.text,
        },
      });
      await route(ctx);
      expect(captured.statusCode).toBe(201);
      const parsed = JSON.parse(captured.body) as {
        replayed: boolean;
        session: {
          locale: string;
          codec: string;
          ttfaMs: number;
          chunkCount: number;
          result: { ttfaSlaMet: boolean; chunks: Array<{ payloadBase64: string; sha256: string }> };
        };
      };
      expect(parsed.replayed).toBe(false);
      expect(parsed.session.locale).toBe(c.locale);
      expect(parsed.session.codec).toBe(c.codec);
      expect(parsed.session.ttfaMs).toBeLessThan(220);
      expect(parsed.session.result.ttfaSlaMet).toBe(true);
      expect(parsed.session.chunkCount).toBeGreaterThanOrEqual(1);
      expect(parsed.session.result.chunks[0]?.payloadBase64.length).toBeGreaterThan(0);
      expect(parsed.session.result.chunks[0]?.sha256.length).toBe(64);
    }
  });

  it("persists sessions in SQLite and supports GET, list, PATCH, and DELETE", async () => {
    const createCall = buildCtx({
      method: "POST",
      path: F29_API_BASE,
      rawKey: tenantAKey,
      body: { idempotencyKey: "crud-1", locale: "en-US", codec: "opus_24khz", text: "Persist me in SQLite." },
    });
    await route(createCall.ctx);
    expect(createCall.captured.statusCode).toBe(201);
    const created = JSON.parse(createCall.captured.body) as { session: { id: string; version: number; status: string } };

    const getCall = buildCtx({ method: "GET", path: `${F29_API_BASE}/${created.session.id}`, rawKey: tenantAKey });
    await route(getCall.ctx);
    expect(getCall.captured.statusCode).toBe(200);

    const listCall = buildCtx({ method: "GET", path: `${F29_API_BASE}?limit=10`, rawKey: tenantAKey });
    await route(listCall.ctx);
    expect(listCall.captured.statusCode).toBe(200);
    const listed = JSON.parse(listCall.captured.body) as { items: Array<{ id: string }> };
    expect(listed.items.some((item) => item.id === created.session.id)).toBe(true);

    const patchCall = buildCtx({
      method: "PATCH",
      path: `${F29_API_BASE}/${created.session.id}`,
      rawKey: tenantAKey,
      body: { expectedVersion: 1, status: "archived" },
    });
    await route(patchCall.ctx);
    expect(patchCall.captured.statusCode).toBe(200);
    const patched = JSON.parse(patchCall.captured.body) as { session: { version: number; status: string } };
    expect(patched.session.version).toBe(2);
    expect(patched.session.status).toBe("archived");

    const usageBeforeDelete = getTenantUsageTotal(db, "tenant_a", F29_FEATURE_ID);
    expect(usageBeforeDelete).toBeGreaterThan(0);

    const delCall = buildCtx({ method: "DELETE", path: `${F29_API_BASE}/${created.session.id}`, rawKey: tenantAKey });
    await route(delCall.ctx);
    expect(delCall.captured.statusCode).toBe(200);

    // Usage ledger stays immutable after deletion
    const usageAfterDelete = getTenantUsageTotal(db, "tenant_a", F29_FEATURE_ID);
    expect(usageAfterDelete).toBe(usageBeforeDelete);
  });

  it("distinguishes speech from silence via Silero-style VAD endpointing", async () => {
    const silenceSamples = Array.from({ length: 512 }, () => 0.001);
    const silenceCall = buildCtx({
      method: "POST",
      path: `${F29_API_BASE}/vad`,
      rawKey: tenantAKey,
      body: { samples: silenceSamples, sampleRateHz: 16000, energyThreshold: 0.02 },
    });
    await route(silenceCall.ctx);
    expect(silenceCall.captured.statusCode).toBe(200);
    const silenceBody = JSON.parse(silenceCall.captured.body) as { vad: { speechDetected: boolean; segments: unknown[] } };
    expect(silenceBody.vad.speechDetected).toBe(false);
    expect(silenceBody.vad.segments.length).toBe(0);

    const speechSamples = [...Array.from({ length: 320 }, () => 0.0005), ...generateSpeechWave(640, 0.35), ...Array.from({ length: 320 }, () => 0.0005)];
    const speechCall = buildCtx({
      method: "POST",
      path: `${F29_API_BASE}/vad`,
      rawKey: tenantAKey,
      body: { samples: speechSamples, sampleRateHz: 16000, energyThreshold: 0.02 },
    });
    await route(speechCall.ctx);
    expect(speechCall.captured.statusCode).toBe(200);
    const speechBody = JSON.parse(speechCall.captured.body) as {
      vad: { speechDetected: boolean; startFrame: number | null; endFrame: number | null };
    };
    expect(speechBody.vad.speechDetected).toBe(true);
    expect(speechBody.vad.startFrame).not.toBeNull();
    expect(speechBody.vad.endFrame).toBeGreaterThan(speechBody.vad.startFrame ?? 0);
  });

  it("parses R10 multilingual voice commands into structured intents", async () => {
    const cmdSearch = buildCtx({
      method: "POST",
      path: `${F29_API_BASE}/command`,
      rawKey: tenantAKey,
      body: { transcript: "search quarterly invoices", locale: "en-US" },
    });
    await route(cmdSearch.ctx);
    expect(cmdSearch.captured.statusCode).toBe(200);
    const s = JSON.parse(cmdSearch.captured.body) as { command: { intent: string; arguments: { query?: string } } };
    expect(s.command.intent).toBe("search");
    expect(s.command.arguments.query).toBe("quarterly invoices");

    const cmdPause = buildCtx({
      method: "POST",
      path: `${F29_API_BASE}/command`,
      rawKey: tenantAKey,
      body: { transcript: "一時停止", locale: "ja-JP" },
    });
    await route(cmdPause.ctx);
    expect(cmdPause.captured.statusCode).toBe(200);
    const p = JSON.parse(cmdPause.captured.body) as { command: { intent: string } };
    expect(p.command.intent).toBe("pause");

    const cmdStop = buildCtx({
      method: "POST",
      path: `${F29_API_BASE}/command`,
      rawKey: tenantAKey,
      body: { transcript: "stop", locale: "en-US" },
    });
    await route(cmdStop.ctx);
    expect(cmdStop.captured.statusCode).toBe(200);
    const st = JSON.parse(cmdStop.captured.body) as { command: { intent: string } };
    expect(st.command.intent).toBe("stop");
  });

  it("returns 409 on stale optimistic locking PATCH version", async () => {
    const c = buildCtx({
      method: "POST",
      path: F29_API_BASE,
      rawKey: tenantAKey,
      body: { idempotencyKey: "lock-1", text: "Optimistic lock test." },
    });
    await route(c.ctx);
    const created = JSON.parse(c.captured.body) as { session: { id: string } };

    const p1 = buildCtx({
      method: "PATCH",
      path: `${F29_API_BASE}/${created.session.id}`,
      rawKey: tenantAKey,
      body: { expectedVersion: 1, status: "interrupted" },
    });
    await route(p1.ctx);
    expect(p1.captured.statusCode).toBe(200);

    const p2 = buildCtx({
      method: "PATCH",
      path: `${F29_API_BASE}/${created.session.id}`,
      rawKey: tenantAKey,
      body: { expectedVersion: 1, status: "archived" },
    });
    await route(p2.ctx);
    expect(p2.captured.statusCode).toBe(409);
  });

  it("replays identical idempotency keys with 200 and returns 409 on conflicting payload", async () => {
    const payload = { idempotencyKey: "idem-1", locale: "en-US", text: "Idempotent speech output." };
    const r1 = buildCtx({ method: "POST", path: F29_API_BASE, rawKey: tenantAKey, body: payload });
    await route(r1.ctx);
    expect(r1.captured.statusCode).toBe(201);
    const id1 = (JSON.parse(r1.captured.body) as { session: { id: string } }).session.id;

    const r2 = buildCtx({ method: "POST", path: F29_API_BASE, rawKey: tenantAKey, body: payload });
    await route(r2.ctx);
    expect(r2.captured.statusCode).toBe(200);
    const parsed2 = JSON.parse(r2.captured.body) as { replayed: boolean; session: { id: string } };
    expect(parsed2.replayed).toBe(true);
    expect(parsed2.session.id).toBe(id1);

    const r3 = buildCtx({
      method: "POST",
      path: F29_API_BASE,
      rawKey: tenantAKey,
      body: { idempotencyKey: "idem-1", locale: "en-US", text: "DIFFERENT payload." },
    });
    await route(r3.ctx);
    expect(r3.captured.statusCode).toBe(409);
  });

  it("prevents cross-tenant IDOR reads/updates/deletes with 404", async () => {
    const c = buildCtx({
      method: "POST",
      path: F29_API_BASE,
      rawKey: tenantAKey,
      body: { idempotencyKey: "idor-1", text: "Private tenant A audio." },
    });
    await route(c.ctx);
    const id = (JSON.parse(c.captured.body) as { session: { id: string } }).session.id;

    const getB = buildCtx({ method: "GET", path: `${F29_API_BASE}/${id}`, rawKey: tenantBKey });
    await route(getB.ctx);
    expect(getB.captured.statusCode).toBe(404);

    const patchB = buildCtx({
      method: "PATCH",
      path: `${F29_API_BASE}/${id}`,
      rawKey: tenantBKey,
      body: { expectedVersion: 1, status: "archived" },
    });
    await route(patchB.ctx);
    expect(patchB.captured.statusCode).toBe(404);

    const delB = buildCtx({ method: "DELETE", path: `${F29_API_BASE}/${id}`, rawKey: tenantBKey });
    await route(delB.ctx);
    expect(delB.captured.statusCode).toBe(404);
  });

  it("rejects spoofed x-tenant-id headers with 403", async () => {
    const spoofed = buildCtx({
      method: "GET",
      path: `${F29_API_BASE}/health`,
      rawKey: tenantAKey,
      extraHeaders: { "x-tenant-id": "tenant_b" },
    });
    await route(spoofed.ctx);
    expect(spoofed.captured.statusCode).toBe(403);
  });

  it("enforces tenant token-bucket rate limit with 429", async () => {
    let saw429 = false;
    for (let i = 0; i < 8; i++) {
      const r = buildCtx({
        method: "POST",
        path: F29_API_BASE,
        rawKey: tenantAKey,
        body: { idempotencyKey: `rl-${i}`, text: `Rate limit test ${i}.` },
      });
      await route(r.ctx);
      if (r.captured.statusCode === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);
  });

  it("emits SES-2 OWN09_PROVIDER_UNAVAILABLE degraded fallback envelope when TTS is degraded", async () => {
    const r = buildCtx({
      method: "POST",
      path: F29_API_BASE,
      rawKey: tenantAKey,
      body: {
        idempotencyKey: "deg-1",
        locale: "en-US",
        text: "Fallback test when primary TTS is unavailable.",
        simulateTtsDegraded: true,
      },
    });
    await route(r.ctx);
    expect(r.captured.statusCode).toBe(201);
    const body = JSON.parse(r.captured.body) as {
      session: { degradedFallbackUsed: boolean };
      degradedError?: { code: string; degraded_fallback_used: boolean };
    };
    expect(body.session.degradedFallbackUsed).toBe(true);
    expect(body.degradedError?.code).toBe("OWN09_PROVIDER_UNAVAILABLE");
    expect(body.degradedError?.degraded_fallback_used).toBe(true);
  });

  it("verifies intact audit chain and detects SQLite row tampering", async () => {
    const c = buildCtx({
      method: "POST",
      path: F29_API_BASE,
      rawKey: tenantAKey,
      body: { idempotencyKey: "aud-1", text: "Audit chain verification record." },
    });
    await route(c.ctx);
    const id = (JSON.parse(c.captured.body) as { session: { id: string } }).session.id;

    const okVerify = buildCtx({ method: "GET", path: `${F29_API_BASE}/audit/verify`, rawKey: tenantAKey });
    await route(okVerify.ctx);
    expect(okVerify.captured.statusCode).toBe(200);
    expect((JSON.parse(okVerify.captured.body) as { audit: { valid: boolean } }).audit.valid).toBe(true);

    // Tamper directly with audit_checksum
    db.prepare(`UPDATE advance_grok_audio_media_sessions_f29 SET audit_checksum = ? WHERE id = ?`).run(
      "f".repeat(64),
      id,
    );

    const badVerify = buildCtx({ method: "GET", path: `${F29_API_BASE}/audit/verify`, rawKey: tenantAKey });
    await route(badVerify.ctx);
    expect(badVerify.captured.statusCode).toBe(200);
    const badAudit = (JSON.parse(badVerify.captured.body) as { audit: { valid: boolean; brokenAtId: string | null } }).audit;
    expect(badAudit.valid).toBe(false);
    expect(badAudit.brokenAtId).toBe(id);
  });

  it("streams SSE audio chunk metadata frames via GET /:id/stream", async () => {
    const c = buildCtx({
      method: "POST",
      path: F29_API_BASE,
      rawKey: tenantAKey,
      body: {
        idempotencyKey: "sse-1",
        text: "First streaming sentence for SSE frame emission and verification across chunk boundaries.",
      },
    });
    await route(c.ctx);
    const id = (JSON.parse(c.captured.body) as { session: { id: string } }).session.id;

    const streamCall = buildCtx({ method: "GET", path: `${F29_API_BASE}/${id}/stream`, rawKey: tenantAKey });
    await route(streamCall.ctx);
    expect(streamCall.captured.statusCode).toBe(200);
    expect(streamCall.captured.headers["content-type"]).toContain("text/event-stream");
    expect(streamCall.captured.body).toContain("event: audio.chunk");
    expect(streamCall.captured.body).toContain("event: audio.done");
  });

  it("supports /api/v2/r15-f29 alias base and returns PASS on unmatched routes", async () => {
    const aliasCreate = buildCtx({
      method: "POST",
      path: F29_ALIAS_BASE,
      rawKey: tenantAKey,
      body: { idempotencyKey: "alias-1", locale: "fr-FR", text: "Bonjour Kestrel." },
    });
    await route(aliasCreate.ctx);
    expect(aliasCreate.captured.statusCode).toBe(201);

    const unmatched = buildCtx({ method: "GET", path: "/api/v2/unrelated/path", rawKey: tenantAKey });
    const out = await route(unmatched.ctx);
    expect(out).toBe(PASS);
  });
});
