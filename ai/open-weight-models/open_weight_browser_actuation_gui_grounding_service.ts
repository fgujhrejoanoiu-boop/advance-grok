import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch16FeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SCHEMA_VERSION,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch16-runtime.ts";
import { OpenWeightModelRepository } from "./open_weight_browser_actuation_gui_grounding_adapter.ts";
import {
  F79_FEATURE_ID,
  type CreateOpenWeightModelInput,
  type LicenseSpdx,
  type OpenWeightModelRecord,
  type QuantizationTier,
} from "./open_weight_browser_actuation_gui_grounding_schema.ts";

const PERMISSIVE_COMMERCIAL_LICENSES: ReadonlySet<LicenseSpdx> = new Set([
  "Apache-2.0",
  "MIT",
  "BSD-3-Clause",
]);

const GROUNDING_ACCURACY_THRESHOLD_PCT = 85;
const P95_LATENCY_THRESHOLD_MS = 400;

export interface OpenWeightModelOutcome {
  status: 200 | 201;
  replayed: boolean;
  record: OpenWeightModelRecord;
  event: CloudEventEnvelope;
}

export interface OpenWeightModelErrorOutcome {
  status: 400 | 404 | 409 | 429 | 503;
  error: string;
  ses2?: Ses2ErrorEnvelope;
}

function recommendQuantizationTier(
  vramGb: number,
  groundingAccuracyPct: number,
  p95LatencyMs: number,
): QuantizationTier {
  if (vramGb >= 48 && p95LatencyMs <= 250 && groundingAccuracyPct >= 90) {
    return "bf16";
  }
  if (vramGb >= 24 && p95LatencyMs <= 350 && groundingAccuracyPct >= 88) {
    return "int8";
  }
  if (vramGb >= 16) {
    return "awq-4bit";
  }
  return "gguf-q4";
}

function computeReadinessScore(
  groundingAccuracyPct: number,
  p95LatencyMs: number,
  commercialLicensePermitted: boolean,
  sovereignOfflineReady: boolean,
): number {
  const accuracyScore = Math.min(100, Math.max(0, groundingAccuracyPct)) * 0.55;
  const latencyScore =
    p95LatencyMs <= P95_LATENCY_THRESHOLD_MS
      ? 30 * (1 - p95LatencyMs / (P95_LATENCY_THRESHOLD_MS * 2.5))
      : Math.max(0, 18 - (p95LatencyMs - P95_LATENCY_THRESHOLD_MS) / 40);
  const licenseBonus = commercialLicensePermitted ? 10 : 0;
  const sovereignBonus = sovereignOfflineReady ? 5 : 0;
  return Number(Math.min(100, Math.max(0, accuracyScore + latencyScore + licenseBonus + sovereignBonus)).toFixed(2));
}

export class OpenWeightModelService {
  private readonly db: DatabaseSync;
  private readonly repo: OpenWeightModelRepository;
  private readonly signingSecret: string;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly spans: OtelSpanRingBuffer;

  constructor(
    db: DatabaseSync,
    opts?: {
      env?: Record<string, string | undefined>;
      rateLimitCapacity?: number;
      rateLimitRefillPerSec?: number;
    },
  ) {
    this.db = db;
    this.repo = new OpenWeightModelRepository(db);
    this.signingSecret = getValidatedSigningSecret(
      "ADVANCE_GROK_SIGNING_SECRET",
      opts?.env ?? process.env,
    );
    this.limiter = new TenantTokenBucketLimiter(
      opts?.rateLimitCapacity ?? 30,
      opts?.rateLimitRefillPerSec ?? 10,
    );
    this.breaker = new SlidingWindowCircuitBreaker(5, 30_000);
    this.spans = new OtelSpanRingBuffer(128);
  }

  private signReceipt(tenantId: string, modelId: string, quantization: QuantizationTier): string {
    return hmacSha256Hex(
      this.signingSecret,
      canonicalJson({ featureId: F79_FEATURE_ID, tenantId, modelId, quantization }),
    );
  }

