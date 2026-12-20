import { z } from "zod";

export const F02_FEATURE_ID = "R15-F02";
export const F02_EVENT_TYPE = "com.kestrel.r15.dom_vision_hybrid_grounding.v1";
export const F02_API_BASE = "/api/v2/advance_grok/dom-vision-hybrid-grounding";
export const F02_ALIAS_BASE = "/api/v2/r15-f02";

export const BoundingBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number().positive(),
  h: z.number().positive(),
});

export const DomNodeSchema = z.object({
  nodeId: z.string().min(1),
  role: z.string().min(1),
  label: z.string().default(""),
  bbox: BoundingBoxSchema,
});

export const VisionBoxSchema = z.object({
  boxId: z.string().min(1),
  confidence: z.number().min(0).max(1),
  bbox: BoundingBoxSchema,
});

export const CreateGroundingRequestSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  pageUrl: z.string().url(),
  domNodes: z.array(DomNodeSchema).min(1).max(200),
  visionBoxes: z.array(VisionBoxSchema).max(200).default([]),
  query: z.string().min(1).max(500),
  simulatePoolDegraded: z.boolean().optional(),
});

export const GroundingStatusSchema = z.enum(["grounded", "verified", "archived"]);

export const UpdateGroundingRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: GroundingStatusSchema,
  notes: z.string().max(500).optional(),
});

export type BoundingBox = z.infer<typeof BoundingBoxSchema>;
export type DomNodeInput = z.infer<typeof DomNodeSchema>;
export type VisionBoxInput = z.infer<typeof VisionBoxSchema>;
export type CreateGroundingRequest = z.infer<typeof CreateGroundingRequestSchema>;
export type GroundingStatus = z.infer<typeof GroundingStatusSchema>;
export type UpdateGroundingRequest = z.infer<typeof UpdateGroundingRequestSchema>;

export type GroundingMode = "hybrid" | "dom-only-fallback";

export interface GroundedCandidate {
  nodeId: string;
  role: string;
  label: string;
  bbox: BoundingBox;
  matchedVisionBoxId: string | null;
  iou: number;
  visionConfidence: number;
  lexicalScore: number;
  fusionScore: number;
  mode: GroundingMode;
}

export interface GroundingResult {
  pageUrl: string;
  query: string;
  mode: GroundingMode;
  cacheHit: boolean;
  cachedFromId: string | null;
  topMatch: GroundedCandidate | null;
  candidates: GroundedCandidate[];
  latencyMs: number;
  notes?: string;
}

export interface GroundingRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  inputHash: string;
  status: GroundingStatus;
  version: number;
  payload: CreateGroundingRequest;
  result: GroundingResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
