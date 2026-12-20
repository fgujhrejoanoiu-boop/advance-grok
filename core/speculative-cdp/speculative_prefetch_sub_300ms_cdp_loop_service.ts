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
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch12-runtime.ts";
import {
  LocalSpeculativeCdpAdapter,
  type SpeculativeCdpExecutorAdapter,
} from "./speculative_prefetch_sub_300ms_cdp_loop_adapter.ts";
import {
  CreateSpeculativeCdpLoopSchema,
  F57_API_BASE,
  F57_EVENT_TYPE,
  F57_FEATURE_ID,
  F57_SLA_MEDIAN_MS,
  F57_TABLE_NAME,
  UpdateSpeculativeCdpLoopSchema,
  VerifyLoopReceiptSchema,
  type SpeculativeCdpExecutionResult,
  type SpeculativeCdpLoopRecord,
  type SpeculativeCdpLoopRow,
  type SpeculativeCdpLoopStatus,
} from "./speculative_prefetch_sub_300ms_cdp_loop_schema.ts";

export interface SpeculativeCdpLoopServiceOptions {
  db: DatabaseSync;
  adapter?: SpeculativeCdpExecutorAdapter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  rateLimiter?: TenantTokenBucketLimiter;
  spanBuffer?: OtelSpanRingBuffer;
  env?: Record<string, string | undefined>;
}

export type ServiceOutcome<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: Ses2ErrorEnvelope };