  verifyReceipt(
    tenantId: string,
    modelId: string,
    quantization: QuantizationTier,
    providedHmac: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.signingSecret,
      canonicalJson({ featureId: F79_FEATURE_ID, tenantId, modelId, quantization }),
      providedHmac,
    );
  }

  evaluateModel(
    tenantId: string,
    input: CreateOpenWeightModelInput,
  ): OpenWeightModelOutcome | OpenWeightModelErrorOutcome {
    const startMs = performance.now();

    if (!evaluateBatch16FeatureFlag("r15.f79.open_weight_gui_models")) {
      return { status: 503, error: "FEATURE_FLAG_DISABLED" };
    }

    if (!this.limiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    if (!this.breaker.allowRequest()) {
      return {
        status: 503,
        error: "CIRCUIT_BREAKER_OPEN",
        ses2: buildSes2ErrorEnvelope(
          "CIRCUIT_BREAKER_OPEN",
          "Open-weight GUI grounding evaluator temporarily unavailable",
          { retryable: true },
        ),
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return { status: 409, error: "IDEMPOTENCY_KEY_CONFLICT" };
      }
      return {
        status: 200,
        replayed: true,
        record: existing,
        event: buildCloudEvent(
          "ai.advancegrok.open_weight_models.replayed",
          `/advance-grok/${F79_FEATURE_ID.toLowerCase()}`,
          tenantId,
          {
            id: existing.id,
            modelId: existing.modelId,
            quantization: existing.quantization,
            status: existing.status,
          },
        ),
      };
    }

    const commercialLicensePermitted = PERMISSIVE_COMMERCIAL_LICENSES.has(input.licenseSpdx);
    const groundingMeetsThreshold = input.groundingAccuracyPct >= GROUNDING_ACCURACY_THRESHOLD_PCT;
    const latencyMeetsThreshold = input.p95LatencyMs <= P95_LATENCY_THRESHOLD_MS;
    const recommendedQuantization = recommendQuantizationTier(
      input.vramGb,
      input.groundingAccuracyPct,
      input.p95LatencyMs,
    );
    const readinessScore = computeReadinessScore(
      input.groundingAccuracyPct,
      input.p95LatencyMs,
      commercialLicensePermitted,
      input.sovereignOfflineReady,
    );

    const rejectionReasons: string[] = [];
    if (!commercialLicensePermitted) {
      rejectionReasons.push(`non_permissive_license:${input.licenseSpdx}`);
    }
    if (!groundingMeetsThreshold) {
      rejectionReasons.push(
        `grounding_accuracy_below_threshold:${input.groundingAccuracyPct}<${GROUNDING_ACCURACY_THRESHOLD_PCT}`,
      );
    }
    if (!latencyMeetsThreshold) {
      rejectionReasons.push(
        `p95_latency_above_threshold:${input.p95LatencyMs}>${P95_LATENCY_THRESHOLD_MS}`,
      );
    }

    const status = rejectionReasons.length === 0 ? "approved" : "rejected";
    const id = `owm79_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const benchmarkReceiptHmac = this.signReceipt(tenantId, input.modelId, input.quantization);
    const evalLatencyMs = Number((performance.now() - startMs).toFixed(2));

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F79_FEATURE_ID,
      modelId: input.modelId,
      licenseSpdx: input.licenseSpdx,
      commercialLicensePermitted,
      quantization: input.quantization,
      recommendedQuantization,
      groundingAccuracyPct: input.groundingAccuracyPct,
      groundingThresholdPct: GROUNDING_ACCURACY_THRESHOLD_PCT,
      groundingMeetsThreshold,
      p95LatencyMs: input.p95LatencyMs,
      latencyThresholdMs: P95_LATENCY_THRESHOLD_MS,
      latencyMeetsThreshold,
      vramGb: input.vramGb,
      sovereignOfflineReady: input.sovereignOfflineReady,
      readinessScore,
      rejectionReasons,
      evalLatencyMs,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      modelId: input.modelId,
      quantization: input.quantization,
      groundingAccuracyPct: input.groundingAccuracyPct,
      p95LatencyMs: input.p95LatencyMs,
      status,
      payloadHash,
      createdAt: now,
    });

    const record: OpenWeightModelRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      modelId: input.modelId,
      quantization: input.quantization,
      groundingAccuracyPct: input.groundingAccuracyPct,
      p95LatencyMs: input.p95LatencyMs,
      benchmarkReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F79_FEATURE_ID,
      operation: "evaluate_open_weight_model",
      units: 1,
      latencyMs: evalLatencyMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f79.evaluate_open_weight_model",
      tenantId,
      durationMs: evalLatencyMs,
      status: "ok",
      attributes: {
        modelId: input.modelId,
        quantization: input.quantization,
        licenseSpdx: input.licenseSpdx,
        groundingAccuracyPct: input.groundingAccuracyPct,
        p95LatencyMs: input.p95LatencyMs,
        status,
      },
      timestamp: now,
    });

    const event = buildCloudEvent(
      "ai.advancegrok.open_weight_models.evaluated",
      `/advance-grok/${F79_FEATURE_ID.toLowerCase()}`,
      tenantId,
      {
        id: record.id,
        modelId: record.modelId,
        quantization: record.quantization,
        groundingAccuracyPct: record.groundingAccuracyPct,
        p95LatencyMs: record.p95LatencyMs,
        commercialLicensePermitted,
        recommendedQuantization,
        status,
      },
    );

    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): OpenWeightModelRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(tenantId: string, limit = 20, cursor?: string) {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    notes?: string,
  ): { record: OpenWeightModelRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    const updatedResult: Record<string, unknown> = {
      ...existing.result,
      ...(notes !== undefined ? { notes } : {}),
    };
    const updated = this.repo.updateStatusWithVersion(
      tenantId,
      id,
      expectedVersion,
      status,
      updatedResult,
      new Date().toISOString(),
    );
    if (!updated) return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    return { record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): {
    valid: boolean;
    checkedCount: number;
    brokenAtId: string | null;
  } {
    const rows = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
      }
      const recomputed = computeAuditChecksum(row.prevChecksum, {
        id: row.id,
        tenantId: row.tenantId,
        modelId: row.modelId,
        quantization: row.quantization,
        groundingAccuracyPct: row.groundingAccuracyPct,
        p95LatencyMs: row.p95LatencyMs,
        status: row.status,
        payloadHash: row.payloadHash,
        createdAt: row.createdAt,
      });
      if (recomputed !== row.auditChecksum) {
        return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, checkedCount: rows.length, brokenAtId: null };
  }

  getHealth() {
    return {
      featureId: F79_FEATURE_ID,
      status: "healthy",
      circuitBreakerState: this.breaker.getState(),
      recentSpans: this.spans.snapshot(5),
    };
  }

  getTenantUsage(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F79_FEATURE_ID);
  }
}
