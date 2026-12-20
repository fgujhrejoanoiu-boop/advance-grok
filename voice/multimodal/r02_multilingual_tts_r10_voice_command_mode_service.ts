import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch6FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch6-runtime.ts";
import { VoiceMultimodalRepository } from "./r02_multilingual_tts_r10_voice_command_mode_adapter.ts";
import {
  F29_API_BASE,
  F29_EVENT_TYPE,
  F29_FEATURE_ID,
  F29_TTFA_SLA_MS,
  type AudioFrameChunk,
  type AudioSessionRecord,
  type AudioSynthesisResult,
  type AuditVerifyResult,
  type CreateAudioSessionInput,
  type F29Codec,
  type F29Locale,
  type F29Status,
  type VadEndpointInput,
  type VadEndpointResult,
  type VadSegment,
  type VoiceCommandInput,
  type VoiceCommandIntent,
  type VoiceCommandResult,
} from "./r02_multilingual_tts_r10_voice_command_mode_schema.ts";

/** Silero-style RMS energy + zero-crossing-rate VAD endpoint detector. */
export function detectVadEndpoint(input: VadEndpointInput): VadEndpointResult {
  const samples = input.samples;
  const sampleRateHz = input.sampleRateHz;
  const energyThreshold = input.energyThreshold;
  const frameSize = Math.max(8, Math.min(256, Math.floor(sampleRateHz * 0.02)));

  let totalSq = 0;
  let totalZeroCrossings = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i] ?? 0;
    totalSq += sample * sample;
    if (i > 0) {
      const prev = samples[i - 1] ?? 0;
      if ((sample >= 0 && prev < 0) || (sample < 0 && prev >= 0)) {
        totalZeroCrossings += 1;
      }
    }
  }
  const overallRms = samples.length > 0 ? Math.sqrt(totalSq / samples.length) : 0;
  const overallZcr = samples.length > 1 ? totalZeroCrossings / (samples.length - 1) : 0;

  const segments: VadSegment[] = [];
  let inSpeech = false;
  let segStart = 0;
  let segEnergyAcc = 0;
  let segZcrAcc = 0;
  let segFrameCount = 0;

  for (let start = 0; start < samples.length; start += frameSize) {
    const end = Math.min(samples.length, start + frameSize);
    const len = end - start;
    if (len <= 0) continue;

    let sq = 0;
    let zc = 0;
    for (let i = start; i < end; i++) {
      const sample = samples[i] ?? 0;
      sq += sample * sample;
      if (i > start) {
        const prev = samples[i - 1] ?? 0;
        if ((sample >= 0 && prev < 0) || (sample < 0 && prev >= 0)) {
          zc += 1;
        }
      }
    }
    const frameRms = Math.sqrt(sq / len);
    const frameZcr = len > 1 ? zc / (len - 1) : 0;
    // Silero-style voicing heuristic: energy above threshold and ZCR in human speech band
    const isSpeechFrame = frameRms >= energyThreshold && frameZcr >= 0.005 && frameZcr <= 0.65;

    if (isSpeechFrame) {
      if (!inSpeech) {
        inSpeech = true;
        segStart = start;
        segEnergyAcc = 0;
        segZcrAcc = 0;
        segFrameCount = 0;
      }
      segEnergyAcc += frameRms;
      segZcrAcc += frameZcr;
      segFrameCount += 1;
    } else if (inSpeech) {
      segments.push({
        startFrame: segStart,
        endFrame: start,
        startMs: Number(((segStart / sampleRateHz) * 1000).toFixed(2)),
        endMs: Number(((start / sampleRateHz) * 1000).toFixed(2)),
        rmsEnergy: Number((segEnergyAcc / Math.max(1, segFrameCount)).toFixed(6)),
        zeroCrossingRate: Number((segZcrAcc / Math.max(1, segFrameCount)).toFixed(6)),
      });
      inSpeech = false;
    }
  }

  if (inSpeech) {
    segments.push({
      startFrame: segStart,
      endFrame: samples.length,
      startMs: Number(((segStart / sampleRateHz) * 1000).toFixed(2)),
      endMs: Number(((samples.length / sampleRateHz) * 1000).toFixed(2)),
      rmsEnergy: Number((segEnergyAcc / Math.max(1, segFrameCount)).toFixed(6)),
      zeroCrossingRate: Number((segZcrAcc / Math.max(1, segFrameCount)).toFixed(6)),
    });
  }

  const firstSeg = segments[0];
  const lastSeg = segments[segments.length - 1];

  return {
    speechDetected: segments.length > 0,
    sampleRateHz,
    frameSize,
    energyThreshold,
    totalSamples: samples.length,
    overallRms: Number(overallRms.toFixed(6)),
    overallZcr: Number(overallZcr.toFixed(6)),
    startFrame: firstSeg ? firstSeg.startFrame : null,
    endFrame: lastSeg ? lastSeg.endFrame : null,
    segments,
    engine: "silero-style-rms-zcr-v1",
  };
}

