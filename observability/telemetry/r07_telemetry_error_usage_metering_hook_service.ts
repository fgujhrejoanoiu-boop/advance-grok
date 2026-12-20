import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
} from "../../server/prod/batch3-runtime.ts";
import {
  TelemetryMeteringRepository,
  type TelemetryEventRow,
  type TelemetrySpanRow,
} from "./r07_telemetry_error_usage_metering_hook_adapter.ts";
import {
  F11_API_BASE,
  F11_EVENT_TYPE,
  F11_FEATURE_ID,
  type CreateTelemetryEventInput,
  type UpdateTelemetryEventInput,
} from "./r07_telemetry_error_usage_metering_hook_schema.ts";

export interface TelemetryEventDto {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  eventCategory: string;
  spanName: string;
  errorCode: string;
  usageUnits: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  errorRate: number;
  spanCount: number;
  exportSignature: string;
  status: string;
  version: number;
  degradedFallbackUsed: boolean;
  auditChecksum: string;
  prevChecksum: string;
  latencyMs: number;
  createdAt: string;
  updatedAt: string;
  event: CloudEventEnvelope<{
    telemetryId: string;
    eventCategory: string;
    spanName: string;
    p95Ms: number;
    status: string;
    degradedFallbackUsed: boolean;
  }>;
}

export type TelemetryServiceResult<T> =
  | { ok: true; status: 200 | 201; data: T }
  | { ok: false; status: 400 | 404 | 409 | 429; code: string; error: string; retryAfterSec?: number };

export function computePercentile(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(3));
}

