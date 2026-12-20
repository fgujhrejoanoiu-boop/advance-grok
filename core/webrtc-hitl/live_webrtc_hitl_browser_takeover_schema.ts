import { z } from "zod";

export const F46_FEATURE_ID = "R15-F46";
export const F46_EVENT_TYPE = "com.advancegrok.r15.f46.webrtc_hitl_takeover";
export const F46_API_BASE = "/api/v2/advance_grok/live-webrtc-hitl-browser-takeover";
export const F46_ALIAS_BASE = "/api/v2/r15-f46";

export const F46_CONTRACT = {
  maxAttachLatencyMs: 200,
  defaultIdleSlaSeconds: 120,
  allowedOperatorRoles: ["operator", "admin", "security_lead"] as const,
};

export const CreateHitlTakeoverSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  sessionId: z.string().min(2).max(128),
  operatorId: z.string().min(2).max(128),
  operatorRole: z.enum(["operator", "admin", "security_lead", "viewer", "guest"]),
  pauseReason: z.enum(["payment_step", "captcha_challenge", "sms_mfa", "ambiguous_submit", "edge_case"]),
  webrtcIceServersCount: z.number().int().min(1).max(16).default(2),
  cdpInputMuxEnabled: z.boolean().default(true),
  idleSecondsElapsed: z.number().int().min(0).max(3600).default(0),
  slaTimeoutSeconds: z.number().int().min(10).max(900).default(120),
  simulateAttachLatencyMs: z.number().min(0).max(5000).optional(),
  simulateFailure: z.boolean().optional(),
});

export const UpdateHitlTakeoverSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["attached", "handback_ready", "resumed_agent", "sla_timeout", "aborted"]),
  resumeNotes: z.string().max(500).optional(),
});

export const VerifyHandbackTokenSchema = z.object({
  sessionId: z.string().min(2).max(128),
  operatorId: z.string().min(2).max(128),
  handbackTokenHmac: z.string().min(16).max(256),
});

export type CreateHitlTakeoverInput = z.infer<typeof CreateHitlTakeoverSchema>;

export interface HitlTakeoverRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  sessionId: string;
  operatorId: string;
  operatorRole: string;
  attachLatencyMs: number;
  slaTimeoutAlert: boolean;
  handbackTokenHmac: string;
  status: string;
  version: number;
  payload: Record<string, unknown>;
  result: Record<string, unknown>;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