function splitTextIntoSegments(text: string, maxChars = 48): string[] {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (cleaned.length <= maxChars) {
    return [cleaned];
  }
  const words = cleaned.split(" ");
  const segments: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length === 0) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      segments.push(current);
      current = word;
    }
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

/** Deterministic streaming PCM/Opus frame chunker with SHA-256 digests and TTFA SLA tracking. */
export function synthesizeAudioChunks(options: {
  text: string;
  locale: F29Locale;
  codec: F29Codec;
  voiceProfile: string;
  degradedFallbackUsed?: boolean;
}): {
  chunks: AudioFrameChunk[];
  chunkCount: number;
  totalBytes: number;
  digestSha256: string;
  ttfaMs: number;
  ttfaSlaMet: boolean;
} {
  const startMs = performance.now();
  const segments = splitTextIntoSegments(options.text, 48);
  const frameBytes = options.codec === "pcm_16khz" ? 640 : 160;
  const frameDurationMs = options.codec === "pcm_16khz" ? 20 : 20;

  let firstChunkAtMs = startMs;
  let totalBytes = 0;
  const chunks: AudioFrameChunk[] = [];

  for (let i = 0; i < segments.length; i++) {
    const textSegment = segments[i] ?? "";
    const seed = sha256Hex(
      `${options.locale}|${options.codec}|${options.voiceProfile}|${i}|${textSegment}|${options.degradedFallbackUsed ? "degraded" : "primary"}`,
    );
    const raw = Buffer.alloc(frameBytes);
    const seedBuf = Buffer.from(seed, "hex");
    for (let b = 0; b < frameBytes; b++) {
      raw[b] = seedBuf[b % seedBuf.length] ?? 0;
    }
    const payloadBase64 = raw.toString("base64");
    const chunkDigest = sha256Hex(raw);
    if (i === 0) {
      firstChunkAtMs = performance.now();
    }
    totalBytes += raw.length;
    chunks.push({
      sequence: i,
      codec: options.codec,
      locale: options.locale,
      byteLength: raw.length,
      durationMs: frameDurationMs,
      textSegment,
      payloadBase64,
      sha256: chunkDigest,
    });
  }

  const ttfaMs = Number(Math.max(0.1, firstChunkAtMs - startMs).toFixed(3));
  const digestSha256 = sha256Hex(chunks.map((c) => c.sha256).join("|"));

  return {
    chunks,
    chunkCount: chunks.length,
    totalBytes,
    digestSha256,
    ttfaMs,
    ttfaSlaMet: ttfaMs < F29_TTFA_SLA_MS,
  };
}

interface IntentRule {
  intent: Exclude<VoiceCommandIntent, "unknown">;
  patterns: readonly string[];
}

