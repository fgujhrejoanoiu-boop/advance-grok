import { z } from "zod";

export const F74_FEATURE_ID = "R15-F74";
export const F74_API_BASE = "/api/v2/compliant-challenge-captcha-human-queue";
export const F74_ALIAS_BASE = "/api/v2/r15-f74";

export const ChallengeTypeSchema = z.enum([
  "turnstile",
  "recaptcha_enterprise",
  "hcaptcha",
  "bank_3ds",
  "identity_stepup",
]);

export const CaptchaQueueStatusSchema = z.enum([
  "queued",
  "operator_assigned",
  "handback_completed",
  "sla_breached",
  "cancelled",
]);

export const CreateCaptchaQueueSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  sessionId: z.string().min(3).max(128),
  challengeType: ChallengeTypeSchema,
  queueDepth: z.number().int().min(0).default(0),
  targetHandbackSeconds: z.number().min(1).default(18),
  rejectIllegalBypass: z.literal(true).default(true),
  webhookAlertUrl: z.string().url().max(512).optional(),
});

export const UpdateCaptchaQueueSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: CaptchaQueueStatusSchema,
  operatorNotes: z.string().max(1000).optional(),
});

export const VerifyCaptchaQueueReceiptSchema = z.object({
  sessionId: z.string().min(3).max(128),
  webrtcRoomId: z.string().min(4).max(128),
  queueReceiptHmac: z.string().min(32).max(128),
});

export type ChallengeType = z.infer<typeof ChallengeTypeSchema>;
export type CaptchaQueueStatus = z.infer<typeof CaptchaQueueStatusSchema>;
export type CreateCaptchaQueueInput = z.infer<typeof CreateCaptchaQueueSchema>;
export type UpdateCaptchaQueueInput = z.infer<typeof UpdateCaptchaQueueSchema>;
export type VerifyCaptchaQueueReceiptInput = z.infer<typeof VerifyCaptchaQueueReceiptSchema>;

export interface CaptchaHumanQueueRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  sessionId: string;
  challengeType: string;
  webrtcRoomId: string;
  handbackSeconds: number;
  slaAlertTriggered: boolean;
  queueReceiptHmac: string;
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
