import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch12-runtime.ts";
import { CrossBrowserQaMatrixRepository } from "./cross_browser_visual_qa_matrix_adapter.ts";
import {
  F56_CONTRACT,
  F56_EVENT_TYPE,
  F56_FEATURE_ID,
  type CreateCrossBrowserQaMatrixInput,
  type CrossBrowserQaMatrixRecord,
} from "./cross_browser_visual_qa_matrix_schema.ts";

export class CrossBrowserQaMatrixService {
  private readonly db: DatabaseSync;
  private readonly repo: CrossBrowserQaMatrixRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new CrossBrowserQaMatrixRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signReceipt(tenantId: string, targetUrl: string, fontLockHash: string): string {
    return hmacSha256Hex(this.getSigningSecret(), `${tenantId}:${targetUrl}:${fontLockHash}`);
  }

  verifyReceipt(
    tenantId: string,
    targetUrl: string,
    fontLockHash: string,
    receiptHex: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${targetUrl}:${fontLockHash}`,
      receiptHex,
    );
  }

  runMatrix(
    tenantId: string,
    input: CreateCrossBrowserQaMatrixInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: CrossBrowserQaMatrixRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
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
        event: buildCloudEvent(F56_EVENT_TYPE, `/tenants/${tenantId}/${F56_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    // Deterministic font container check: all engines in a matrix must share identical fontBundleDigest
    const uniqueFontDigests = new Set(input.engines.map((e) => e.fontBundleDigest));
    if (uniqueFontDigests.size > 1) {
      return { status: 400, error: "FONT_CONTAINER_MISMATCH" };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "QA_MATRIX_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope(
          "CIRCUIT_OPEN",
          "Cross-browser visual QA matrix circuit breaker is open",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "EPHEMERAL_RUNNER_UNAVAILABLE",
        ses2: buildSes2ErrorEnvelope(
          "UPSTREAM_ERROR",
          "Simulated Playwright ephemeral runner pool failure",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    this.circuitBreaker.recordSuccess();

    // Parallel execution across Chromium, WebKit, Firefox: wall-clock is max(durationMs)
    const totalDurationMs = Math.max(...input.engines.map((e) => e.durationMs));
    const matrixSlaMet = totalDurationMs < F56_CONTRACT.maxMatrixDurationMs;
    const triaged = input.engines.map((e) => {
      const ssimFailed = e.ssimScore < F56_CONTRACT.minSsimPassThreshold;
      const clsFailed = e.layoutShiftCls > 0.1;
      const regression = ssimFailed || clsFailed;
      const severity =
        e.ssimScore < 0.85 || e.layoutShiftCls > 0.25
          ? "critical"
          : regression
            ? "high"
            : "none";
      return {
        engine: e.engine,
        ephemeralRunnerId: e.ephemeralRunnerId,
        durationMs: e.durationMs,
        ssimScore: e.ssimScore,
        layoutShiftCls: e.layoutShiftCls,
        regression,
        severity,
      };
    });
    const regressionsFound = triaged.filter((t) => t.regression).length;
    const fontLockHash = sha256Hex(
      `${input.containerImageDigest}:${input.engines[0].fontBundleDigest}`,
    );
    const status =
      regressionsFound > 0
        ? "regression_detected"
        : !matrixSlaMet
          ? "sla_breached"
          : "passed";
    const matrixReceiptHmac = this.signReceipt(tenantId, input.targetUrl, fontLockHash);
    const durationMs = Math.max(0.1, Number((performance.now() - startMs).toFixed(2)));
    const now = new Date().toISOString();
    const id = `f56-${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: CrossBrowserQaMatrixRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      targetUrl: input.targetUrl,
      enginesCount: input.engines.length,
      totalDurationMs,
      regressionsFound,
      fontLockHash,
      matrixReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        containerImageDigest: input.containerImageDigest,
        matrixSlaMet,
        maxMatrixDurationMs: F56_CONTRACT.maxMatrixDurationMs,
        triagedEngines: triaged,
        initialStatus: status,
      },
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: !matrixSlaMet,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F56_FEATURE_ID,
      operation: "r15.f56.qa_matrix.run",
      units: 1,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F56_FEATURE_ID,
      operation: "r15.f56.qa_matrix.run",
      tenantId,
      status: "ok",
      durationMs,
      attributes: {
        enginesCount: input.engines.length,
        totalDurationMs,
        regressionsFound,
      },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F56_EVENT_TYPE, `/tenants/${tenantId}/${F56_FEATURE_ID}`, tenantId, {
        id,
        targetUrl: input.targetUrl,
        regressionsFound,
        status,
      }),
    };
  }

  getById(tenantId: string, id: string): CrossBrowserQaMatrixRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: CrossBrowserQaMatrixRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    triageNotes?: string,
  ): { record: CrossBrowserQaMatrixRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = {
      ...existing.result,
      ...(triageNotes !== undefined ? { triageNotes } : {}),
    };
    const updated = this.repo.updateStatusWithVersion(
      tenantId,
      id,
      expectedVersion,
      status,
      nextResult,
      new Date().toISOString(),
    );
    if (!updated) return { status: 409, error: "VERSION_CONFLICT" };
    return { record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenAtId: string | null } {
    const rows = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      const initialStatus =
        typeof row.result.initialStatus === "string" ? row.result.initialStatus : row.status;
      const recomputed = computeAuditChecksum(
        expectedPrev,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        initialStatus,
      );
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length, brokenAtId: null };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F56_FEATURE_ID,
      status: "ok",
      maxMatrixDurationMs: F56_CONTRACT.maxMatrixDurationMs,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