const VOICE_COMMAND_RULES: readonly IntentRule[] = [
  {
    intent: "pause",
    patterns: ["pause", "hold", "wait", "ठहरो", "विराम", "pausar", "pausez", "pausieren", "一時停止", "إيقاف مؤقت"],
  },
  {
    intent: "stop",
    patterns: ["stop", "cancel", "abort", "halt", "रोको", "बंद", "detener", "arrêter", "stopp", "停止", "توقف"],
  },
  {
    intent: "resume",
    patterns: ["resume", "continue", "play", "unpause", "जारी", "फिर से", "reanudar", "reprendre", "fortsetzen", "再開", "استئناف"],
  },
  {
    intent: "search",
    patterns: ["search", "find", "lookup", "query", "खोजो", "ढूंढो", "buscar", "rechercher", "suchen", "検索", "بحث"],
  },
  {
    intent: "create",
    patterns: ["create", "new", "add", "make", "बनाओ", "नया", "crear", "créer", "erstellen", "作成", "إنشاء"],
  },
];

/** R10 multilingual voice command intent parser. */
export function parseVoiceCommand(input: VoiceCommandInput): VoiceCommandResult {
  const normalized = input.transcript.trim().replace(/\s+/g, " ").toLowerCase();
  for (const rule of VOICE_COMMAND_RULES) {
    for (const token of rule.patterns) {
      const lowerToken = token.toLowerCase();
      if (normalized === lowerToken || normalized.startsWith(`${lowerToken} `) || normalized.includes(lowerToken)) {
        const idx = normalized.indexOf(lowerToken);
        const remainder = normalized.slice(idx + lowerToken.length).trim();
        return {
          intent: rule.intent,
          confidence: normalized.startsWith(lowerToken) ? 0.96 : 0.84,
          locale: input.locale,
          transcript: input.transcript,
          normalizedTranscript: normalized,
          arguments:
            rule.intent === "search" && remainder.length > 0
              ? { query: remainder }
              : rule.intent === "create" && remainder.length > 0
                ? { target: remainder }
                : {},
          matchedToken: token,
        };
      }
    }
  }

  return {
    intent: "unknown",
    confidence: 0.25,
    locale: input.locale,
    transcript: input.transcript,
    normalizedTranscript: normalized,
    arguments: {},
    matchedToken: null,
  };
}

export type CreateSessionServiceResult =
  | {
      ok: true;
      replayed: boolean;
      status: 200 | 201;
      record: AudioSessionRecord;
      event: CloudEventEnvelope<Record<string, unknown>>;
      degradedError?: Ses2ErrorEnvelope;
    }
  | {
      ok: false;
      status: 409 | 429;
      code: string;
      error: string;
      retryAfterSec?: number;
    };

export class VoiceMultimodalService {
  private readonly db: DatabaseSync;
  public readonly repo: VoiceMultimodalRepository;
  public readonly breaker: SlidingWindowCircuitBreaker;
  public readonly otelBuffer: OtelSpanRingBuffer;
  public readonly rateLimiter: TenantTokenBucketLimiter;

  constructor(db: DatabaseSync, options?: { rateLimitCapacity?: number }) {
    this.db = db;
    this.repo = new VoiceMultimodalRepository(db);
    this.breaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.otelBuffer = new OtelSpanRingBuffer(1_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 30, 10);
  }