export interface ExecuteLoopResponse {
  replayed: boolean;
  record: SpeculativeCdpLoopRecord;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export interface AuditChainReport {
  tenantId: string;
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  reason: string | null;
}

export interface ReceiptVerifyResponse {
  valid: boolean;
  loopId: string;
  sessionId: string;
}

export interface TelemetrySnapshot {
  featureId: string;
  tableName: string;
  slaMedianMs: number;
  spans: OtelSpanRecord[];
}

function buildReceiptSigningPayload(
  loopId: string,
  sessionId: string,
  payloadHash: string,
  medianStepMs: number,
  domMismatchRolledBack: boolean,
): string {
  return canonicalJson({
    loopId,
    sessionId,
    payloadHash,
    medianStepMs: Number(medianStepMs.toFixed(3)),
    domMismatchRolledBack,
  });
}

function rowToRecord(row: SpeculativeCdpLoopRow): SpeculativeCdpLoopRecord {
  const result = JSON.parse(row.result_json) as SpeculativeCdpExecutionResult;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    sessionId: row.session_id,
    batchSize: row.batch_size,
    medianStepMs: row.median_step_ms,
    medianSlaMet: row.median_step_ms < F57_SLA_MEDIAN_MS,
    domMismatchRolledBack: row.dom_mismatch_rolled_back === 1,
    loopReceiptHmac: row.loop_receipt_hmac,
    status: row.status as SpeculativeCdpLoopStatus,
    version: row.version,
    result,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SpeculativeCdpLoopService {
  private readonly db: DatabaseSync;
  private readonly adapter: SpeculativeCdpExecutorAdapter;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(options: SpeculativeCdpLoopServiceOptions) {
    this.db = options.db;
    this.adapter = options.adapter ?? new LocalSpeculativeCdpAdapter();
    this.circuitBreaker = options.circuitBreaker ?? new SlidingWindowCircuitBreaker();
    this.rateLimiter = options.rateLimiter ?? new TenantTokenBucketLimiter();
    this.spanBuffer = options.spanBuffer ?? new OtelSpanRingBuffer();
    this.env = options.env ?? process.env;
  }

  private signingSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  private signReceipt(
    loopId: string,
    sessionId: string,
    payloadHash: string,
    medianStepMs: number,
    domMismatchRolledBack: boolean,
  ): string {
    const signingPayload = buildReceiptSigningPayload(
      loopId,
      sessionId,
      payloadHash,
      medianStepMs,
      domMismatchRolledBack,
    );
    return hmacSha256Hex(signingPayload, this.signingSecret());
  }

  private getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM ${F57_TABLE_NAME}
         WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  async executeLoop(
    tenantId: string,
    rawInput: unknown,
  ): Promise<ServiceOutcome<ExecuteLoopResponse>> {
    const startMs = performance.now();

    if (!this.rateLimiter.consume(tenantId).allowed) {
      return {
        ok: false,
        status: 429,
        error: buildSes2ErrorEnvelope(
          "RATE_LIMIT_EXCEEDED",
          "Tenant rate limit exceeded for speculative CDP loop.",
          { retryable: true, degradedFallbackUsed: false },
        ),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        ok: false,
        status: 503,
        error: buildSes2ErrorEnvelope(
          "CIRCUIT_BREAKER_OPEN",
          "Speculative CDP executor circuit breaker is open.",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    const parsed = CreateSpeculativeCdpLoopSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: buildSes2ErrorEnvelope(
          "INVALID_REQUEST",
          parsed.error.issues.map((issue) => issue.message).join("; "),
          { retryable: false, degradedFallbackUsed: false },
        ),
      };
    }

    const input = parsed.data;
    const idempotencyKey = input.idempotencyKey ?? `idem_${randomUUID()}`;
    const payloadJson = canonicalJson(input);
    const payloadHash = sha256Hex(payloadJson);

    const existing = this.db
      .prepare(
        `SELECT * FROM ${F57_TABLE_NAME}
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as unknown as SpeculativeCdpLoopRow | undefined;

    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          error: buildSes2ErrorEnvelope(
            "IDEMPOTENCY_CONFLICT",
            "Idempotency key already used with a different payload hash.",
            { retryable: false, degradedFallbackUsed: false },
          ),
        };
      }
      const record = rowToRecord(existing);
      const event = buildCloudEvent(F57_EVENT_TYPE, F57_API_BASE, tenantId, {
        loopId: record.id,
        sessionId: record.sessionId,
        replayed: true,
        status: record.status,
      });
      return { ok: true, status: 200, data: { replayed: true, record, event } };
    }

    let result: SpeculativeCdpExecutionResult;
    try {
      result = await this.adapter.executeBatch(input);
      this.circuitBreaker.recordSuccess();
    } catch (err) {
      this.circuitBreaker.recordFailure();
      const message = err instanceof Error ? err.message : "Adapter execution failed.";
      return {
        ok: false,
        status: 503,
        error: buildSes2ErrorEnvelope("EXECUTOR_UNAVAILABLE", message, {
          retryable: true,
          degradedFallbackUsed: true,
        }),
      };
    }

    const id = `f57_${randomUUID()}`;
    const now = new Date().toISOString();
    const prevChecksum = this.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      idempotencyKey,
      payloadHash,
      result.status,
    );
    const loopReceiptHmac = this.signReceipt(
      id,
      result.sessionId,
      payloadHash,
      result.medianStepMs,
      result.domMismatchRolledBack,
    );

    this.db
      .prepare(
        `INSERT INTO ${F57_TABLE_NAME} (
          id, tenant_id, idempotency_key, payload_hash, session_id, batch_size,
          median_step_ms, dom_mismatch_rolled_back, loop_receipt_hmac, status,
          version, payload_json, result_json, prev_checksum, audit_checksum,
          degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        tenantId,
        idempotencyKey,
        payloadHash,
        result.sessionId,
        result.batchSize,
        result.medianStepMs,
        result.domMismatchRolledBack ? 1 : 0,
        loopReceiptHmac,
        result.status,
        payloadJson,
        JSON.stringify(result),
        prevChecksum,
        auditChecksum,
        result.degradedFallbackUsed ? 1 : 0,
        now,
        now,
      );

    const inserted = this.db
      .prepare(`SELECT * FROM ${F57_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as SpeculativeCdpLoopRow | undefined;

    if (!inserted) {
      return {
        ok: false,
        status: 500,
        error: buildSes2ErrorEnvelope("PERSISTENCE_ERROR", "Failed to load persisted loop row.", {
          retryable: true,
          degradedFallbackUsed: false,
        }),
      };
    }

    const latencyMs = Math.max(0.1, Number((performance.now() - startMs).toFixed(3)));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F57_FEATURE_ID,
      operation: "execute_loop",
      units: 1,
      latencyMs,
    });
    this.spanBuffer.record({
      featureId: F57_FEATURE_ID,
      operation: "execute_loop",
      tenantId,
      status: "ok",
      durationMs: latencyMs,
      attributes: {
        loopId: id,
        sessionId: result.sessionId,
        batchSize: result.batchSize,
        medianStepMs: result.medianStepMs,
        domMismatchRolledBack: result.domMismatchRolledBack,
      },
    });

    const record = rowToRecord(inserted);
    const event = buildCloudEvent(F57_EVENT_TYPE, F57_API_BASE, tenantId, {
      loopId: record.id,
      sessionId: record.sessionId,
      batchSize: record.batchSize,
      medianStepMs: record.medianStepMs,
      medianSlaMet: record.medianSlaMet,
      domMismatchRolledBack: record.domMismatchRolledBack,
      status: record.status,
    });

    return { ok: true, status: 201, data: { replayed: false, record, event } };
  }

  getLoop(tenantId: string, loopId: string): ServiceOutcome<SpeculativeCdpLoopRecord> {
    const row = this.db
      .prepare(`SELECT * FROM ${F57_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(loopId, tenantId) as unknown as SpeculativeCdpLoopRow | undefined;

    if (!row) {
      return {
        ok: false,
        status: 404,
        error: buildSes2ErrorEnvelope("NOT_FOUND", "Speculative CDP loop not found.", {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      };
    }

    return { ok: true, status: 200, data: rowToRecord(row) };
  }

  listLoops(tenantId: string, limit = 50): ServiceOutcome<{ items: SpeculativeCdpLoopRecord[] }> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM ${F57_TABLE_NAME}
         WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as SpeculativeCdpLoopRow[];

    return { ok: true, status: 200, data: { items: rows.map(rowToRecord) } };
  }

  updateLoop(
    tenantId: string,
    loopId: string,
    rawInput: unknown,
  ): ServiceOutcome<SpeculativeCdpLoopRecord> {
    const parsed = UpdateSpeculativeCdpLoopSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: buildSes2ErrorEnvelope(
          "INVALID_REQUEST",
          parsed.error.issues.map((issue) => issue.message).join("; "),
          { retryable: false, degradedFallbackUsed: false },
        ),
      };
    }

    const existing = this.db
      .prepare(`SELECT * FROM ${F57_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(loopId, tenantId) as unknown as SpeculativeCdpLoopRow | undefined;

    if (!existing) {
      return {
        ok: false,
        status: 404,
        error: buildSes2ErrorEnvelope("NOT_FOUND", "Speculative CDP loop not found.", {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      };
    }

    const patch = parsed.data;
    if (existing.version !== patch.version) {
      return {
        ok: false,
        status: 409,
        error: buildSes2ErrorEnvelope(
          "OPTIMISTIC_LOCK_CONFLICT",
          `Version mismatch: expected ${existing.version}, received ${patch.version}.`,
          { retryable: true, degradedFallbackUsed: false },
        ),
      };
    }

    const currentResult = JSON.parse(existing.result_json) as SpeculativeCdpExecutionResult;
    const nextStatus = patch.status ?? (existing.status as SpeculativeCdpLoopStatus);
    const nextExpected = patch.expectedDomHash ?? currentResult.expectedDomHash;
    const nextObserved = patch.observedDomHash ?? currentResult.observedDomHash;
    const nextNotes = patch.notes ?? currentResult.notes;
    const nextResult: SpeculativeCdpExecutionResult = {
      sessionId: currentResult.sessionId,
      batchSize: currentResult.batchSize,
      executedCount: currentResult.executedCount,
      rolledBackCount: currentResult.rolledBackCount,
      abortedCount: currentResult.abortedCount,
      prefetchedCount: currentResult.prefetchedCount,
      expectedDomHash: nextExpected,
      observedDomHash: nextObserved,
      domMismatchRolledBack: currentResult.domMismatchRolledBack,
      mismatchStepId: currentResult.mismatchStepId,
      medianStepMs: currentResult.medianStepMs,
      medianSlaMet: currentResult.medianSlaMet,
      status: nextStatus,
      degradedFallbackUsed: currentResult.degradedFallbackUsed,
      steps: currentResult.steps,
      notes: nextNotes,
    };

    const nextAuditChecksum = computeAuditChecksum(
      existing.prev_checksum,
      existing.tenant_id,
      existing.idempotency_key,
      existing.payload_hash,
      nextStatus,
    );
    const nextReceiptHmac = this.signReceipt(
      existing.id,
      existing.session_id,
      existing.payload_hash,
      existing.median_step_ms,
      existing.dom_mismatch_rolled_back === 1,
    );
    const updatedAt = new Date().toISOString();

    const updateResult = this.db
      .prepare(
        `UPDATE ${F57_TABLE_NAME}
         SET status = ?, result_json = ?, audit_checksum = ?, loop_receipt_hmac = ?,
             version = version + 1, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        nextStatus,
        JSON.stringify(nextResult),
        nextAuditChecksum,
        nextReceiptHmac,
        updatedAt,
        loopId,
        tenantId,
        patch.version,
      );

    if (Number(updateResult.changes) === 0) {
      return {
        ok: false,
        status: 409,
        error: buildSes2ErrorEnvelope(
          "OPTIMISTIC_LOCK_CONFLICT",
          "Concurrent modification detected during update.",
          { retryable: true, degradedFallbackUsed: false },
        ),
      };
    }

    const updated = this.db
      .prepare(`SELECT * FROM ${F57_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(loopId, tenantId) as unknown as SpeculativeCdpLoopRow | undefined;

    if (!updated) {
      return {
        ok: false,
        status: 404,
        error: buildSes2ErrorEnvelope("NOT_FOUND", "Updated loop row not found.", {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      };
    }

    return { ok: true, status: 200, data: rowToRecord(updated) };
  }

  verifyReceipt(tenantId: string, rawInput: unknown): ServiceOutcome<ReceiptVerifyResponse> {
    const parsed = VerifyLoopReceiptSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: buildSes2ErrorEnvelope(
          "INVALID_REQUEST",
          parsed.error.issues.map((issue) => issue.message).join("; "),
          { retryable: false, degradedFallbackUsed: false },
        ),
      };
    }

    const input = parsed.data;
    const row = this.db
      .prepare(`SELECT id, tenant_id FROM ${F57_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(input.loopId, tenantId) as unknown as { id: string; tenant_id: string } | undefined;

    if (!row) {
      return {
        ok: false,
        status: 404,
        error: buildSes2ErrorEnvelope("NOT_FOUND", "Speculative CDP loop not found.", {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      };
    }

    const signingPayload = buildReceiptSigningPayload(
      input.loopId,
      input.sessionId,
      input.payloadHash,
      input.medianStepMs,
      input.domMismatchRolledBack,
    );
    const valid = verifyHmacSha256Hex(signingPayload, this.signingSecret(), input.receiptHmac);

    if (!valid) {
      return {
        ok: false,
        status: 401,
        error: buildSes2ErrorEnvelope(
          "INVALID_RECEIPT_HMAC",
          "HMAC-SHA256 receipt verification failed.",
          { retryable: false, degradedFallbackUsed: false },
        ),
      };
    }

    return {
      ok: true,
      status: 200,
      data: {
        valid: true,
        loopId: input.loopId,
        sessionId: input.sessionId,
      },
    };
  }

  verifyAuditChain(tenantId: string): AuditChainReport {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${F57_TABLE_NAME}
         WHERE tenant_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(tenantId) as unknown as SpeculativeCdpLoopRow[];

    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          tenantId,
          valid: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          reason: "PREV_CHECKSUM_MISMATCH",
        };
      }
      const recomputed = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (row.audit_checksum !== recomputed) {
        return {
          tenantId,
          valid: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          reason: "AUDIT_CHECKSUM_TAMPERED",
        };
      }
      expectedPrev = row.audit_checksum;
    }

    return {
      tenantId,
      valid: true,
      checkedCount: rows.length,
      brokenAtId: null,
      reason: null,
    };
  }

  getObservabilitySnapshot(): TelemetrySnapshot {
    return {
      featureId: F57_FEATURE_ID,
      tableName: F57_TABLE_NAME,
      slaMedianMs: F57_SLA_MEDIAN_MS,
      spans: this.spanBuffer.snapshot(5),
    };
  }
}
