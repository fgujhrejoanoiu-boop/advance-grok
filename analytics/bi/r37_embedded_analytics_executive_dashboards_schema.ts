import { z } from "zod";

export const F23_FEATURE_ID = "R15-F23";
export const F23_CONTRACT = "contracts.bi.embed.jwt.v1";
export const F23_EVENT_TYPE = "com.kestrel.r15.r37_embedded_analytics_executive_dashboards.v1";
export const F23_API_BASE = "/api/v2/advance_grok/r37-embedded-analytics-executive-dashboards";
export const F23_ALIAS_BASE = "/api/v2/r15-f23";

export const WidgetMetricEnum = z.enum([
  "revenue_arr",
  "p95_latency",
  "active_tenants",
  "sla_uptime",
  "cost_per_run",
]);

export type WidgetMetricType = z.infer<typeof WidgetMetricEnum>;

export const ScheduleStatusEnum = z.enum(["active", "paused", "archived"]);
export type ScheduleStatus = z.infer<typeof ScheduleStatusEnum>;

export const CreateReportScheduleSchema = z.object({
  schemaVersion: z
    .enum(["internal.core.v1", "contracts.bi.embed.jwt.v1"])
    .default("contracts.bi.embed.jwt.v1"),
  idempotencyKey: z.string().min(4).max(128),
  dashboardId: z.string().min(2).max(128),
  scheduleCron: z.string().min(5).max(64).default("0 9 * * 1"),
  widgets: z.array(WidgetMetricEnum).min(1).max(10),
  embedTtlSec: z.number().int().min(30).max(900).default(300),
  simulateBiDegraded: z.boolean().optional(),
});

export type CreateReportScheduleInput = z.infer<typeof CreateReportScheduleSchema>;

export const MintEmbedJwtSchema = z.object({
  scheduleId: z.string().min(1),
  viewerId: z.string().min(1).max(128),
  ttlSec: z.number().int().min(30).max(900).default(300),
});

export type MintEmbedJwtInput = z.infer<typeof MintEmbedJwtSchema>;

export const VerifyEmbedJwtSchema = z.object({
  token: z.string().min(20),
});

export type VerifyEmbedJwtInput = z.infer<typeof VerifyEmbedJwtSchema>;

export const UpdateReportScheduleSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: ScheduleStatusEnum,
  scheduleCron: z.string().min(5).max(64).optional(),
});

export type UpdateReportScheduleInput = z.infer<typeof UpdateReportScheduleSchema>;

export interface ExecutiveWidgetMetric {
  metric: WidgetMetricType;
  value: number;
  unit: string;
  source: "sqlite_usage_ledger" | "degraded_cached_snapshot";
  computedAt: string;
}

export interface ReportScheduleResult {
  scheduleId: string;
  dashboardId: string;
  scheduleCron: string;
  keyId: string;
  widgets: ExecutiveWidgetMetric[];
  renderLatencyMs: number;
  slaTargetMs: number;
  slaMet: boolean;
  degradedFallbackUsed: boolean;
  contract: typeof F23_CONTRACT;
  cloudEventId: string;
  ses2Error?: {
    code: string;
    error: string;
    retryable: boolean;
    degraded_fallback_used: boolean;
    correlation_id: string;
  };
}

export interface ReportScheduleRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  dashboard_id: string;
  schedule_cron: string;
  key_id: string;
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

export interface ReportScheduleRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  dashboardId: string;
  scheduleCron: string;
  keyId: string;
  status: ScheduleStatus;
  version: number;
  payload: Record<string, unknown>;
  result: ReportScheduleResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PublicJwk {
  kty: string;
  n: string;
  e: string;
  kid: string;
  use: "sig";
  alg: "RS256";
}

export interface EmbedJwtPayload {
  iss: string;
  sub: string;
  tenant_id: string;
  dashboard_id: string;
  schedule_id: string;
  iat: number;
  exp: number;
}
