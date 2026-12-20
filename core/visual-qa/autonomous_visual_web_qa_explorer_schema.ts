import { z } from "zod";

export const F49_FEATURE_ID = "R15-F49";
export const F49_EVENT_TYPE = "com.advancegrok.r15.f49.autonomous_visual_qa";
export const F49_API_BASE = "/api/v2/advance_grok/autonomous-visual-web-qa-explorer";
export const F49_ALIAS_BASE = "/api/v2/r15-f49";

export const F49_CONTRACT = {
  ssimRegressionThreshold: 0.92,
  ssimCriticalThreshold: 0.75,
  ssimHighThreshold: 0.85,
  defaultMaxPages: 250,
  stagingHostMarkers: [
    "localhost",
    "127.0.0.1",
    ".local",
    ".test",
    "staging.",
    "-staging",
    "preview.",
  ] as const,
};

export const QaBugSeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export type QaBugSeverity = z.infer<typeof QaBugSeveritySchema>;

export const NetworkErrorEntrySchema = z.object({
  url: z.string().min(1).max(2048),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]).default("GET"),
  statusCode: z.number().int().min(400).max(599),
});

export const PageSnapshotSchema = z.object({
  url: z.string().min(1).max(2048),
  domHash: z.string().min(4).max(128),
  consoleErrors: z.array(z.string().min(1).max(1000)).max(100).default([]),
  networkErrors: z.array(NetworkErrorEntrySchema).max(100).default([]),
  ssimScore: z.number().min(0).max(1).default(1),
  seededBugIds: z.array(z.string().min(1).max(128)).max(50).default([]),
});

export const CreateVisualQaRunSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  stagingOrigin: z.string().url().max(512),
  allowlistedStagingHosts: z.array(z.string().min(1).max(255)).max(50).default([]),
  maxPages: z.number().int().min(1).max(1000).default(F49_CONTRACT.defaultMaxPages),
  ssimThreshold: z.number().min(0.5).max(1).default(F49_CONTRACT.ssimRegressionThreshold),
  totalSeededBugs: z.number().int().min(0).max(1000).default(0),
  snapshots: z.array(PageSnapshotSchema).min(1).max(500),
  simulateFailure: z.boolean().optional(),
});

export const UpdateVisualQaRunSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["completed", "triaged", "archived", "failed"]),
  triageNotes: z.string().max(1000).optional(),
});

export const VerifyQaReceiptSchema = z.object({
  runId: z.string().min(2).max(128),
  stagingOrigin: z.string().url().max(512),
  pagesVisited: z.number().int().min(0),
  bugsFound: z.number().int().min(0),
  dedupDomHashes: z.number().int().min(0),
  qaReceiptHmac: z.string().min(16).max(256),
});

export type PageSnapshot = z.infer<typeof PageSnapshotSchema>;
export type CreateVisualQaRunInput = z.infer<typeof CreateVisualQaRunSchema>;
export type UpdateVisualQaRunInput = z.infer<typeof UpdateVisualQaRunSchema>;
export type VerifyQaReceiptInput = z.infer<typeof VerifyQaReceiptSchema>;

export interface TriagedBug {
  id: string;
  category: "console_error" | "network_error" | "visual_regression";
  severity: QaBugSeverity;
  url: string;
  domHash: string;
  summary: string;
  detail: Record<string, unknown>;
}

export interface VisualQaRunRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  stagingOrigin: string;
  pagesVisited: number;
  bugsFound: number;
  dedupDomHashes: number;
  qaReceiptHmac: string;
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
