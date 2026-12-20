import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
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
} from "../../server/prod/batch16-runtime.ts";
import { HarEvalHarnessRepository } from "./recorded_har_offline_agent_eval_harness_adapter.ts";
import {
  F77_FEATURE_ID,
  F77_MAX_SUITE_DURATION_SECONDS,
  type CreateHarEvalInput,
  type HarEvalHarnessRecord,
  type UpdateHarEvalInput,
  type VerifyHarEvalReceiptInput,
} from "./recorded_har_offline_agent_eval_harness_schema.ts";

export interface HarEvalHarnessServiceOptions {
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

export type HarEvalResult =
  | {
      status: 200 | 201;
      replayed: boolean;
      record: HarEvalHarnessRecord;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | { status: 400 | 409 | 429 | 503; error: Record<string, unknown> };

export class HarEvalHarnessService {
  private readonly db: DatabaseSync;
  private readonly repo: HarEvalHarnessRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly spans: OtelSpanRingBuffer;

  constructor(db: DatabaseSync, opts?: HarEvalHarnessServiceOptions) {
    this.db = db;
    this.repo = new HarEvalHarnessRepository(db);
    this.env = opts?.env ?? process.env;
    this.limiter = new TenantTokenBucketLimiter(opts?.rateLimitCapacity ?? 40, 1);
    this.breaker = new SlidingWindowCircuitBreaker(5, 30_000, 10_000);
    this.spans = new OtelSpanRingBuffer(64);
  }

  private signingSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  private signReceipt(tenantId: string, suiteName: string, frozenClockIso: string): string {
    return hmacSha256Hex(
      this.signingSecret(),
      `${F77_FEATURE_ID}|${tenantId}|${suiteName}|${frozenClockIso}`,
    );
  }

  runOfflineEval(tenantId: string, input: CreateHarEvalInput): HarEvalResult {
    const startMs = performance.now();

    if (!this.limiter.consume(tenantId).allowed) {
      return {
        status: 429,
        error: {
          code: "RATE_LIMITED",
          message: "Tenant token bucket exhausted for HAR eval harness",
          retryAfterSeconds: 1,
        },
      };
    }

    if (input.passedTasks > input.taskCount) {
      return {
        status: 400,
        error: {
          code: "INVALID_TASK_COUNT",
          message: "passedTasks cannot exceed taskCount",
        },
      };
    }

    if (input.simulateProxyDegraded || !this.breaker.allowRequest()) {
      this.breaker.recordFailure();
      return {
        status: 503,
        error: buildSes2ErrorEnvelope(
          "OWN-F77-HAR-PROXY-DEGRADED",
          "Deterministic HAR replay proxy unavailable",
          { retryable: true, degradedFallbackUsed: true },
        ) as unknown as Record<string, unknown>,
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          status: 409,
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key reused with different HAR eval payload",
          },
        };
      }
      return {
        status: 200,
        replayed: true,
        record: existing,
        event: buildCloudEvent(
          "ai.advancegrok.har_eval.replayed",
          `/advance-grok/${F77_FEATURE_ID.toLowerCase()}`,
          tenantId,
          { id: existing.id, suiteName: existing.suiteName, passRatePct: existing.passRatePct },
        ),
      };
    }

    const passRatePct = Number(((input.passedTasks / input.taskCount) * 100).toFixed(2));
    const within5MinSla = input.durationSeconds <= F77_MAX_SUITE_DURATION_SECONDS;
    const status = passRatePct >= 90 && within5MinSla ? "passed" : "failed";
    const evalReceiptHmac = this.signReceipt(tenantId, input.suiteName, input.frozenClockIso);
    const now = new Date().toISOString();
    const id = `ev77_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F77_FEATURE_ID,
      suiteName: input.suiteName,
      promptModelTag: input.promptModelTag,
      taskCount: input.taskCount,
      passedTasks: input.passedTasks,
      passRatePct,
      durationSeconds: input.durationSeconds,
      within5MinOfflineSla: within5MinSla,
      frozenClockShimActive: true,
      frozenClockIso: input.frozenClockIso,
      scrubbedHeaders: input.harHeadersToScrub.map((h) => h.toLowerCase()),
      deterministicReproducible: true,
      evalReceiptHmac,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      suiteName: input.suiteName,
      taskCount: input.taskCount,
      passRatePct,
      frozenClockIso: input.frozenClockIso,
      payloadHash,
      createdAt: now,
    });

    const record: HarEvalHarnessRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      suiteName: input.suiteName,
      taskCount: input.taskCount,
      passRatePct,
      durationSeconds: input.durationSeconds,
      frozenClockIso: input.frozenClockIso,
      evalReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: !within5MinSla,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    const latencyMs = Number((performance.now() - startMs).toFixed(2));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F77_FEATURE_ID,
      operation: "run_offline_har_eval",
      units: input.taskCount,
      latencyMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f77.run_offline_har_eval",
      tenantId,
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        suiteName: input.suiteName,
        taskCount: input.taskCount,
        passRatePct,
        within5MinSla,
      },
      timestamp: now,
    });

    const event = buildCloudEvent(
      "ai.advancegrok.har_eval.completed",
      `/advance-grok/${F77_FEATURE_ID.toLowerCase()}`,
      tenantId,
      {
        id: record.id,
        suiteName: record.suiteName,
        passRatePct: record.passRatePct,
        within5MinSla,
        status: record.status,
      },
    );

    return { status: 201, replayed: false, record, event };
  }

  verifyReceipt(tenantId: string, input: VerifyHarEvalReceiptInput): boolean {
    return verifyHmacSha256Hex(
      this.signingSecret(),
      `${F77_FEATURE_ID}|${tenantId}|${input.suiteName}|${input.frozenClockIso}`,
      input.evalReceiptHmac,
    );
  }

  getById(tenantId: string, id: string): HarEvalHarnessRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(tenantId: string, limit = 20, cursor?: string) {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    input: UpdateHarEvalInput,
  ):
    | { status: 200; record: HarEvalHarnessRecord }
    | { status: 404 | 409; error: Record<string, unknown> } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { status: 404, error: { code: "NOT_FOUND", message: "HAR eval record not found" } };
    }
    const updated = this.repo.updateWithOptimisticLock(tenantId, id, input.expectedVersion, {
      status: input.status,
      result: { ...existing.result, notes: input.notes ?? null },
      updatedAt: new Date().toISOString(),
    });
    if (!updated) {
      return {
        status: 409,
        error: {
          code: "OPTIMISTIC_LOCK_CONFLICT",
          message: `Version mismatch; current version is ${existing.version}`,
        },
      };
    }
    return { status: 200, record: updated };
  }

  deleteRecord(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenId: string | null } {
    const rows = this.repo.listAllChronological(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, count: rows.length, brokenId: row.id };
      }
      const recomputed = computeAuditChecksum(row.prevChecksum, {
        id: row.id,
        tenantId: row.tenantId,
        suiteName: row.suiteName,
        taskCount: row.taskCount,
        passRatePct: row.passRatePct,
        frozenClockIso: row.frozenClockIso,
        payloadHash: row.payloadHash,
        createdAt: row.createdAt,
      });
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length, brokenId: null };
  }

  health(tenantId: string): Record<string, unknown> {
    return {
      featureId: F77_FEATURE_ID,
      status: "ok",
      usageTotal: getTenantUsageTotal(this.db, tenantId, F77_FEATURE_ID),
      recentSpans: this.spans.snapshot(5),
    };
  }
}
