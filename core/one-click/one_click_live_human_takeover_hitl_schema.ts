import { z } from "zod";
import type { CloudEventEnvelope } from "../../server/prod/batch1-runtime.ts";

export const F04_FEATURE_ID = "R15-F04";
export const F04_EVENT_TYPE = "com.kestrel.r15.one_click_live_human_takeover_hitl.v1";
export const F04_API_BASE = "/api/v2/advance_grok/one-click-live-human-takeover-hitl";
export const F04_ALIAS_BASE = "/api/v2/r15-f04";

export const HitlReasonSchema = z.enum([
  "captcha",
  "payment_approval",
  "destructive_action",
  "low_confidence",
  "manual_override",
]);

export const HitlHandoffStatusSchema = z.enum([
  "awaiting_human",
  "human_active",
  "resumed_bot",
  "aborted",
]);

export const SourceSpanSchema = z.object({
  selector: z.string().min(1),
  text: z.string().min(1),
  startOffset: z.number().int().min(0),
  endOffset: z.number().int().min(0),
});

export const CreateHitlSessionSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  runId: z.string().min(1).max(128),
  reason: HitlReasonSchema,
  rawConfidence: z.number().min(0).max(1),
  sourceSpans: z.array(SourceSpanSchema).min(1).max(50),
  webhookUrl: z.string().url().optional(),
  simulatePoolDegraded: z.boolean().optional(),
});

export const UpdateHitlHandoffSchema = z.object({
  expectedVersion: z.number().int().positive(),
  handoffStatus: HitlHandoffStatusSchema,
  operatorNote: z.string().max(500).optional(),
});

export type HitlReason = z.infer<typeof HitlReasonSchema>;
export type HitlHandoffStatus = z.infer<typeof HitlHandoffStatusSchema>;
export type SourceSpan = z.infer<typeof SourceSpanSchema>;
export type CreateHitlSessionInput = z.infer<typeof CreateHitlSessionSchema>;
export type UpdateHitlHandoffInput = z.infer<typeof UpdateHitlHandoffSchema>;

export type ConfidenceBand = "high" | "medium" | "low" | "critical";

export interface GroundedSpanVerification {
  selector: string;
  startOffset: number;
  endOffset: number;
  textLength: number;
  grounded: boolean;
  reason?: string;
  spanHash: string;
}

export interface GroundingSummary {
  verifiedSpanCount: number;
  totalSpanCount: number;
  groundingScore: number;
  spans: GroundedSpanVerification[];
}

export interface ConfidenceCalibration {
  rawConfidence: number;
  calibratedConfidence: number;
  confidenceBand: ConfidenceBand;
  requiresImmediateEscalation: boolean;
  reasonPenalty: number;
}

export interface WebhookDispatchArtifact {
  targetUrl: string;
  deliveryMode: "signed_webhook" | "degraded_local_queue";
  signatureAlgorithm: "HMAC-SHA256";
  signatureHeader: "X-Kestrel-Signature-256";
  timestamp: string;
  canonicalPayload: string;
  signatureHex: string;
}

export interface HandoffTransitionEntry {
  from: HitlHandoffStatus | null;
  to: HitlHandoffStatus;
  actorId: string;
  operatorNote?: string;
  at: string;
}

export interface HitlSessionResult {
  calibration: ConfidenceCalibration;
  grounding: GroundingSummary;
  webhookDispatch: WebhookDispatchArtifact;
  transitions: HandoffTransitionEntry[];
  cloudEventId: string;
  fallbackReason?: string;
}

export interface HitlSessionRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  handoffStatus: HitlHandoffStatus;
  confidenceScore: number;
  status: string;
  version: number;
  payload: CreateHitlSessionInput;
  result: HitlSessionResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HitlEventPayload {
  sessionId: string;
  runId: string;
  reason: HitlReason;
  handoffStatus: HitlHandoffStatus;
  confidenceScore: number;
  version: number;
  degradedFallbackUsed: boolean;
  auditChecksum: string;
}

export type HitlCloudEvent = CloudEventEnvelope<HitlEventPayload>;
