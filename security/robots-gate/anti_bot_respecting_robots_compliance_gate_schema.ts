import { z } from "zod";

export const F51_FEATURE_ID = "R15-F51";
export const F51_EVENT_TYPE = "com.advancegrok.r15.f51.robots_compliance_gate";
export const F51_API_BASE = "/api/v2/advance_grok/anti-bot-respecting-robots-compliance-gate";
export const F51_ALIAS_BASE = "/api/v2/r15-f51";

export const F51_CONTRACT = {
  maxDefaultRps: 2,
  minCrawlDelaySeconds: 0.5,
  userAgent: "AdvanceGrokBot",
};

export const CreateRobotsGateSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  targetDomain: z.string().min(3).max(255),
  targetPath: z.string().startsWith("/").max(1024),
  authorizedDomains: z.array(z.string().min(3).max(255)).min(1).max(100),
  robotsTxt: z.string().max(16_384).default(""),
  requestedRps: z.number().positive().max(100).default(1),
  tosAutomatedAccessAllowed: z.boolean().default(true),
  simulateFailure: z.boolean().optional(),
});

export const UpdateRobotsGateSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["allowed", "blocked_robots", "blocked_unauthorized_domain", "human_auth_required", "override_approved"]),
  complianceNotes: z.string().max(500).optional(),
});

export const VerifyRobotsGateReceiptSchema = z.object({
  targetDomain: z.string().min(3).max(255),
  targetPath: z.string().startsWith("/").max(1024),
  allowed: z.boolean(),
  gateReceiptHmac: z.string().min(16).max(256),
});

export type CreateRobotsGateInput = z.infer<typeof CreateRobotsGateSchema>;

export interface RobotsGateRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  targetDomain: string;
  targetPath: string;
  allowed: boolean;
  enforcedRps: number;
  humanAuthRequired: boolean;
  gateReceiptHmac: string;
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
