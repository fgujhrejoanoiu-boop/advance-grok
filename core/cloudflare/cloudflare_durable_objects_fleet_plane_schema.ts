import { z } from "zod";
import { SCHEMA_VERSION } from "../../server/prod/batch2-runtime.ts";

export const F06_FEATURE_ID = "R15-F06";
export const F06_EVENT_TYPE = "com.kestrel.r15.cloudflare_durable_objects_fleet_plane.v1";
export const F06_API_BASE = "/api/v2/advance_grok/cloudflare-durable-objects-fleet-plane";
export const F06_ALIAS_BASE = "/api/v2/r15-f06";
export const F06_HARD_MEMORY_CEILING_MB = 512;

export const QueryFilterSchema = z.object({
  field: z.string().min(1).max(64),
  op: z.enum(["eq", "in", "gte", "lte", "contains"]),
  value: z.string().min(1).max(256),
});

export const CreateFleetQuerySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  idempotencyKey: z.string().min(4).max(128),
  shardKey: z.string().min(1).max(128),
  queryText: z.string().min(1).max(500),
  filters: z.array(QueryFilterSchema).max(20).default([]),
  lexicalRanking: z.array(z.string().min(1)).max(50).default([]),
  vectorRanking: z.array(z.string().min(1)).max(50).default([]),
  authorizedDocIds: z.array(z.string().min(1)).max(500).optional(),
  estimatedCorpusSize: z.number().int().min(1).max(50_000_000).default(100_000),
  memoryBudgetMb: z.number().int().min(32).max(F06_HARD_MEMORY_CEILING_MB).default(256),
  simulatePoolDegraded: z.boolean().optional(),
});

export const UpdateFleetQuerySchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["planned", "executing", "completed", "cancelled", "degraded_fallback"]),
  notes: z.string().max(500).optional(),
});

export type QueryFilterInput = z.infer<typeof QueryFilterSchema>;
export type CreateFleetQueryInput = z.infer<typeof CreateFleetQuerySchema>;
export type UpdateFleetQueryInput = z.infer<typeof UpdateFleetQuerySchema>;
