import { z } from "zod";
import type { Ses2ErrorEnvelope } from "../../server/prod/batch2-runtime.ts";

export const F08_FEATURE_ID = "R15-F08" as const;
export const F08_EVENT_TYPE = "com.kestrel.r15.headless_v1_actuate_rest_mcp_api.v1" as const;
export const F08_API_BASE = "/api/v2/advance_grok/headless-v1-actuate-rest-mcp-api" as const;
export const F08_ALIAS_BASE = "/api/v2/r15-f08" as const;
export const F08_V1_ACTUATE_BASE = "/api/v1/actuate" as const;
export const F08_V1_SHORT_BASE = "/v1/actuate" as const;

export const CapabilityTierSchema = z.enum(["sandbox_read", "browser_actuate", "mcp_tool"]);
export type CapabilityTier = z.infer<typeof CapabilityTierSchema>;

export const ActuationStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "terminated",
  "degraded_fallback",
]);
export type ActuationStatus = z.infer<typeof ActuationStatusSchema>;

export const AbiVersionSchema = z.enum(["abi.v1", "abi.v2"]);
export type AbiVersion = z.infer<typeof AbiVersionSchema>;

export const CreateActuationSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  capabilityTier: CapabilityTierSchema,
  targetUrl: z.string().url(),
  instruction: z.string().min(1).max(1000),
  maxCpuMs: z.number().int().min(10).max(5000).default(1500),
  maxMemoryMb: z.number().int().min(32).max(512).default(256),
  abiVersion: AbiVersionSchema.default("abi.v2"),
  simulatePoolDegraded: z.boolean().optional(),
  simulateIsolateFault: z.boolean().optional(),
});

export type CreateActuationInput = z.infer<typeof CreateActuationSchema>;

export const McpJsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.enum(["tools/list", "tools/call"]),
  params: z.record(z.string(), z.unknown()).optional(),
});

export type McpJsonRpcRequest = z.infer<typeof McpJsonRpcRequestSchema>;

export const UpdateActuationSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: ActuationStatusSchema,
  notes: z.string().max(500).optional(),
});

export type UpdateActuationInput = z.infer<typeof UpdateActuationSchema>;

export interface CapabilityQuota {
  readonly maxCpuMs: number;
  readonly maxMemoryMb: number;
  readonly billingUnits: number;
  readonly allowedActions: readonly string[];
}

export const CAPABILITY_TIER_QUOTAS: Readonly<Record<CapabilityTier, CapabilityQuota>> = {
  sandbox_read: {
    maxCpuMs: 2000,
    maxMemoryMb: 256,
    billingUnits: 1,
    allowedActions: ["fetch_dom", "read_snapshot", "extract_text"],
  },
  browser_actuate: {
    maxCpuMs: 4000,
    maxMemoryMb: 384,
    billingUnits: 3,
    allowedActions: ["navigate", "click", "type", "screenshot", "extract_dom"],
  },
  mcp_tool: {
    maxCpuMs: 5000,
    maxMemoryMb: 512,
    billingUnits: 2,
    allowedActions: ["mcp_discover", "mcp_invoke", "stream_result"],
  },
};

export type IsolateLifecycleHookName =
  | "init"
  | "pre_actuate"
  | "execute"
  | "post_actuate"
  | "teardown";

export interface IsolateLifecycleHookTrace {
  hook: IsolateLifecycleHookName;
  status: "ok" | "faulted" | "skipped";
  elapsedMs: number;
}

export interface ActuationExecutionResult {
  isolateId: string;
  capabilityTier: CapabilityTier;
  normalizedTargetUrl: string;
  targetHost: string;
  executionMode: "isolated_v8_sandbox" | "degraded_fallback";
  circuitState: "closed" | "open" | "half-open";
  allocatedCpuMs: number;
  allocatedMemoryMb: number;
  allowedActions: readonly string[];
  actorId: string;
  abiVersion: AbiVersion;
  coldStartMs: number;
  quotaCheckMs: number;
  lifecycleHooks: readonly IsolateLifecycleHookTrace[];
  abiOutput: Record<string, unknown>;
  faultCode?: string;
  faultMessage?: string;
  ses2Error?: Ses2ErrorEnvelope;
  notes?: string;
}

export interface ActuationRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  isolateId: string;
  capabilityTier: CapabilityTier;
  status: ActuationStatus;
  version: number;
  payload: CreateActuationInput;
  result: ActuationExecutionResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
