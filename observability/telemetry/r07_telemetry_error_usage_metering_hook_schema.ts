import { z } from "zod";
import { SCHEMA_VERSION } from "../../server/prod/batch3-runtime.ts";

export const F11_FEATURE_ID = "R15-F11";
export const F11_EVENT_TYPE = "com.kestrel.r15.r07_telemetry_error_usage_metering_hook.v1";
export const F11_API_BASE = "/api/v2/advance_grok/r07-telemetry-error-usage-metering-hook";
export const F11_ALIAS_BASE = "/api/v2/r15-f11";

export const TelemetrySpanInputSchema = z.object({
  operation: z.string().min(1).max(128),
  durationMs: z.number().nonnegative(),
  errorMessage: z.string().max(500).optional(),
});

export const CreateTelemetryEventSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  idempotencyKey: z.string().min(4).max(128),
  eventCategory: z.enum(["trace", "error", "usage", "slo"]),
  spanName: z.string().min(2).max(128),
  errorCode: z.string().max(64).default(""),
  usageUnits: z.number().int().min(1).max(100_000).default(1),
  spans: z.array(TelemetrySpanInputSchema).min(1).max(50),
  simulatePoolDegraded: z.boolean().optional(),
});

export const UpdateTelemetryEventSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["ingested", "triaged", "exported", "resolved", "degraded_fallback"]),
  notes: z.string().max(500).optional(),
});

export type TelemetrySpanInput = z.infer<typeof TelemetrySpanInputSchema>;
export type CreateTelemetryEventInput = z.infer<typeof CreateTelemetryEventSchema>;
export type UpdateTelemetryEventInput = z.infer<typeof UpdateTelemetryEventSchema>;
