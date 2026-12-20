import { randomUUID } from "node:crypto";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  computeAuditChecksum,
  getValidatedSigningSecret,
  openBatch12Db,
  recordImmutableUsage,
  type CloudEventEnvelope,
} from "../../server/prod/batch12-runtime.ts";
import {
  buildSanitizedPayload,
  computeMfaReceiptHmac,
  computePayloadHash,
  executeHardwareMfaBroker,
  verifyHmacHexConstantTime,
} from "./hardware_delegated_2fa_totp_passkey_broker_adapter.ts";
import {
  F58_API_BASE,
  F58_EVENT_TYPE,
  F58_FEATURE_ID,
  F58_TABLE_NAME,
  isBrokerStatus,
  isMfaMethod,
  type AuditVerificationResult,
  type BrokerExecutionResult,
  type BrokerStatus,
  type HardwareMfaBrokerPatchRequest,
  type HardwareMfaBrokerRecord,
  type HardwareMfaBrokerRequest,
  type HardwareMfaBrokerRow,
  type ReceiptVerificationResult,
} from "./hardware_delegated_2fa_totp_passkey_broker_schema.ts";

export type Batch12Db = ReturnType<typeof openBatch12Db>;

export interface SpanRecord {
  featureId: string;
  operation: string;
  tenantId: string;
  status: string;
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
  recordedAt: string;
}

class LocalSpanBuffer {
  private readonly spans: SpanRecord[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries = 100) {
    this.maxEntries = maxEntries;
  }

  record(span: Omit<SpanRecord, "recordedAt">): void {
    this.spans.push({
      featureId: span.featureId,
      operation: span.operation,
      tenantId: span.tenantId,
      status: span.status,
      durationMs: span.durationMs,
      attributes: span.attributes,
      recordedAt: new Date().toISOString(),
    });
    if (this.spans.length > this.maxEntries) {
      this.spans.splice(0, this.spans.length - this.maxEntries);
    }
  }

  snapshot(limit = 5): SpanRecord[] {
    return this.spans.slice(Math.max(0, this.spans.length - limit));
  }
}

export class LocalCircuitBreaker {
  private failures = 0;
  private openUntilMs = 0;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(failureThreshold = 3, cooldownMs = 30_000) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
  }

  allowRequest(): boolean {
    if (this.openUntilMs > 0 && Date.now() >= this.openUntilMs) {
      this.openUntilMs = 0;
      this.failures = 0;
      return true;
    }
    return this.openUntilMs === 0;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openUntilMs = 0;
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.failures >= this.failureThreshold) {
      this.openUntilMs = Date.now() + this.cooldownMs;
    }
  }

  isOpen(): boolean {
    return !this.allowRequest();
  }
}

export class LocalRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; resetAtMs: number }>();
  private readonly maxPerWindow: number;
  private readonly windowMs: number;

  constructor(maxPerWindow = 60, windowMs = 60_000) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
  }

  consume(tenantId: string): { allowed: boolean; remaining: number; resetAtMs: number } {
    const now = Date.now();
    const existing = this.buckets.get(tenantId);
    if (!existing || now >= existing.resetAtMs) {
      const next = { tokens: Math.max(0, this.maxPerWindow - 1), resetAtMs: now + this.windowMs };
      this.buckets.set(tenantId, next);
      return { allowed: this.maxPerWindow > 0, remaining: next.tokens, resetAtMs: next.resetAtMs };
    }
    if (existing.tokens <= 0) {
      return { allowed: false, remaining: 0, resetAtMs: existing.resetAtMs };
    }
    existing.tokens -= 1;
    return { allowed: true, remaining: existing.tokens, resetAtMs: existing.resetAtMs };
  }
}

export interface ServiceResponse<T> {
  status: number;
  body: T;
  event?: CloudEventEnvelope<Record<string, unknown>>;
}

export interface HardwareMfaBrokerServiceOptions {
  db?: Batch12Db;
  env?: Record<string, string | undefined>;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
}

