import { z } from "zod";

export const F34_FEATURE_ID = "R15-F34" as const;
export const F34_CONTRACT = "internal.core.v1" as const;
export const F34_EVENT_TYPE = "com.kestrel.r15.offline_first_responsive_pwa_push_alerts.v1" as const;
export const F34_API_BASE = "/api/v2/advance_grok/offline-first-responsive-pwa-push-alerts" as const;
export const F34_ALIAS_BASE = "/api/v2/r15-f34" as const;

export const OfflineMutationSchema = z.object({
  mutationId: z.string().min(2).max(128),
  clientSeq: z.number().int().positive(),
  op: z.enum(["upsert", "delete"]),
  entityKey: z.string().min(1).max(128),
  payload: z.record(z.string(), z.unknown()).default({}),
});

export const PwaCapabilitiesSchema = z.object({
  serviceWorker: z.boolean().default(true),
  manifestValid: z.boolean().default(true),
  offlineCache: z.boolean().default(true),
  httpsEnabled: z.boolean().default(true),
  responsiveViewport: z.boolean().default(true),
});

export const CreatePwaSyncSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  deviceId: z.string().min(2).max(128),
  lastKnownCursor: z.number().int().min(0).default(0),
  mutations: z.array(OfflineMutationSchema).min(1).max(200),
  pwaCapabilities: PwaCapabilitiesSchema.optional(),
  simulatePushDegraded: z.boolean().optional(),
});

export const SignPushAlertSchema = z.object({
  deviceId: z.string().min(2).max(128),
  title: z.string().min(1).max(120),
  body: z.string().min(1).max(500),
  urgency: z.enum(["low", "normal", "high"]).default("normal"),
});

export const UpdatePwaSyncSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["synced", "conflict_resolved", "archived"]),
});

export type OfflineMutation = z.infer<typeof OfflineMutationSchema>;
export type PwaCapabilities = z.infer<typeof PwaCapabilitiesSchema>;
export type CreatePwaSyncInput = z.infer<typeof CreatePwaSyncSchema>;
export type SignPushAlertInput = z.infer<typeof SignPushAlertSchema>;
export type UpdatePwaSyncInput = z.infer<typeof UpdatePwaSyncSchema>;
export type PwaSyncStatus = UpdatePwaSyncInput["status"];

export interface ReconciledEntityWrite {
  mutationId: string;
  clientSeq: number;
  op: "upsert" | "delete";
  entityKey: string;
  payload: Record<string, unknown>;
}

export interface PwaSyncResult {
  deviceId: string;
  lastKnownCursor: number;
  syncCursor: number;
  receivedCount: number;
  deduplicatedCount: number;
  appliedCount: number;
  conflictCount: number;
  resolvedWrites: ReconciledEntityWrite[];
  lighthousePwaScore: number;
  lighthouseSlaMet: boolean;
  pushDispatchStatus: "ready" | "degraded";
  offlineQueueEngine: "indexeddb_opfs";
  degradedFallbackUsed: boolean;
  cloudEventId: string;
}

export interface SignedPushAlert {
  deviceId: string;
  title: string;
  body: string;
  urgency: "low" | "normal" | "high";
  issuedAt: string;
  signatureHmac: string;
  algorithm: "hmac-sha256";
  contract: typeof F34_CONTRACT;
}

export interface PwaSyncRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  deviceId: string;
  syncCursor: number;
  lighthousePwaScore: number;
  status: PwaSyncStatus;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
