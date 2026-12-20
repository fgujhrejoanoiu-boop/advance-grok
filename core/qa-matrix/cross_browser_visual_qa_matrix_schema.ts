import { z } from "zod";

export const F56_FEATURE_ID = "R15-F56";
export const F56_EVENT_TYPE = "com.advancegrok.r15.f56.cross_browser_qa_matrix";
export const F56_API_BASE = "/api/v2/advance_grok/cross-browser-visual-qa-matrix";
export const F56_ALIAS_BASE = "/api/v2/r15-f56";

export const F56_CONTRACT = {
  maxMatrixDurationMs: 45_000,
  minSsimPassThreshold: 0.96,
  requiredEngines: ["chromium", "webkit", "firefox"] as const,
};

export const EngineRunSchema = z.object({
  engine: z.enum(["chromium", "webkit", "firefox"]),
  ephemeralRunnerId: z.string().min(2).max(128),
  durationMs: z.number().min(10).max(120_000),
  ssimScore: z.number().min(0).max(1),
  layoutShiftCls: z.number().min(0).max(2).default(0),
  fontBundleDigest: z.string().min(8).max(128),
});

export const CreateCrossBrowserQaMatrixSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  targetUrl: z.string().url().max(1024),
  containerImageDigest: z.string().min(8).max(128),
  engines: z.array(EngineRunSchema).min(1).max(6),
  simulateFailure: z.boolean().optional(),
});

export const UpdateCrossBrowserQaMatrixSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["passed", "regression_detected", "sla_breached", "triaged", "archived"]),
  triageNotes: z.string().max(500).optional(),
});

export const VerifyMatrixReceiptSchema = z.object({
  targetUrl: z.string().url().max(1024),
  fontLockHash: z.string().min(16).max(128),
  matrixReceiptHmac: z.string().min(16).max(256),
});

export type CreateCrossBrowserQaMatrixInput = z.infer<typeof CreateCrossBrowserQaMatrixSchema>;

export interface CrossBrowserQaMatrixRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  targetUrl: string;
  enginesCount: number;
  totalDurationMs: number;
  regressionsFound: number;
  fontLockHash: string;
  matrixReceiptHmac: string;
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
