import { z } from "zod";

export const F21_FEATURE_ID = "R15-F21" as const;
export const F21_EVENT_TYPE = "com.kestrel.r15.edge_caching_streaming_latency_optimization.v1" as const;
export const F21_API_BASE = "/api/v2/advance_grok/edge-caching-streaming-latency-optimization" as const;
export const F21_ALIAS_BASE = "/api/v2/r15-f21" as const;

export const CreatePerfBenchmarkSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  cacheNamespace: z.string().regex(/^[a-z][a-z0-9._-]{1,63}$/),
  maxEntries: z.number().int().min(16).max(10_000).default(256),
  ttlMs: z.number().int().min(100).max(3_600_000).default(60_000),
  sampleRequests: z.number().int().min(5).max(500).default(40),
  baselineLatencyMs: z.number().min(5).max(5_000).default(120),
  simulateEdgeDegraded: z.boolean().optional(),
});

export type CreatePerfBenchmarkInput = z.infer<typeof CreatePerfBenchmarkSchema>;

export const CoalesceFetchSchema = z.object({
  cacheNamespace: z.string().regex(/^[a-z][a-z0-9._-]{1,63}$/),
  cacheKey: z.string().min(1).max(256),
  concurrentCallers: z.number().int().min(1).max(100).default(10),
  ttlMs: z.number().int().min(100).max(3_600_000).default(30_000),
});

export type CoalesceFetchInput = z.infer<typeof CoalesceFetchSchema>;

export const UpdatePerfBenchmarkSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["active", "tuned", "archived"]),
});

export type UpdatePerfBenchmarkInput = z.infer<typeof UpdatePerfBenchmarkSchema>;
