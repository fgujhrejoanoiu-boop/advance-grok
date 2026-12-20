import { z } from "zod";

export const F48_FEATURE_ID = "R15-F48";
export const F48_EVENT_TYPE = "com.advancegrok.r15.f48.parallel_tab_swarm";
export const F48_API_BASE = "/api/v2/advance_grok/parallel-multi-tab-extraction-swarm";
export const F48_ALIAS_BASE = "/api/v2/r15-f48";

export const F48_CONTRACT = {
  maxTabsPerSwarm: 10,
  maxConcurrencyCap: 10,
  maxMemoryMbPerVm: 4096,
  minSpeedupTargetForFullSwarm: 8,
  defaultMemoryPerTabMb: 256,
} as const;

export const TabPayloadItemSchema = z.object({
  tabId: z.string().min(1).max(64),
  url: z.string().url().max(2048),
  partitionId: z.string().min(2).max(128),
  memoryBudgetMb: z.number().int().min(64).max(1024).default(F48_CONTRACT.defaultMemoryPerTabMb),
  cdpTargetId: z.string().min(1).max(128).optional(),
  durationMs: z.number().min(1).max(60_000).default(120),
  extractedRows: z.array(z.record(z.string(), z.unknown())).max(500).default([]),
});

export const CreateTabExtractionSwarmSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  swarmKey: z.string().min(2).max(128),
  concurrencyCap: z.number().int().min(1).max(F48_CONTRACT.maxConcurrencyCap).default(F48_CONTRACT.maxConcurrencyCap),
  vmMemoryLimitMb: z.number().int().min(256).max(F48_CONTRACT.maxMemoryMbPerVm).default(F48_CONTRACT.maxMemoryMbPerVm),
  cdpMultiplexEnabled: z.boolean().default(true),
  isolateCookieJails: z.boolean().default(true),
  tabs: z.array(TabPayloadItemSchema).min(1).max(F48_CONTRACT.maxTabsPerSwarm),
  simulateFailure: z.boolean().optional(),
});

export const UpdateTabExtractionSwarmSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["completed", "degraded", "archived", "aborted"]),
  notes: z.string().max(500).optional(),
});

export const VerifySwarmReceiptSchema = z.object({
  swarmKey: z.string().min(2).max(128),
  cookieJailHash: z.string().min(32).max(128),
  tabCount: z.number().int().min(1).max(F48_CONTRACT.maxTabsPerSwarm),
  swarmReceiptHmac: z.string().min(16).max(256),
});

export type TabPayloadItem = z.infer<typeof TabPayloadItemSchema>;
export type CreateTabExtractionSwarmInput = z.infer<typeof CreateTabExtractionSwarmSchema>;

export interface TabExtractionSwarmRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  swarmKey: string;
  tabCount: number;
  concurrencyCap: number;
  estimatedSpeedup: number;
  cookieJailHash: string;
  swarmReceiptHmac: string;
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
