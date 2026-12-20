import { z } from "zod";

export const F32_FEATURE_ID = "R15-F32" as const;
export const F32_CONTRACT = "internal.core.v1" as const;
export const F32_EVENT_TYPE = "com.kestrel.r15.sandboxed_plugin_marketplace_hook_runtime.v1" as const;
export const F32_API_BASE = "/api/v2/advance_grok/sandboxed-plugin-marketplace-hook-runtime" as const;
export const F32_ALIAS_BASE = "/api/v2/r15-f32" as const;

export const PluginCapabilitySchema = z.enum([
  "read:events",
  "write:notes",
  "http:allowlist",
  "ui:panel",
  "hook:pre_actuate",
]);

export type PluginCapability = z.infer<typeof PluginCapabilitySchema>;

export const PluginHookNameSchema = z.enum([
  "onMessage",
  "onActuate",
  "onSchedule",
  "onAudit",
]);

export type PluginHookName = z.infer<typeof PluginHookNameSchema>;

export const PluginStatusSchema = z.enum(["active", "suspended", "revoked"]);

export type PluginStatus = z.infer<typeof PluginStatusSchema>;

export const InstallPluginSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  pluginId: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
  pluginVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  capabilities: z.array(PluginCapabilitySchema).min(1).max(5),
  hookName: PluginHookNameSchema.default("onMessage"),
  bundleSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  simulateSandboxDegraded: z.boolean().optional(),
});

export type InstallPluginInput = z.infer<typeof InstallPluginSchema>;

export const ExecuteHookSchema = z.object({
  extensionId: z.string().min(1),
  requestedCapabilities: z.array(PluginCapabilitySchema).min(1).max(5),
  inputPayload: z.record(z.string(), z.unknown()),
});

export type ExecuteHookInput = z.infer<typeof ExecuteHookSchema>;

export const UpdatePluginSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: PluginStatusSchema,
});

export type UpdatePluginInput = z.infer<typeof UpdatePluginSchema>;

export interface InstalledExtensionRecord {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  plugin_id: string;
  plugin_version: string;
  capabilities_json: string;
  cold_start_ms: number;
  status: string;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface InstalledExtensionView {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  pluginId: string;
  pluginVersion: string;
  capabilities: PluginCapability[];
  hookName: PluginHookName;
  bundleSha256: string;
  coldStartMs: number;
  status: PluginStatus;
  version: number;
  degradedFallbackUsed: boolean;
  manifestDigest: string;
  prevChecksum: string;
  auditChecksum: string;
  result: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
