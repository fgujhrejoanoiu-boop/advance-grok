import { z } from "zod";

export const F75_FEATURE_ID = "R15-F75";
export const F75_API_BASE = "/api/v2/adaptive-viewport-tiling-token-compressor";
export const F75_ALIAS_BASE = "/api/v2/r15-f75";

export const RoiBoxSchema = z.object({
  label: z.string().min(1).max(128),
  x: z.number().int().min(0),
  y: z.number().int().min(0),
  width: z.number().int().min(1),
  height: z.number().int().min(1),
  containsPii: z.boolean().optional(),
  isSmallIcon: z.boolean().optional(),
});

export const CreateViewportTileSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  viewportLabel: z.string().min(1).max(255),
  widthPx: z.number().int().min(1).max(16384).default(3840),
  heightPx: z.number().int().min(1).max(16384).default(2160),
  originalTokens: z.number().int().min(1).max(1_000_000).default(2400),
  webpDiffEnabled: z.boolean().default(true),
  axTreeOverlayEnabled: z.boolean().default(true),
  roiBoxes: z.array(RoiBoxSchema).min(1),
});

export const UpdateViewportTileSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["compressed", "cached", "archived", "invalidated"]),
  notes: z.string().max(1000).optional(),
});

export const VerifyViewportTileReceiptSchema = z.object({
  viewportLabel: z.string().min(1).max(255),
  compressedTokens: z.number().int().min(0),
  tilerReceiptHmac: z.string().min(32).max(128),
});

export type RoiBox = z.infer<typeof RoiBoxSchema>;
export type CreateViewportTileInput = z.infer<typeof CreateViewportTileSchema>;
export type UpdateViewportTileInput = z.infer<typeof UpdateViewportTileSchema>;
export type VerifyViewportTileReceiptInput = z.infer<typeof VerifyViewportTileReceiptSchema>;

export interface ViewportTilerRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  viewportLabel: string;
  originalTokens: number;
  compressedTokens: number;
  tokenSavingsPct: number;
  piiMaskedCount: number;
  zoomPassTriggered: boolean;
  tilerReceiptHmac: string;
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
