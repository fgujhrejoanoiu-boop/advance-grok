import { z } from "zod";

export const F29_FEATURE_ID = "R15-F29";
export const F29_CONTRACT = "contracts.audio.tts.http.v1";
export const F29_EVENT_TYPE = "com.kestrel.r15.r02_multilingual_tts_r10_voice_command_mode.v1";
export const F29_API_BASE = "/api/v2/advance_grok/r02-multilingual-tts-r10-voice-command-mode";
export const F29_ALIAS_BASE = "/api/v2/r15-f29";

export const F29_LOCALES = ["en-US", "hi-IN", "es-ES", "fr-FR", "de-DE", "ja-JP", "ar-SA"] as const;
export const F29_CODECS = ["pcm_16khz", "opus_24khz"] as const;
export const F29_STATUSES = ["streaming", "completed", "interrupted", "archived"] as const;
export const F29_TTFA_SLA_MS = 220;

export const CreateAudioSessionSchema = z.object({
  schemaVersion: z
    .enum(["internal.core.v1", "contracts.audio.tts.http.v1"])
    .default("contracts.audio.tts.http.v1"),
  idempotencyKey: z.string().min(4).max(128),
  locale: z.enum(F29_LOCALES).default("en-US"),
  codec: z.enum(F29_CODECS).default("opus_24khz"),
  voiceProfile: z.string().min(2).max(64).default("kestrel-neural-v2"),
  text: z.string().min(1).max(4000),
  pcmSamples: z.array(z.number().min(-1).max(1)).max(4096).optional(),
  simulateTtsDegraded: z.boolean().optional(),
});

export const VadEndpointSchema = z.object({
  samples: z.array(z.number().min(-1).max(1)).min(8).max(4096),
  sampleRateHz: z.number().int().min(8000).max(48000).default(16000),
  energyThreshold: z.number().min(0.001).max(0.5).default(0.02),
});

export const VoiceCommandSchema = z.object({
  transcript: z.string().min(1).max(500),
  locale: z.enum(F29_LOCALES).default("en-US"),
});

export const UpdateAudioSessionSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(F29_STATUSES),
});

export type F29Locale = (typeof F29_LOCALES)[number];
export type F29Codec = (typeof F29_CODECS)[number];
export type F29Status = (typeof F29_STATUSES)[number];

export type CreateAudioSessionInput = z.infer<typeof CreateAudioSessionSchema>;
export type VadEndpointInput = z.infer<typeof VadEndpointSchema>;
export type VoiceCommandInput = z.infer<typeof VoiceCommandSchema>;
export type UpdateAudioSessionInput = z.infer<typeof UpdateAudioSessionSchema>;

export interface AudioFrameChunk {
  sequence: number;
  codec: F29Codec;
  locale: F29Locale;
  byteLength: number;
  durationMs: number;
  textSegment: string;
  payloadBase64: string;
  sha256: string;
}

export interface VadSegment {
  startFrame: number;
  endFrame: number;
  startMs: number;
  endMs: number;
  rmsEnergy: number;
  zeroCrossingRate: number;
}

export interface VadEndpointResult {
  speechDetected: boolean;
  sampleRateHz: number;
  frameSize: number;
  energyThreshold: number;
  totalSamples: number;
  overallRms: number;
  overallZcr: number;
  startFrame: number | null;
  endFrame: number | null;
  segments: VadSegment[];
  engine: "silero-style-rms-zcr-v1";
}

export type VoiceCommandIntent = "pause" | "resume" | "search" | "create" | "stop" | "unknown";

export interface VoiceCommandResult {
  intent: VoiceCommandIntent;
  confidence: number;
  locale: F29Locale;
  transcript: string;
  normalizedTranscript: string;
  arguments: {
    query?: string;
    target?: string;
  };
  matchedToken: string | null;
}

export interface AudioSynthesisResult {
  chunks: AudioFrameChunk[];
  chunkCount: number;
  totalBytes: number;
  digestSha256: string;
  ttfaMs: number;
  ttfaSlaMet: boolean;
  degradedFallbackUsed: boolean;
  vad: VadEndpointResult | null;
}

export interface AudioSessionRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  locale: string;
  codec: string;
  voice_profile: string;
  ttfa_ms: number;
  chunk_count: number;
  vad_speech_detected: number;
  status: string;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface AudioSessionRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  locale: F29Locale;
  codec: F29Codec;
  voiceProfile: string;
  ttfaMs: number;
  chunkCount: number;
  vadSpeechDetected: boolean;
  status: F29Status;
  version: number;
  payload: CreateAudioSessionInput;
  result: AudioSynthesisResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuditVerifyResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  expectedChecksum: string | null;
  actualChecksum: string | null;
}