function mapRowToRecord(row: HardwareMfaBrokerRow): HardwareMfaBrokerRecord {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  const result = JSON.parse(row.result_json) as BrokerExecutionResult;
  const mfaMethod = isMfaMethod(row.mfa_method) ? row.mfa_method : "totp";
  const status: BrokerStatus = isBrokerStatus(row.status) ? row.status : "failed";
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    accountRef: row.account_ref,
    mfaMethod,
    seedCiphertextB64: row.seed_ciphertext_b64,
    hitlHandoffRequired: row.hitl_handoff_required === 1,
    mfaReceiptHmac: row.mfa_receipt_hmac,
    status,
    version: row.version,
    payload,
    result,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class HardwareMfaBrokerService {
  readonly db: Batch12Db;
  readonly env: Record<string, string | undefined>;
  readonly circuitBreaker: LocalCircuitBreaker;
  readonly rateLimiter: LocalRateLimiter;
  readonly spanBuffer: LocalSpanBuffer;

  constructor(options: HardwareMfaBrokerServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.db = options.db ?? openBatch12Db();
    this.circuitBreaker = new LocalCircuitBreaker(
      options.circuitFailureThreshold ?? 3,
      options.circuitCooldownMs ?? 30_000,
    );
    this.rateLimiter = new LocalRateLimiter(
      options.rateLimitMax ?? 60,
      options.rateLimitWindowMs ?? 60_000,
    );
    this.spanBuffer = new LocalSpanBuffer(100);
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  private getLastAuditChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM ${F58_TABLE_NAME} WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : "GENESIS";
  }

  createOrReplay(
    tenantId: string,
    request: HardwareMfaBrokerRequest,
  ): ServiceResponse<Record<string, unknown>> {
    const startMs = Date.now();

    if (!this.circuitBreaker.allowRequest()) {
      const envelope = buildSes2ErrorEnvelope(
        "CIRCUIT_OPEN",
        "Hardware MFA broker circuit breaker is open",
        { retryable: true, degradedFallbackUsed: true },
      );
      this.spanBuffer.record({
        featureId: F58_FEATURE_ID,
        operation: "create",
        tenantId,
        status: "error",
        durationMs: Date.now() - startMs,
        attributes: { code: "CIRCUIT_OPEN" },
      });
      return { status: 503, body: envelope as unknown as Record<string, unknown> };
    }

    const rate = this.rateLimiter.consume(tenantId);
    if (!rate.allowed) {
      const envelope = buildSes2ErrorEnvelope(
        "RATE_LIMITED",
        "Tenant rate limit exceeded for hardware MFA broker",
        { retryable: true, degradedFallbackUsed: true },
      );
      this.spanBuffer.record({
        featureId: F58_FEATURE_ID,
        operation: "create",
        tenantId,
        status: "error",
        durationMs: Date.now() - startMs,
        attributes: { code: "RATE_LIMITED" },
      });
      return { status: 429, body: envelope as unknown as Record<string, unknown> };
    }

    try {
      const sanitizedPayload = buildSanitizedPayload(request);
      const payloadHash = computePayloadHash(sanitizedPayload);

      const existingRow = this.db
        .prepare(
          `SELECT * FROM ${F58_TABLE_NAME} WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
        )
        .get(tenantId, request.idempotencyKey) as unknown as HardwareMfaBrokerRow | undefined;

      if (existingRow) {
        if (existingRow.payload_hash !== payloadHash) {
          const envelope = buildSes2ErrorEnvelope(
            "IDEMPOTENCY_CONFLICT",
            "Idempotency key already used with a different payload",
            { retryable: false, degradedFallbackUsed: false },
          );
          return { status: 409, body: envelope as unknown as Record<string, unknown> };
        }
        const replayed = mapRowToRecord(existingRow);
        this.circuitBreaker.recordSuccess();
        const durationMs = Date.now() - startMs;
        this.spanBuffer.record({
          featureId: F58_FEATURE_ID,
          operation: "create_replay",
          tenantId,
          status: "ok",
          durationMs,
          attributes: { idempotencyReplay: true, mfaMethod: replayed.mfaMethod },
        });
        return {
          status: 200,
          body: {
            replayed: true,
            record: replayed,
          },
        };
      }

      const signingSecret = this.getSigningSecret();
      const nowIso = new Date().toISOString();
      const execution = executeHardwareMfaBroker(tenantId, request, signingSecret, nowIso);
      const id = `f58_${randomUUID()}`;
      const prevChecksum = this.getLastAuditChecksum(tenantId);
      const auditChecksum = computeAuditChecksum(
        prevChecksum,
        tenantId,
        request.idempotencyKey,
        payloadHash,
        execution.status,
      );
      const version = 1;
      const mfaReceiptHmac = computeMfaReceiptHmac(signingSecret, {
        tenantId,
        recordId: id,
        accountRef: request.accountRef,
        mfaMethod: request.mfaMethod,
        status: execution.status,
        version,
        auditChecksum,
      });

      this.db
        .prepare(
          `INSERT INTO ${F58_TABLE_NAME} (
            id, tenant_id, idempotency_key, payload_hash, account_ref, mfa_method,
            seed_ciphertext_b64, hitl_handoff_required, mfa_receipt_hmac, status,
            version, payload_json, result_json, prev_checksum, audit_checksum,
            degraded_fallback_used, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          tenantId,
          request.idempotencyKey,
          payloadHash,
          request.accountRef,
          request.mfaMethod,
          execution.seedCiphertextB64,
          execution.hitlHandoffRequired ? 1 : 0,
          mfaReceiptHmac,
          execution.status,
          version,
          JSON.stringify(sanitizedPayload),
          JSON.stringify(execution.result),
          prevChecksum,
          auditChecksum,
          0,
          nowIso,
          nowIso,
        );

      const insertedRow = this.db
        .prepare(`SELECT * FROM ${F58_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
        .get(id, tenantId) as unknown as HardwareMfaBrokerRow | undefined;

      if (!insertedRow) {
        throw new Error("Failed to reload inserted hardware MFA broker record");
      }

      const record = mapRowToRecord(insertedRow);
      const durationMs = Date.now() - startMs;
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F58_FEATURE_ID,
        operation: request.mfaMethod,
        units: 1,
        latencyMs: durationMs,
      });
      this.circuitBreaker.recordSuccess();
      this.spanBuffer.record({
        featureId: F58_FEATURE_ID,
        operation: "create",
        tenantId,
        status: "ok",
        durationMs,
        attributes: {
          mfaMethod: record.mfaMethod,
          hitlHandoffRequired: record.hitlHandoffRequired,
        },
      });

      const event: CloudEventEnvelope<Record<string, unknown>> = buildCloudEvent(
        F58_EVENT_TYPE,
        F58_API_BASE,
        tenantId,
        {
          id: record.id,
          accountRef: record.accountRef,
          mfaMethod: record.mfaMethod,
          status: record.status,
          hitlHandoffRequired: record.hitlHandoffRequired,
          auditChecksum: record.auditChecksum,
        },
      );

      return {
        status: 201,
        body: {
          replayed: false,
          record,
          event,
        },
        event,
      };
    } catch (error) {
      this.circuitBreaker.recordFailure();
      const message = error instanceof Error ? error.message : "Hardware MFA broker error";
      const envelope = buildSes2ErrorEnvelope(
        "BROKER_ERROR",
        message,
        { retryable: true, degradedFallbackUsed: true },
      );
      this.spanBuffer.record({
        featureId: F58_FEATURE_ID,
        operation: "create",
        tenantId,
        status: "error",
        durationMs: Date.now() - startMs,
        attributes: { code: "BROKER_ERROR" },
      });
      return { status: 500, body: envelope as unknown as Record<string, unknown> };
    }
  }

  getById(tenantId: string, id: string): ServiceResponse<Record<string, unknown>> {
    const startMs = Date.now();
    const row = this.db
      .prepare(`SELECT * FROM ${F58_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as HardwareMfaBrokerRow | undefined;

    if (!row) {
      const envelope = buildSes2ErrorEnvelope(
        "NOT_FOUND",
        "Hardware MFA broker record not found",
        { retryable: false, degradedFallbackUsed: false },
      );
      return { status: 404, body: envelope as unknown as Record<string, unknown> };
    }

    const record = mapRowToRecord(row);
    this.spanBuffer.record({
      featureId: F58_FEATURE_ID,
      operation: "get",
      tenantId,
      status: "ok",
      durationMs: Date.now() - startMs,
      attributes: { recordId: id },
    });
    return { status: 200, body: { record } };
  }

  listByTenant(tenantId: string, limit = 50): ServiceResponse<Record<string, unknown>> {
    const startMs = Date.now();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM ${F58_TABLE_NAME} WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as HardwareMfaBrokerRow[];

    const records = rows.map((row) => mapRowToRecord(row));
    this.spanBuffer.record({
      featureId: F58_FEATURE_ID,
      operation: "list",
      tenantId,
      status: "ok",
      durationMs: Date.now() - startMs,
      attributes: { count: records.length },
    });
    return { status: 200, body: { records, count: records.length } };
  }

  updateWithOptimisticLock(
    tenantId: string,
    id: string,
    patch: HardwareMfaBrokerPatchRequest,
  ): ServiceResponse<Record<string, unknown>> {
    const startMs = Date.now();
    const existingRow = this.db
      .prepare(`SELECT * FROM ${F58_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as HardwareMfaBrokerRow | undefined;

    if (!existingRow) {
      const envelope = buildSes2ErrorEnvelope(
        "NOT_FOUND",
        "Hardware MFA broker record not found",
        { retryable: false, degradedFallbackUsed: false },
      );
      return { status: 404, body: envelope as unknown as Record<string, unknown> };
    }

    if (existingRow.version !== patch.expectedVersion) {
      const envelope = buildSes2ErrorEnvelope(
        "VERSION_CONFLICT",
        `Expected version ${patch.expectedVersion}, actual version ${existingRow.version}`,
        { retryable: true, degradedFallbackUsed: false },
      );
      return { status: 409, body: envelope as unknown as Record<string, unknown> };
    }

    const nextStatus = patch.status ?? (isBrokerStatus(existingRow.status) ? existingRow.status : "issued");
    const nextAccountRef = patch.accountRef ?? existingRow.account_ref;
    const currentPayload = JSON.parse(existingRow.payload_json) as Record<string, unknown>;
    const nextPayload: Record<string, unknown> = {
      accountRef: nextAccountRef,
      mfaMethod: currentPayload["mfaMethod"],
    };
    for (const [k, v] of Object.entries(currentPayload)) {
      if (k !== "accountRef" && k !== "mfaMethod" && k !== "metadata") {
        nextPayload[k] = v;
      }
    }
    if (patch.metadata !== undefined) {
      nextPayload["metadata"] = patch.metadata;
    } else if (currentPayload["metadata"] !== undefined) {
      nextPayload["metadata"] = currentPayload["metadata"];
    }

    const nextVersion = existingRow.version + 1;
    const nowIso = new Date().toISOString();
    const signingSecret = this.getSigningSecret();
    const mfaMethod = isMfaMethod(existingRow.mfa_method) ? existingRow.mfa_method : "totp";
    const nextReceipt = computeMfaReceiptHmac(signingSecret, {
      tenantId,
      recordId: id,
      accountRef: nextAccountRef,
      mfaMethod,
      status: nextStatus,
      version: nextVersion,
      auditChecksum: existingRow.audit_checksum,
    });

    const updateResult = this.db
      .prepare(
        `UPDATE ${F58_TABLE_NAME}
         SET status = ?, account_ref = ?, payload_json = ?, mfa_receipt_hmac = ?, version = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        nextStatus,
        nextAccountRef,
        JSON.stringify(nextPayload),
        nextReceipt,
        nextVersion,
        nowIso,
        id,
        tenantId,
        patch.expectedVersion,
      );

    if (updateResult.changes === 0) {
      const envelope = buildSes2ErrorEnvelope(
        "VERSION_CONFLICT",
        "Concurrent update detected",
        { retryable: true, degradedFallbackUsed: false },
      );
      return { status: 409, body: envelope as unknown as Record<string, unknown> };
    }

    const updatedRow = this.db
      .prepare(`SELECT * FROM ${F58_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as HardwareMfaBrokerRow | undefined;

    if (!updatedRow) {
      const envelope = buildSes2ErrorEnvelope(
        "NOT_FOUND",
        "Updated record could not be loaded",
        { retryable: false, degradedFallbackUsed: false },
      );
      return { status: 404, body: envelope as unknown as Record<string, unknown> };
    }

    this.spanBuffer.record({
      featureId: F58_FEATURE_ID,
      operation: "update",
      tenantId,
      status: "ok",
      durationMs: Date.now() - startMs,
      attributes: { recordId: id, version: nextVersion },
    });

    return { status: 200, body: { record: mapRowToRecord(updatedRow) } };
  }

  verifyReceipt(
    tenantId: string,
    recordId: string,
    receiptHmac: string,
  ): ServiceResponse<ReceiptVerificationResult | Record<string, unknown>> {
    const startMs = Date.now();
    const row = this.db
      .prepare(`SELECT * FROM ${F58_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(recordId, tenantId) as unknown as HardwareMfaBrokerRow | undefined;

    if (!row) {
      const envelope = buildSes2ErrorEnvelope(
        "RECEIPT_INVALID",
        "MFA receipt could not be verified for tenant",
        { retryable: false, degradedFallbackUsed: false },
      );
      return { status: 401, body: envelope as unknown as Record<string, unknown> };
    }

    const signingSecret = this.getSigningSecret();
    const mfaMethod = isMfaMethod(row.mfa_method) ? row.mfa_method : "totp";
    const status: BrokerStatus = isBrokerStatus(row.status) ? row.status : "failed";
    const expected = computeMfaReceiptHmac(signingSecret, {
      tenantId,
      recordId: row.id,
      accountRef: row.account_ref,
      mfaMethod,
      status,
      version: row.version,
      auditChecksum: row.audit_checksum,
    });

    const matchesStored = verifyHmacHexConstantTime(row.mfa_receipt_hmac, receiptHmac);
    const matchesComputed = verifyHmacHexConstantTime(expected, receiptHmac);
    const valid = matchesStored && matchesComputed;

    this.spanBuffer.record({
      featureId: F58_FEATURE_ID,
      operation: "receipt_verify",
      tenantId,
      status: valid ? "ok" : "error",
      durationMs: Date.now() - startMs,
      attributes: { valid, recordId },
    });

    if (!valid) {
      const envelope = buildSes2ErrorEnvelope(
        "RECEIPT_INVALID",
        "HMAC-SHA256 receipt signature verification failed",
        { retryable: false, degradedFallbackUsed: false },
      );
      return { status: 401, body: envelope as unknown as Record<string, unknown> };
    }

    return {
      status: 200,
      body: {
        valid: true,
        recordId: row.id,
        tenantId,
        verifiedAt: new Date().toISOString(),
      },
    };
  }

  verifyAuditChain(tenantId: string): ServiceResponse<AuditVerificationResult> {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${F58_TABLE_NAME} WHERE tenant_id = ? ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as HardwareMfaBrokerRow[];

    let expectedPrev = "GENESIS";
    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          status: 200,
          body: {
            tenantId,
            valid: false,
            checkedCount: rows.length,
            brokenAtId: row.id,
            reason: "prev_checksum chain mismatch",
          },
        };
      }

      const expectedHash = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (row.audit_checksum !== expectedHash) {
        return {
          status: 200,
          body: {
            tenantId,
            valid: false,
            checkedCount: rows.length,
            brokenAtId: row.id,
            reason: "audit_checksum mismatch",
          },
        };
      }
      expectedPrev = row.audit_checksum;
    }

    return {
      status: 200,
      body: {
        tenantId,
        valid: true,
        checkedCount: rows.length,
      },
    };
  }

  health(): Record<string, unknown> {
    return {
      featureId: F58_FEATURE_ID,
      status: this.circuitBreaker.isOpen() ? "degraded" : "ok",
      circuitOpen: this.circuitBreaker.isOpen(),
      recentSpans: this.spanBuffer.snapshot(5),
    };
  }
}
