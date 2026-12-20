import { z } from "zod";

export const F64_FEATURE_ID = "R15-F64";
export const F64_EVENT_TYPE = "com.advancegrok.r15.f64.wcag_keyboard_audit";
export const F64_API_BASE = "/api/v2/autonomous-wcag-2-2-keyboard-flow-auditor";
export const F64_ALIAS_BASE = "/api/v2/r15-f64";

export const F64_CONTRACT = {
  wcagVersion: "2.2",
  supportedKeys: ["Tab", "Shift+Tab", "Enter", "Escape"] as const,
  customWidgetTags: ["div", "span"] as const,
  maxNodesPerAudit: 250,
};

export const FocusableNodeSchema = z.object({
  id: z.string().min(1).max(128),
  tag: z.string().min(1).max(64),
  role: z.string().min(1).max(64).optional(),
  ariaLabel: z.string().min(1).max(256).optional(),
  tabIndex: z.number().int().min(-1).max(32767).optional(),
  trapsFocus: z.boolean().optional(),
  focusVisible: z.boolean().optional(),
});

export const CreateWcagAuditSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  targetUrl: z.string().url().max(1024),
  environment: z.enum(["staging", "production"]),
  wcagLevel: z.enum(["A", "AA", "AAA"]).default("AA"),
  readOnlyConfirmed: z.literal(true),
  focusableNodes: z.array(FocusableNodeSchema).min(1).max(F64_CONTRACT.maxNodesPerAudit),
  simulateFailure: z.boolean().optional(),
});

export const UpdateWcagAuditSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["passed", "violations_found", "traps_detected", "remediated", "archived"]),
  remediationNotes: z.string().max(1000).optional(),
});

export const VerifyWcagReceiptSchema = z.object({
  targetUrl: z.string().url().max(1024),
  wcagLevel: z.enum(["A", "AA", "AAA"]),
  auditReceiptHmac: z.string().min(16).max(256),
});

export type FocusableNodeInput = z.infer<typeof FocusableNodeSchema>;
export type CreateWcagAuditInput = z.infer<typeof CreateWcagAuditSchema>;
export type UpdateWcagAuditInput = z.infer<typeof UpdateWcagAuditSchema>;
export type VerifyWcagReceiptInput = z.infer<typeof VerifyWcagReceiptSchema>;

export interface WcagKeyboardAuditRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  targetUrl: string;
  wcagLevel: string;
  keyboardTrapsFound: number;
  ariaViolationsFound: number;
  auditReceiptHmac: string;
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
