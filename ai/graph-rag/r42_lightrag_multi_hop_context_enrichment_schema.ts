import { z } from "zod";

export const F28_FEATURE_ID = "R15-F28" as const;
export const F28_CONTRACT = "contracts.rag.graph.http.v1" as const;
export const F28_EVENT_TYPE = "com.kestrel.r15.r42_lightrag_multi_hop_context_enrichment.v1" as const;
export const F28_API_BASE = "/api/v2/advance_grok/r42-lightrag-multi-hop-context-enrichment" as const;
export const F28_ALIAS_BASE = "/api/v2/r15-f28" as const;
export const F28_FLAG_TWO_HOP = "r15.f28.lightrag_two_hop_retrieval" as const;

export const GraphEntityTypeSchema = z.enum(["person", "org", "service", "document", "concept"]);
export type GraphEntityType = z.infer<typeof GraphEntityTypeSchema>;

export const GraphEntityStatusSchema = z.enum(["indexed", "stale", "archived"]);
export type GraphEntityStatus = z.infer<typeof GraphEntityStatusSchema>;

export const GraphEdgeInputSchema = z.object({
  targetEntityName: z.string().min(1).max(128),
  relationType: z.string().min(1).max(64),
  weight: z.number().min(0.1).max(10).default(1.0),
});
export type GraphEdgeInput = z.infer<typeof GraphEdgeInputSchema>;

export const CreateGraphEntitySchema = z.object({
  schemaVersion: z.enum(["internal.core.v1", "contracts.rag.graph.http.v1"]).default("contracts.rag.graph.http.v1"),
  idempotencyKey: z.string().min(4).max(128),
  namespace: z.string().min(1).max(64).default("default"),
  entityName: z.string().min(1).max(128),
  entityType: GraphEntityTypeSchema.default("concept"),
  summary: z.string().min(4).max(2000),
  edges: z.array(GraphEdgeInputSchema).max(50).default([]),
  simulateGraphDegraded: z.boolean().optional(),
});
export type CreateGraphEntityInput = z.infer<typeof CreateGraphEntitySchema>;

export const GraphQuerySchema = z.object({
  namespace: z.string().min(1).max(64).default("default"),
  query: z.string().min(2).max(500),
  maxHops: z.number().int().min(1).max(3).default(2),
  topK: z.number().int().min(1).max(25).default(5),
});
export type GraphQueryInput = z.infer<typeof GraphQuerySchema>;

export const UpdateGraphEntitySchema = z.object({
  expectedVersion: z.number().int().positive(),
  summary: z.string().min(4).max(2000).optional(),
  status: GraphEntityStatusSchema.optional(),
});
export type UpdateGraphEntityInput = z.infer<typeof UpdateGraphEntitySchema>;

export interface GraphEdgeRecord {
  id: string;
  tenantId: string;
  sourceEntityId: string;
  targetEntityName: string;
  relationType: string;
  weight: number;
  createdAt: string;
}

export interface GraphEntityRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  namespace: string;
  entityName: string;
  entityType: GraphEntityType;
  summary: string;
  status: GraphEntityStatus;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
  edges: GraphEdgeRecord[];
}

export interface EnrichedHopStep {
  fromEntityName: string;
  toEntityName: string;
  relationType: string;
  direction: "outbound" | "inbound";
  weight: number;
  hop: number;
}

export interface EnrichedContextMatch {
  entityId: string;
  entityName: string;
  entityType: GraphEntityType;
  namespace: string;
  summary: string;
  score: number;
  minHop: number;
  viaPath: string[];
  hops: EnrichedHopStep[];
}

export interface MultiHopQueryResult {
  namespace: string;
  query: string;
  maxHops: number;
  topK: number;
  seedEntityNames: string[];
  matches: EnrichedContextMatch[];
  traversedEdgeCount: number;
  latencyMs: number;
  twoHopEnabled: boolean;
  degradedFallbackUsed: boolean;
}
