import { z } from "zod";

export const F14_FEATURE_ID = "R15-F14";
export const F14_EVENT_TYPE = "com.kestrel.r15.r24_hybrid_lexical_vector_search_adapter.v1";
export const F14_API_BASE = "/api/v2/advance_grok/r24-hybrid-lexical-vector-search-adapter";
export const F14_ALIAS_BASE = "/api/v2/r15-f14";

export const SearchDocSchema = z.object({
  docId: z.string().min(1).max(128),
  text: z.string().min(1).max(2000),
  embedding: z.array(z.number()).min(2).max(64).optional(),
});

export const CreateHybridSearchSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  indexName: z.string().min(2).max(128),
  queryText: z.string().min(1).max(500),
  queryEmbedding: z.array(z.number()).min(2).max(64).optional(),
  documents: z.array(SearchDocSchema).min(1).max(50),
  topK: z.number().int().min(1).max(50).default(10),
  lexicalWeight: z.number().min(0).max(1).default(0.5),
  simulatePoolDegraded: z.boolean().optional(),
});

export const UpdateHybridSearchSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["completed", "archived", "flagged", "degraded_fallback"]),
  notes: z.string().max(500).optional(),
});

export type SearchDocInput = z.infer<typeof SearchDocSchema>;
export type CreateHybridSearchInput = z.infer<typeof CreateHybridSearchSchema>;
export type UpdateHybridSearchInput = z.infer<typeof UpdateHybridSearchSchema>;
export type HybridSearchStatus = UpdateHybridSearchInput["status"];

export interface HybridSearchHit {
  docId: string;
  rank: number;
  fusedScore: number;
  lexicalScore: number;
  vectorScore: number | null;
  lexicalRank: number;
  vectorRank: number | null;
  matchedTerms: string[];
}

export interface HybridSearchResult {
  indexName: string;
  mode: "hybrid_rrf" | "lexical_only_fallback";
  degradedFallbackUsed: boolean;
  fallbackReason: string | null;
  lexicalWeight: number;
  vectorWeight: number;
  totalCandidates: number;
  returnedCount: number;
  hits: HybridSearchHit[];
  notes?: string;
}

export interface HybridSearchRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  indexName: string;
  queryHash: string;
  topK: number;
  status: HybridSearchStatus;
  version: number;
  payload: CreateHybridSearchInput;
  result: HybridSearchResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
