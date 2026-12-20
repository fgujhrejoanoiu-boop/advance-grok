import { z } from "zod";

export const F67_FEATURE_ID = "R15-F67";
export const F67_API_BASE = "/api/v2/smart-dom-mutation-network-idle-sync";
export const F67_ALIAS_BASE = "/api/v2/r15-f67";

export const DEFAULT_IGNORE_HEARTBEAT_PATTERNS = [
  "/health",
  "/heartbeat",
  "/metrics",
  "/keepalive",
] as const;

export const DomMutationEventSchema = z.object({
  timestampMs: z.number().min(0),
  type: z.enum(["childList", "attributes", "characterData"]),
  targetSelector: z.string().min(1).max(256),
});

export const NetworkRequestEventSchema = z.object({
  url: z.string().min(1).max(2048),
  method: z.string().min(1).max(16),
  startedAtMs: z.number().min(0),
  finishedAtMs: z.number().min(0).optional(),
  isPollingHeartbeat: z.boolean().optional(),
});

export const CreateDomIdleSyncSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  sessionId: z.string().min(3).max(128),
  targetUrl: z.string().url().max(2048),
  quietWindowMs: z.number().int().min(50).max(30_000).default(300),
  maxWaitMs: z.number().int().min(100).max(60_000).default(5000),
  domMutations: z.array(DomMutationEventSchema).default([]),
  networkRequests: z.array(NetworkRequestEventSchema).default([]),
  ignoreHeartbeatPatterns: z
    .array(z.string().min(1).max(128))
    .default([...DEFAULT_IGNORE_HEARTBEAT_PATTERNS]),
});

export const UpdateDomIdleSyncSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["synced", "timed_out", "degraded_sync", "manual_override"]),
  notes: z.string().max(1000).optional(),
});

export const VerifyIdleSyncReceiptSchema = z.object({
  sessionId: z.string().min(3).max(128),
  quiescenceMs: z.number().min(0),
  syncReceiptHmac: z.string().min(32).max(128),
});

export type DomMutationEvent = z.infer<typeof DomMutationEventSchema>;
export type NetworkRequestEvent = z.infer<typeof NetworkRequestEventSchema>;
export type CreateDomIdleSyncInput = z.infer<typeof CreateDomIdleSyncSchema>;
export type UpdateDomIdleSyncInput = z.infer<typeof UpdateDomIdleSyncSchema>;
export type VerifyIdleSyncReceiptInput = z.infer<typeof VerifyIdleSyncReceiptSchema>;

export interface DomIdleSyncRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  sessionId: string;
  targetUrl: string;
  mutationsObserved: number;
  ignoredHeartbeatCount: number;
  quiescenceMs: number;
  syncReceiptHmac: string;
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
