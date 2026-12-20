import { z } from "zod";

export const F50_FEATURE_ID = "R15-F50";
export const F50_EVENT_TYPE = "com.advancegrok.r15.f50.har_api_promotion";
export const F50_API_BASE = "/api/v2/advance_grok/ui-to-api-promotion-har-auto-discovery";
export const F50_ALIAS_BASE = "/api/v2/r15-f50";
export const F50_SECRET_PLACEHOLDER = "<SECRET_REF:F52_AUTH_TOKEN>";

export const F50_SENSITIVE_HEADER_NAMES = [
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
] as const;

export const F50_CONTRACT = {
  targetPromotedReadRatio: 0.6,
  secretPlaceholder: F50_SECRET_PLACEHOLDER,
  openApiVersion: "3.1.0",
  workflowNodeType: "r03.har_api_invocation",
} as const;

export const HarHeaderSchema = z.object({
  name: z.string().min(1).max(256),
  value: z.string().max(8192),
});

export const HarCookieSchema = z.object({
  name: z.string().min(1).max(256),
  value: z.string().max(8192),
});

export const HarEntrySchema = z.object({
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
  url: z.string().url().max(2048),
  status: z.number().int().min(100).max(599).default(200),
  mimeType: z.string().max(256).optional(),
  headers: z.array(HarHeaderSchema).max(100).default([]),
  cookies: z.array(HarCookieSchema).max(100).default([]),
});

export const CreateHarApiPromotionSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  appOrigin: z.string().url().max(512),
  entries: z.array(HarEntrySchema).min(1).max(500),
  workflowId: z.string().min(2).max(128).optional(),
  targetReadRatio: z.number().min(0).max(1).default(F50_CONTRACT.targetPromotedReadRatio),
  simulateFailure: z.boolean().optional(),
});

export const UpdateHarApiPromotionSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["discovered", "promoted", "verified", "deprecated", "aborted"]),
  notes: z.string().max(500).optional(),
});

export const VerifyPromotionReceiptSchema = z.object({
  promotionId: z.string().min(2).max(128),
  appOrigin: z.string().url().max(512),
  discoveredEndpoints: z.number().int().min(0),
  secretsStrippedCount: z.number().int().min(0),
  promotionReceiptHmac: z.string().min(16).max(256),
});

export type HarEntryInput = z.infer<typeof HarEntrySchema>;
export type CreateHarApiPromotionInput = z.infer<typeof CreateHarApiPromotionSchema>;

export interface DiscoveredEndpointSummary {
  method: string;
  template: string;
  isRead: boolean;
  hitCount: number;
  statuses: number[];
  sanitizedHeaders: Record<string, string>;
}

export interface HarApiPromotionRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  appOrigin: string;
  discoveredEndpoints: number;
  promotedReadRatio: number;
  secretsStrippedCount: number;
  promotionReceiptHmac: string;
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
