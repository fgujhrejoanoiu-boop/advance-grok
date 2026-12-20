import { z } from "zod";

export const F71_FEATURE_ID = "R15-F71";
export const F71_API_BASE = "/api/v2/desktop-local-headed-browser-companion";
export const F71_ALIAS_BASE = "/api/v2/r15-f71";

export const CreateDesktopCompanionSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  deviceId: z.string().min(3).max(128),
  intranetTargetUrl: z.string().url(),
  localCdpPort: z.number().int().min(1024).max(65535).default(9222),
  plannerMode: z.enum(["local", "r38_cloud"]).default("local"),
  vpnSsoTokenPayload: z.string().min(4).max(4096),
  focusLockEnabled: z.boolean().default(true),
  simulateUserMouseInput: z.boolean().default(false),
});

export const UpdateDesktopCompanionSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["connected", "focus_locked", "paused_user_takeover", "disconnected"]),
  operatorNotes: z.string().max(1000).optional(),
});

export const VerifyCompanionReceiptSchema = z.object({
  deviceId: z.string().min(3).max(128),
  intranetTargetUrl: z.string().url(),
  companionReceiptHmac: z.string().min(32).max(128),
});

export type CreateDesktopCompanionInput = z.infer<typeof CreateDesktopCompanionSchema>;
export type UpdateDesktopCompanionInput = z.infer<typeof UpdateDesktopCompanionSchema>;
export type VerifyCompanionReceiptInput = z.infer<typeof VerifyCompanionReceiptSchema>;

export interface DesktopCompanionRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  deviceId: string;
  intranetTargetUrl: string;
  relayCiphertextB64: string;
  focusLockEnabled: boolean;
  companionReceiptHmac: string;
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
