import { z } from "zod";

export const F54_FEATURE_ID = "R15-F54";
export const F54_API_BASE = "/api/v2/advance_grok/shadow-dom-iframe-canvas-pdf-bridge";
export const F54_ALIAS_BASE = "/api/v2/r15-f54";
export const F54_EVENT_TYPE = "com.advancegrok.r15.f54.shadow_dom_bridge";

export const F54_CONTRACT = {
  targetResolveSuccessRate: 0.95,
  maxPierceDepth: 16,
  maxCanvasCropsPerPass: 64,
  cdpGetDocumentMethod: "DOM.getDocument",
  cdpAttachTargetMethod: "Target.attachToTarget",
} as const;

export const FrameTargetSchema = z.object({
  frameId: z.string().trim().min(1).max(128),
  origin: z.string().trim().url(),
  depth: z.number().int().min(0).max(F54_CONTRACT.maxPierceDepth),
  crossOrigin: z.boolean().default(false),
  sandboxed: z.boolean().default(false),
  trustedOrigin: z.boolean().default(true),
  shadowRootCount: z.number().int().min(0).max(100).default(0),
  shadowModes: z.array(z.enum(["open", "closed"])).default([]),
  requestedMode: z.enum(["read", "write"]).default("read"),
});

export type FrameTargetInput = z.infer<typeof FrameTargetSchema>;

export const CanvasPdfRegionSchema = z.object({
  regionId: z.string().trim().min(1).max(128),
  kind: z.enum(["canvas", "pdf"]),
  frameId: z.string().trim().min(1).max(128),
  x: z.number().finite().min(0),
  y: z.number().finite().min(0),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
  vlmPrompt: z.string().trim().min(1).max(500).optional(),
  resolved: z.boolean().default(true),
});

export type CanvasPdfRegionInput = z.infer<typeof CanvasPdfRegionSchema>;

export const CreateShadowDomBridgeSchema = z.object({
  idempotencyKey: z.string().trim().min(4).max(128),
  erpOrigin: z.string().trim().url(),
  pierceDepth: z.number().int().min(1).max(F54_CONTRACT.maxPierceDepth).default(6),
  operationMode: z.enum(["read", "write"]).default("read"),
  frames: z.array(FrameTargetSchema).min(1).max(64),
  canvasPdfRegions: z.array(CanvasPdfRegionSchema).max(F54_CONTRACT.maxCanvasCropsPerPass).default([]),
  resolvedElements: z.number().int().min(0).optional(),
  totalElements: z.number().int().min(1).optional(),
  trustedOrigins: z.array(z.string().trim().url()).default([]),
  simulateFailure: z.boolean().default(false),
});

export type CreateShadowDomBridgeInput = z.infer<typeof CreateShadowDomBridgeSchema>;

export const UpdateShadowDomBridgeSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["resolved", "degraded", "quarantined", "archived"]),
  bridgeNotes: z.string().trim().max(1000).optional(),
});

export type UpdateShadowDomBridgeInput = z.infer<typeof UpdateShadowDomBridgeSchema>;

export const VerifyShadowDomBridgeReceiptSchema = z.object({
  erpOrigin: z.string().trim().url(),
  framesPierced: z.number().int().min(0),
  canvasCropsCount: z.number().int().min(0),
  resolveSuccessRate: z.number().finite().min(0).max(1),
  bridgeReceiptHmac: z.string().trim().regex(/^[0-9a-f]{64}$/i),
});

export type VerifyShadowDomBridgeReceiptInput = z.infer<typeof VerifyShadowDomBridgeReceiptSchema>;

export interface CdpTraversalStep {
  order: number;
  method: "DOM.getDocument" | "Target.attachToTarget" | "Page.captureScreenshot";
  frameId: string;
  origin: string;
  depth: number;
  pierce: boolean;
  shadowRootsTraversed: number;
  flattenTarget: boolean;
  readOnlyEnforced: boolean;
}

export interface ShadowDomBridgeRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  erpOrigin: string;
  framesPierced: number;
  canvasCropsCount: number;
  resolveSuccessRate: number;
  bridgeReceiptHmac: string;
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