  public createSession(tenantId: string, input: CreateAudioSessionInput): CreateSessionServiceResult {
    const t0 = performance.now();
    const limitCheck = this.rateLimiter.consume(tenantId, 1);
    if (!limitCheck.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Tenant rate limit exceeded for F29 voice multimodal synthesis.",
        retryAfterSec: limitCheck.retryAfterSec,
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency key already used with a different request payload.",
        };
      }
      const event = buildCloudEvent(F29_EVENT_TYPE, F29_API_BASE, tenantId, {
        id: existing.id,
        status: existing.status,
        replayed: true,
        locale: existing.locale,
        codec: existing.codec,
      });
      return { ok: true, replayed: true, status: 200, record: existing, event };
    }

    const sileroEnabled = evaluateBatch6FeatureFlag("r15.f29.silero_vad_endpointing");
    const streamingEnabled = evaluateBatch6FeatureFlag("r15.f29.streaming_opus_pcm");
    const vad: VadEndpointResult | null =
      sileroEnabled && input.pcmSamples && input.pcmSamples.length >= 8
        ? detectVadEndpoint({
            samples: input.pcmSamples,
            sampleRateHz: 16000,
            energyThreshold: 0.02,
          })
        : null;

    let degradedFallbackUsed = false;
    let degradedError: Ses2ErrorEnvelope | undefined;

    if (input.simulateTtsDegraded === true || !this.breaker.allowRequest()) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
      degradedError = buildSes2ErrorEnvelope(
        "OWN09",
        "Primary neural TTS provider unavailable; serving deterministic local fallback audio frames.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.breaker.recordSuccess();
    }

    const effectiveCodec: F29Codec = streamingEnabled ? input.codec : "pcm_16khz";
    const synth = synthesizeAudioChunks({
      text: input.text,
      locale: input.locale,
      codec: effectiveCodec,
      voiceProfile: input.voiceProfile,
      degradedFallbackUsed,
    });

    const result: AudioSynthesisResult = {
      chunks: synth.chunks,
      chunkCount: synth.chunkCount,
      totalBytes: synth.totalBytes,
      digestSha256: synth.digestSha256,
      ttfaMs: synth.ttfaMs,
      ttfaSlaMet: synth.ttfaSlaMet,
      degradedFallbackUsed,
      vad,
    };

    const status: F29Status = "completed";
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );
    const id = `aud_${randomUUID()}`;
    const nowIso = new Date().toISOString();

    const record = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      locale: input.locale,
      codec: effectiveCodec,
      voiceProfile: input.voiceProfile,
      ttfaMs: synth.ttfaMs,
      chunkCount: synth.chunkCount,
      vadSpeechDetected: vad?.speechDetected ?? false,
      status,
      payload: input,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      nowIso,
    });

    const durationMs = Number((performance.now() - t0).toFixed(3));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F29_FEATURE_ID,
      operation: degradedFallbackUsed ? "tts_synthesize_degraded" : "tts_synthesize",
      units: synth.chunkCount,
      latencyMs: durationMs,
    });

    this.otelBuffer.record({
      featureId: F29_FEATURE_ID,
      tenantId,
      operation: "create_audio_session",
      durationMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        locale: record.locale,
        codec: record.codec,
        chunkCount: record.chunkCount,
        ttfaMs: record.ttfaMs,
        ttfaSlaMet: synth.ttfaSlaMet,
      },
    });

    const event = buildCloudEvent(F29_EVENT_TYPE, F29_API_BASE, tenantId, {
      id: record.id,
      status: record.status,
      locale: record.locale,
      codec: record.codec,
      chunkCount: record.chunkCount,
      ttfaMs: record.ttfaMs,
      degradedFallbackUsed,
    });

    return {
      ok: true,
      replayed: false,
      status: 201,
      record,
      event,
      ...(degradedError ? { degradedError } : {}),
    };
  }

  public verifyAuditChain(tenantId: string): AuditVerifyResult {
    const records = this.repo.listAllForAudit(tenantId);
    let prev = GENESIS_CHECKSUM;
    for (const rec of records) {
      const expected = computeAuditChecksum(
        prev,
        rec.tenantId,
        rec.idempotencyKey,
        rec.payloadHash,
        rec.status,
      );
      if (rec.prevChecksum !== prev || rec.auditChecksum !== expected) {
        return {
          valid: false,
          checkedCount: records.length,
          brokenAtId: rec.id,
          expectedChecksum: expected,
          actualChecksum: rec.auditChecksum,
        };
      }
      prev = rec.auditChecksum;
    }
    return {
      valid: true,
      checkedCount: records.length,
      brokenAtId: null,
      expectedChecksum: null,
      actualChecksum: null,
    };
  }
}
