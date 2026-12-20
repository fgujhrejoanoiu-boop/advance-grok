import { z } from "zod";
import { SCHEMA_VERSION } from "../../server/prod/batch9-runtime.ts";

export const F43_FEATURE_ID = "R15-F43";
export const F43_CONTRACT = "internal.core.v1";
export const F43_EVENT_TYPE = "com.kestrel.r15.self_healing_semantic_selector_auto_repair.v1";
export const F43_API_BASE = "/api/v2/advance_grok/self-healing-semantic-selector-auto-repair";
export const F43_ALIAS_BASE = "/api/v2/r15-f43";

export const SelectorRepairStatusSchema = z.enum([
  "repaired",
  "manual_review",
  "rolled_back",
  "archived",
]);

export type SelectorRepairStatus = z.infer<typeof SelectorRepairStatusSchema>;

export const BoundingBoxSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().positive(),
  h: z.number().finite().positive(),
});

export type BoundingBox = z.infer<typeof BoundingBoxSchema>;

export const AnchorCandidateSchema = z.object({
  selector: z.string().trim().min(1).max(512),
  axRole: z.string().trim().min(1).max(64),
  accessibleName: z.string().trim().min(1).max(256),
  bbox: BoundingBoxSchema,
  tagMatches: z.boolean().default(true),
});

export type AnchorCandidate = z.infer<typeof AnchorCandidateSchema>;

export const CreateSelectorRepairSchema = z.object({
  schemaVersion: z.string().trim().min(1).default(SCHEMA_VERSION),
  idempotencyKey: z.string().trim().min(1).max(128),
  brokenSelector: z.string().trim().min(1).max(512),
  expectedAxRole: z.string().trim().min(1).max(64),
  expectedAccessibleName: z.string().trim().min(1).max(256),
  previousBbox: BoundingBoxSchema,
  candidates: z.array(AnchorCandidateSchema).min(1).max(50),
  minConfidence: z.number().finite().min(0.5).max(1).default(0.94),
  simulateRelocatorDegraded: z.boolean().optional(),
});

export type CreateSelectorRepairInput = z.infer<typeof CreateSelectorRepairSchema>;

export const UpdateSelectorRepairSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: SelectorRepairStatusSchema,
});

export type UpdateSelectorRepairInput = z.infer<typeof UpdateSelectorRepairSchema>;

export const VerifyRepairReceiptSchema = z.object({
  brokenSelector: z.string().trim().min(1).max(512),
  repairedSelector: z.string().trim().min(1).max(512),
  repairReceiptHmac: z.string().trim().min(16).max(256),
});

export type VerifyRepairReceiptInput = z.infer<typeof VerifyRepairReceiptSchema>;

export interface CandidateScoreBreakdown {
  selector: string;
  axRole: string;
  accessibleName: string;
  roleMatched: boolean;
  nameSimilarity: number;
  bboxIou: number;
  tagBonus: number;
  confidenceScore: number;
}

export interface SelectorRepairResult {
  selectedCandidate: AnchorCandidate;
  scoreBreakdown: CandidateScoreBreakdown;
  evaluatedCount: number;
  preClickAssertion: {
    passed: boolean;
    roleMatched: boolean;
    confidenceScore: number;
    minConfidence: number;
  };
  contractVersion: string;
  featureId: string;
}

export interface SelectorRepairRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  brokenSelector: string;
  repairedSelector: string;
  confidenceScore: number;
  preClickAssertPassed: boolean;
  repairReceiptHmac: string;
  status: SelectorRepairStatus;
  version: number;
  payload: CreateSelectorRepairInput;
  result: SelectorRepairResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
