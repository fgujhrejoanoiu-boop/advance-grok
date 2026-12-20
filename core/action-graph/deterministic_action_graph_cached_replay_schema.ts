import { z } from "zod";

export const F42_FEATURE_ID = "R15-F42";
export const F42_CONTRACT = "internal.core.v1";
export const F42_EVENT_TYPE = "com.kestrel.r15.deterministic_action_graph_cached_replay.v1";
export const F42_API_BASE = "/api/v2/advance_grok/deterministic-action-graph-cached-replay";
export const F42_ALIAS_BASE = "/api/v2/r15-f42";

export const DagNodeActionSchema = z.enum(["navigate", "click", "fill", "assert", "extract"]);

export const DagNodeSchema = z.object({
  id: z.string().min(1).max(128),
  action: DagNodeActionSchema,
  selector: z.string().min(1).max(512),
  value: z.string().max(4096).optional(),
  dependsOn: z.array(z.string().min(1).max(128)).default([]),
});

export const ActionGraphReplayStatusSchema = z.enum([
  "replayed",
  "cache_miss_escalated",
  "invalidated",
  "archived",
]);

export const CreateActionGraphReplaySchema = z.object({
  schemaVersion: z.literal(F42_CONTRACT).default(F42_CONTRACT),
  idempotencyKey: z.string().min(1).max(128),
  portalKey: z.string().min(1).max(200),
  nodes: z.array(DagNodeSchema).min(1).max(100),
  cacheHit: z.boolean().default(true),
  simulateReplayDegraded: z.boolean().optional(),
});

export const UpdateActionGraphReplaySchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: ActionGraphReplayStatusSchema,
});

export const VerifyReplayReceiptSchema = z.object({
  portalKey: z.string().min(1).max(200),
  dagSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  replayReceiptHmac: z.string().regex(/^[a-f0-9]{64}$/i),
});

export type DagNode = z.infer<typeof DagNodeSchema>;
export type ActionGraphReplayStatus = z.infer<typeof ActionGraphReplayStatusSchema>;
export type CreateActionGraphReplayInput = z.infer<typeof CreateActionGraphReplaySchema>;
export type UpdateActionGraphReplayInput = z.infer<typeof UpdateActionGraphReplaySchema>;
export type VerifyReplayReceiptInput = z.infer<typeof VerifyReplayReceiptSchema>;

export interface ActionGraphReplayRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  portalKey: string;
  dagSha256: string;
  cacheHit: boolean;
  zeroLlmReplayRatio: number;
  replayReceiptHmac: string;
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