export class TelemetryMeteringHookService {
  private readonly db: DatabaseSync;
  private readonly repo: TelemetryMeteringRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: {
      breaker?: SlidingWindowCircuitBreaker;
      limiter?: TenantTokenBucketLimiter;
      env?: Record<string, string | undefined>;
    },
  ) {
    this.db = db;
    this.repo = new TelemetryMeteringRepository(db);
    this.breaker = options?.breaker ?? new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.limiter = options?.limiter ?? new TenantTokenBucketLimiter(30, 10);
    this.env = options?.env ?? process.env;
  }

  public health(tenantId: string): {
    featureId: string;
    circuitState: string;
    degraded: boolean;
    usageUnits: number;
  } {
    const circuitState = this.breaker.getState();
    return {
      featureId: F11_FEATURE_ID,
      circuitState,
      degraded: circuitState === "open",
      usageUnits: getTenantUsageTotal(this.db, tenantId, F11_FEATURE_ID),
    };
  }

  public ingestTelemetry(
    tenantId: string,
    input: CreateTelemetryEventInput,
  ): TelemetryServiceResult<TelemetryEventDto> {
    const started = performance.now();
    const rate = this.limiter.consume(tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Per-tenant rate limit exceeded.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const payloadCanonical = canonicalJson({
      schemaVersion: input.schemaVersion,
      eventCategory: input.eventCategory,
      spanName: input.spanName,
      errorCode: input.errorCode,
      usageUnits: input.usageUnits,
      spans: input.spans,
    });
    const payloadHash = sha256Hex(payloadCanonical);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency-Key already used with a different payload.",
        };
      }
      const spans = this.repo.listSpansForEvent(tenantId, existing.id);
      return {
        ok: true,
        status: 200,
        data: this.toDto(existing, spans.length, Math.max(0.01, performance.now() - started)),
      };
    }

    let degradedFallbackUsed = false;
    if (input.simulatePoolDegraded || !this.breaker.allowRequest()) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
    } else {
      this.breaker.recordSuccess();
    }

    const durations = input.spans.map((s) => s.durationMs);
    const p50Ms = computePercentile(durations, 50);
    const p95Ms = computePercentile(durations, 95);
    const p99Ms = computePercentile(durations, 99);
    const errorSpans = input.spans.filter((s) => Boolean(s.errorMessage && s.errorMessage.trim().length > 0)).length;
    const errorRate = Number((errorSpans / input.spans.length).toFixed(4));

    const id = `f11_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const status = degradedFallbackUsed ? "degraded_fallback" : "ingested";
    const signingSecret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    const exportSignature = hmacSha256Hex(
      signingSecret,
      canonicalJson({ id, tenantId, payloadHash, p95Ms, errorRate }),
    );

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const row: TelemetryEventRow = {
      id,
      tenant_id: tenantId,
      idempotency_key: input.idempotencyKey,
      payload_hash: payloadHash,
      event_category: input.eventCategory,
      span_name: input.spanName,
      error_code: input.errorCode,
      usage_units: input.usageUnits,
      latency_ms: p95Ms,
      status,
      version: 1,
      payload_json: payloadCanonical,
      result_json: canonicalJson({
        p50Ms,
        p95Ms,
        p99Ms,
        errorRate,
        exportSignature,
      }),
      prev_checksum: prevChecksum,
      audit_checksum: auditChecksum,
      degraded_fallback_used: degradedFallbackUsed ? 1 : 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const spanRows: TelemetrySpanRow[] = input.spans.map((span) => ({
      span_id: `sp_${randomUUID()}`,
      event_id: id,
      tenant_id: tenantId,
      operation: span.operation,
      duration_ms: span.durationMs,
      error_fingerprint: span.errorMessage
        ? sha256Hex(`${span.operation}:${span.errorMessage}`).slice(0, 16)
        : "",
      created_at: nowIso,
    }));

    this.repo.insertWithSpans(row, spanRows);
    const latencyMs = Math.max(0.01, performance.now() - started);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F11_FEATURE_ID,
      operation: "ingest_telemetry",
      units: input.usageUnits,
      latencyMs,
    });
    return { ok: true, status: 201, data: this.toDto(row, spanRows.length, latencyMs) };
  }

  public listEvents(tenantId: string, limit = 50): TelemetryEventDto[] {
    const started = performance.now();
    const rows = this.repo.listByTenant(tenantId, limit);
    const latencyMs = Math.max(0.01, performance.now() - started);
    return rows.map((row) => {
      const spans = this.repo.listSpansForEvent(tenantId, row.id);
      return this.toDto(row, spans.length, latencyMs);
    });
  }

  public getEvent(tenantId: string, id: string): TelemetryEventDto | null {
    const started = performance.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    const spans = this.repo.listSpansForEvent(tenantId, row.id);
    return this.toDto(row, spans.length, Math.max(0.01, performance.now() - started));
  }

  public updateEvent(
    tenantId: string,
    id: string,
    input: UpdateTelemetryEventInput,
  ): TelemetryServiceResult<TelemetryEventDto> {
    const started = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { ok: false, status: 404, code: "NOT_FOUND", error: "Telemetry event not found." };
    }
    const parsedResult = JSON.parse(existing.result_json) as Record<string, unknown>;
    const updatedResult = canonicalJson({
      ...parsedResult,
      notes: input.notes ?? parsedResult.notes ?? "",
    });
    const newChecksum = computeAuditChecksum(
      existing.audit_checksum,
      tenantId,
      existing.idempotency_key,
      existing.payload_hash,
      input.status,
    );
    const res = this.repo.updateWithOptimisticLock(tenantId, id, input.expectedVersion, {
      status: input.status,
      resultJson: updatedResult,
      auditChecksum: newChecksum,
      updatedAt: new Date().toISOString(),
    });
    if (res.outcome !== "updated") {
      return res.outcome === "not_found"
        ? { ok: false, status: 404, code: "NOT_FOUND", error: "Telemetry event not found." }
        : { ok: false, status: 409, code: "VERSION_CONFLICT", error: "Optimistic locking version mismatch." };
    }
    const latencyMs = Math.max(0.01, performance.now() - started);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F11_FEATURE_ID,
      operation: "update_telemetry",
      units: 1,
      latencyMs,
    });
    const spans = this.repo.listSpansForEvent(tenantId, id);
    return { ok: true, status: 200, data: this.toDto(res.row, spans.length, latencyMs) };
  }

  public deleteEvent(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  public countSpans(tenantId: string, eventId: string): number {
    return this.repo.listSpansForEvent(tenantId, eventId).length;
  }

  private toDto(row: TelemetryEventRow, spanCount: number, latencyMs: number): TelemetryEventDto {
    const parsed = JSON.parse(row.result_json) as {
      p50Ms?: number;
      p95Ms?: number;
      p99Ms?: number;
      errorRate?: number;
      exportSignature?: string;
    };
    const degradedFallbackUsed = row.degraded_fallback_used === 1;
    const p95Ms = typeof parsed.p95Ms === "number" ? parsed.p95Ms : row.latency_ms;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      eventCategory: row.event_category,
      spanName: row.span_name,
      errorCode: row.error_code,
      usageUnits: row.usage_units,
      p50Ms: typeof parsed.p50Ms === "number" ? parsed.p50Ms : 0,
      p95Ms,
      p99Ms: typeof parsed.p99Ms === "number" ? parsed.p99Ms : 0,
      errorRate: typeof parsed.errorRate === "number" ? parsed.errorRate : 0,
      spanCount,
      exportSignature: typeof parsed.exportSignature === "string" ? parsed.exportSignature : "",
      status: row.status,
      version: row.version,
      degradedFallbackUsed,
      auditChecksum: row.audit_checksum,
      prevChecksum: row.prev_checksum,
      latencyMs,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      event: buildCloudEvent(F11_EVENT_TYPE, F11_API_BASE, row.tenant_id, {
        telemetryId: row.id,
        eventCategory: row.event_category,
        spanName: row.span_name,
        p95Ms,
        status: row.status,
        degradedFallbackUsed,
      }),
    };
  }
}
