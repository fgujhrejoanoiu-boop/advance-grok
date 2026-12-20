import { z } from "zod";

export const F12_FEATURE_ID = "R15-F12" as const;
export const F12_EVENT_TYPE = "com.kestrel.r15.typed_mcp_server_tool_schema_contract.v1" as const;
export const F12_API_BASE = "/api/v2/advance_grok/typed-mcp-server-tool-schema-contract" as const;
export const F12_ALIAS_BASE = "/api/v2/r15-f12" as const;

export const McpInputPropertySchema = z.object({
  type: z.enum(["string", "number", "boolean", "object", "array"]),
  required: z.boolean().default(false),
});

export const CreateMcpContractSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  toolName: z.string().min(2).max(128),
  contractVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  requiredScopes: z.array(z.string().min(1)).min(1).max(20),
  inputProperties: z.record(z.string(), McpInputPropertySchema),
  simulatePoolDegraded: z.boolean().optional(),
});

export const McpContractStatusSchema = z.enum([
  "draft",
  "published",
  "deprecated",
  "revoked",
  "degraded_fallback",
]);

export const UpdateMcpContractSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: McpContractStatusSchema,
  notes: z.string().max(500).optional(),
});

export type McpInputProperty = z.infer<typeof McpInputPropertySchema>;
export type CreateMcpContractInput = z.infer<typeof CreateMcpContractSchema>;
export type McpContractStatus = z.infer<typeof McpContractStatusSchema>;
export type UpdateMcpContractInput = z.infer<typeof UpdateMcpContractSchema>;

export interface McpBreakingChangeReport {
  hasBreakingChanges: boolean;
  comparedAgainstVersion: string | null;
  breakingReasons: string[];
}

export interface McpSignedManifest {
  algorithm: "hmac-sha256";
  schemaDigest: string;
  signatureHex: string;
  signedAt: string;
}

export interface McpContractResultPayload {
  toolName: string;
  contractVersion: string;
  requiredScopes: string[];
  inputProperties: Record<string, McpInputProperty>;
  schemaDigest: string;
  manifest: McpSignedManifest | null;
  breakingChangeReport: McpBreakingChangeReport;
  degradedFallbackUsed: boolean;
  fallbackReason?: string;
  notes?: string;
  cloudEventId: string;
}

export interface McpToolContractEntity {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  toolName: string;
  contractVersion: string;
  schemaDigest: string;
  status: McpContractStatus;
  version: number;
  payload: CreateMcpContractInput;
  result: McpContractResultPayload;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
