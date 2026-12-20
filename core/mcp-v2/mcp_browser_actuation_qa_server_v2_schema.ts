import { z } from "zod";

export const F70_FEATURE_ID = "R15-F70";
export const F70_API_BASE = "/api/v2/mcp-browser-actuation-qa-server-v2";
export const F70_ALIAS_BASE = "/api/v2/r15-f70";

export const McpTransportModeSchema = z.enum(["stdio", "sse"]);
export const McpToolNameSchema = z.enum([
  "browser.navigate",
  "browser.click",
  "browser.extract",
  "qa.visual_diff",
  "qa.wcag_audit",
]);
export const McpDispatchStatusSchema = z.enum([
  "dispatched",
  "completed",
  "sanitized_completed",
  "blocked_domain",
  "failed",
]);

export const CreateMcpDispatchSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  transportMode: McpTransportModeSchema,
  toolName: McpToolNameSchema,
  targetUrl: z.string().url().max(2048),
  allowedDomains: z.array(z.string().min(3).max(255)).min(1).max(64),
  argumentsPayload: z.record(z.string(), z.unknown()).default({}),
  domContextSnippet: z.string().max(16_384).optional(),
});

export const UpdateMcpDispatchSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: McpDispatchStatusSchema,
  notes: z.string().max(1000).optional(),
});

export const VerifyMcpReceiptSchema = z.object({
  toolName: McpToolNameSchema,
  targetDomain: z.string().min(1).max(255),
  mcpReceiptHmac: z.string().min(32).max(128),
});

export type McpTransportMode = z.infer<typeof McpTransportModeSchema>;
export type McpToolName = z.infer<typeof McpToolNameSchema>;
export type McpDispatchStatus = z.infer<typeof McpDispatchStatusSchema>;
export type CreateMcpDispatchInput = z.infer<typeof CreateMcpDispatchSchema>;
export type UpdateMcpDispatchInput = z.infer<typeof UpdateMcpDispatchSchema>;
export type VerifyMcpReceiptInput = z.infer<typeof VerifyMcpReceiptSchema>;

export interface McpBrowserServerV2Record {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  transportMode: McpTransportMode;
  toolName: McpToolName;
  targetDomain: string;
  dispatchLatencyMs: number;
  f72Sanitized: boolean;
  mcpReceiptHmac: string;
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
