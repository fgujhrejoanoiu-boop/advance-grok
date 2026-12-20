import { z } from "zod";

export const F26_FEATURE_ID = "R15-F26";
export const F26_CONTRACT = "contracts.download.rpc.v1";
export const F26_EVENT_TYPE = "com.kestrel.r15.r25_branded_email_edge_inbound_reply_pipe.v1";
export const F26_API_BASE = "/api/v2/advance_grok/r25-branded-email-edge-inbound-reply-pipe";
export const F26_ALIAS_BASE = "/api/v2/r15-f26";

export const SendBrandedEmailSchema = z.object({
  schemaVersion: z.enum(["internal.core.v1", "contracts.download.rpc.v1"]).default("contracts.download.rpc.v1"),
  idempotencyKey: z.string().min(4).max(128),
  fromAddress: z.string().email(),
  toAddress: z.string().email(),
  subject: z.string().min(1).max(200),
  bodyText: z.string().min(1).max(20000),
  threadId: z.string().min(1).max(128).default("thread-default"),
  dkimSelector: z.string().regex(/^[a-z0-9._-]{2,48}$/).default("kestrel2026"),
  mtaStsMode: z.enum(["enforce", "testing", "none"]).default("enforce"),
  simulateRelayDegraded: z.boolean().optional(),
});

export type SendBrandedEmailInput = z.infer<typeof SendBrandedEmailSchema>;

export const InboundReplySchema = z.object({
  fromAddress: z.string().email(),
  toReplyToken: z.string().min(16).max(256),
  subject: z.string().min(1).max(200),
  bodyText: z.string().min(1).max(20000),
  dkimSignatureHeader: z.string().min(20).optional(),
});

export type InboundReplyInput = z.infer<typeof InboundReplySchema>;

export const UpdateEmailDeliverySchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["queued", "delivered", "bounced", "archived"]),
});

export type UpdateEmailDeliveryInput = z.infer<typeof UpdateEmailDeliverySchema>;

export interface BrandedEmailDeliveryRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  direction: "outbound" | "inbound";
  fromAddress: string;
  toAddress: string;
  subject: string;
  dkimSelector: string;
  dkimSignature: string;
  mtaStsMode: string;
  replyTokenHash: string;
  enqueueMs: number;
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
