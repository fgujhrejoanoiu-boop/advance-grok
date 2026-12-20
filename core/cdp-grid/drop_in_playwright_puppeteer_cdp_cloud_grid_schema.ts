import { z } from "zod";

export const F62_FEATURE_ID = "R15-F62";
export const F62_EVENT_TYPE = "com.advancegrok.r15.f62.cdp_cloud_grid";
export const F62_API_BASE = "/api/v2/drop-in-playwright-puppeteer-cdp-cloud-grid";
export const F62_ALIAS_BASE = "/api/v2/r15-f62";

export const F62_CONTRACT = {
  wssOrigin: "wss://grid.advance-grok.internal",
  supportedSdks: ["playwright", "puppeteer", "selenium-bidi"] as const,
  supportedEngines: ["chromium", "firefox", "webkit"] as const,
  compatibilityMatrix: {
    playwright: ["chromium", "firefox", "webkit"],
    puppeteer: ["chromium", "firefox"],
    "selenium-bidi": ["chromium", "firefox", "webkit"],
  } as Readonly<Record<string, readonly string[]>>,
};

export const ReconnectPolicySchema = z.object({
  maxRetries: z.number().int().min(0).max(20),
  backoffMs: z.number().int().min(10).max(60_000),
});

export const CreateCdpGridSessionSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  clientSdk: z.enum(["playwright", "puppeteer", "selenium-bidi"]),
  browserEngine: z.enum(["chromium", "firefox", "webkit"]),
  targetOrigin: z.string().url().max(1024),
  mtlsCertPem: z.string().min(16).max(8192).optional(),
  reconnectPolicy: ReconnectPolicySchema,
  simulateWsDrop: z.boolean().optional(),
});

export const UpdateCdpGridSessionSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum([
    "provisioned",
    "connected",
    "reconnected",
    "disconnected",
    "draining",
    "closed",
    "archived",
  ]),
  notes: z.string().max(500).optional(),
});

export const VerifyGridReceiptSchema = z.object({
  wssEndpoint: z.string().min(8).max(1024),
  mtlsFingerprintSha256: z.string().min(16).max(128),
  gridReceiptHmac: z.string().min(16).max(256),
});

export type CreateCdpGridSessionInput = z.infer<typeof CreateCdpGridSessionSchema>;
export type UpdateCdpGridSessionInput = z.infer<typeof UpdateCdpGridSessionSchema>;
export type VerifyGridReceiptInput = z.infer<typeof VerifyGridReceiptSchema>;

export interface CdpGridSessionRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  clientSdk: string;
  wssEndpoint: string;
  mtlsFingerprintSha256: string;
  reconnectCount: number;
  gridReceiptHmac: string;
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
