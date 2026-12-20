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
import { S3BrowserCheckpointAdapter } from "./stateful_suspend_to_s3_browser_checkpoints_adapter.ts";
import {
  F60_EVENT_TYPE,
  F60_FEATURE_ID,
  F60_TABLE_NAME,
  F60_WAKE_SLA_MS,
  scrubSensitivePayloadFields,
  type AuditVerificationResult,
  type CheckpointResult,
  type CheckpointRow,
  type CheckpointStatus,
  type CreateCheckpointRequest,
  type UpdateCheckpointRequest,
} from "./stateful_suspend_to_s3_browser_checkpoints_schema.ts";

export interface ServiceResult<T> {
  ok: true;
  status: number;
  data: T;
  replayed?: boolean;
  cloudEvent?: CloudEventEnvelope<Record<string, unknown>>;
}

export interface ServiceErrorResult {
  ok: false;
  status: number;
  error: Ses2ErrorEnvelope;
}

export type ServiceResponse<T> = ServiceResult<T> | ServiceErrorResult;

export interface S3CheckpointServiceOptions {
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
  rateLimitRefillPerSec?: number;
  circuitFailureThreshold?: number;
  circuitResetTimeoutMs?: number;
}

export class S3BrowserCheckpointsService {
  readonly db: DatabaseSync;
  readonly env: Record<string, string | undefined>;
  readonly adapter: S3BrowserCheckpointAdapter;
  readonly circuitBreaker: SlidingWindowCircuitBreaker;
  readonly rateLimiter: TenantTokenBucketLimiter;
  readonly spanBuffer: OtelSpanRingBuffer;
  private readonly signingSecret: string;

  constructor(db: DatabaseSync, options: S3CheckpointServiceOptions = {}) {
    this.db = db;
    this.env = options.env ?? process.env;
    this.signingSecret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    this.adapter = new S3BrowserCheckpointAdapter(this.signingSecret);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(options.circuitFailureThreshold ?? 3, 30_000, options.circuitResetTimeoutMs ?? 30_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options.rateLimitCapacity ?? 30, options.rateLimitRefillPerSec ?? 10);
    this.spanBuffer = new OtelSpanRingBuffer(64);
  }

  private computeReceiptHmac(params: {
    id: string;
    tenantId: string;
    vmId: string;
    s3ObjectKey: string;
    ciphertextB64: string;
    status: CheckpointStatus;
    version: number;
  }): string {
    const ciphertextDigest = sha256Hex(params.ciphertextB64);
    const payload = [
      params.id,
      params.tenantId,
      params.vmId,
      params.s3ObjectKey,
      ciphertextDigest,
      params.status,
      String(params.version),
    ].join("|");
    return hmacSha256Hex(this.signingSecret, payload);
  }

  private mapRowToResult(row: CheckpointRow): CheckpointResult {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      vmId: row.vm_id,
      s3ObjectKey: row.s3_object_key,
      snapshotCiphertextB64: row.snapshot_ciphertext_b64,
      encryptionAlgorithm: "aes-256-gcm",
      wakeLatencyMs: row.wake_latency_ms,
      wakeSlaMs: F60_WAKE_SLA_MS,
      wakeSlaMet: row.wake_latency_ms < F60_WAKE_SLA_MS,
      authRefreshHookTriggered: row.auth_refresh_hook_triggered === 1,
      checkpointReceiptHmac: row.checkpoint_receipt_hmac,
      status: row.status,
      version: row.version,
      prevChecksum: row.prev_checksum,
      auditChecksum: row.audit_checksum,
      degradedFallbackUsed: row.degraded_fallback_used === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private getLatestAuditChecksum(tenantId: string): string {
    const stmt = this.db.prepare(
      `SELECT audit_checksum FROM ${F60_TABLE_NAME} WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    );
    const row = stmt.get(tenantId) as unknown as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  createCheckpoint(
    tenantId: string,
    input: CreateCheckpointRequest,
  ): ServiceResponse<CheckpointResult> {
    const startMs = Date.now();

    const rateDecision = this.rateLimiter.consume(tenantId);
    if (!rateDecision.allowed) {
      return {
        ok: false,
        status: 429,
        error: buildSes2ErrorEnvelope("RATE_LIMITED", "Tenant rate limit exceeded for F60 checkpoints", {
          retryable: true,
          degradedFallbackUsed: false,
        }),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        ok: false,
        status: 503,
        error: buildSes2ErrorEnvelope(
          "CIRCUIT_OPEN",
          "S3 checkpoint circuit breaker is open",
          {
            retryable: true,
            degradedFallbackUsed: true,
          },
        ),
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));

    const existingStmt = this.db.prepare(
      `SELECT * FROM ${F60_TABLE_NAME} WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
    );
    const existing = existingStmt.get(tenantId, input.idempotencyKey) as unknown as
      | CheckpointRow
      | undefined;

    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          error: buildSes2ErrorEnvelope(
            "IDEMPOTENCY_CONFLICT",
            "Idempotency key already used with a different payload",
            { retryable: false, degradedFallbackUsed: false },
          ),
        };
      }
      const replayedResult = this.mapRowToResult(existing);
      const durationMs = Date.now() - startMs;
      this.spanBuffer.record({
        featureId: F60_FEATURE_ID,
        operation: "create_checkpoint_replay",
        tenantId,
        status: "ok",
        durationMs,
        attributes: { vmId: existing.vm_id, replayed: true },
      });
      return {
        ok: true,
        status: 200,
        data: replayedResult,
        replayed: true,
      };
    }

    const checkpointId = `chk_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date(startMs).toISOString();

    let evalResult;
    try {
      evalResult = this.adapter.evaluateSuspendAndWake({
        tenantId,
        vmId: input.vmId,
        checkpointId,
        wakeLatencyMs: input.wakeLatencyMs,
        authExpiresAtMs: input.authExpiresAtMs,
        authExpired: input.authExpired,
        nowMs: startMs,
        simulateS3Failure: input.simulateS3Failure,
      });
      this.circuitBreaker.recordSuccess();
    } catch (err) {
      this.circuitBreaker.recordFailure();
      const message = err instanceof Error ? err.message : "S3 checkpoint write failed";
      return {
        ok: false,
        status: 503,
        error: buildSes2ErrorEnvelope("S3_CHECKPOINT_UNAVAILABLE", message, {
          retryable: true,
          degradedFallbackUsed: true,
        }),
      };
    }

    const encrypted = this.adapter.encryptSnapshot({
      tenantId,
      vmId: input.vmId,
      checkpointId,
      memorySnapshotB64: input.memorySnapshotB64,
      sessionTokens: input.sessionTokens,
      pageUrl: input.pageUrl,
      capturedAt: nowIso,
    });

    const receiptHmac = this.computeReceiptHmac({
      id: checkpointId,
      tenantId,
      vmId: input.vmId,
      s3ObjectKey: evalResult.s3ObjectKey,
      ciphertextB64: encrypted.ciphertextB64,
      status: evalResult.status,
      version: 1,
    });

    const prevChecksum = this.getLatestAuditChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      evalResult.status,
    );

    const scrubbedPayload = scrubSensitivePayloadFields(input);
    const resultRecord: CheckpointResult = {
      id: checkpointId,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      vmId: input.vmId,
      s3ObjectKey: evalResult.s3ObjectKey,
      snapshotCiphertextB64: encrypted.ciphertextB64,
      encryptionAlgorithm: "aes-256-gcm",
      wakeLatencyMs: evalResult.wakeLatencyMs,
      wakeSlaMs: evalResult.wakeSlaMs,
      wakeSlaMet: evalResult.wakeSlaMet,
      authRefreshHookTriggered: evalResult.authRefreshHookTriggered,
      checkpointReceiptHmac: receiptHmac,
      status: evalResult.status,
      version: 1,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: evalResult.degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const insertStmt = this.db.prepare(
      `INSERT INTO ${F60_TABLE_NAME} (
        id, tenant_id, idempotency_key, payload_hash, vm_id, s3_object_key,
        snapshot_ciphertext_b64, wake_latency_ms, auth_refresh_hook_triggered,
        checkpoint_receipt_hmac, status, version, payload_json, result_json,
        prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insertStmt.run(
      checkpointId,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      input.vmId,
      evalResult.s3ObjectKey,
      encrypted.ciphertextB64,
      evalResult.wakeLatencyMs,
      evalResult.authRefreshHookTriggered ? 1 : 0,
      receiptHmac,
      evalResult.status,
      1,
      JSON.stringify(scrubbedPayload),
      JSON.stringify(resultRecord),
      prevChecksum,
      auditChecksum,
      evalResult.degradedFallbackUsed ? 1 : 0,
      nowIso,
      nowIso,
    );

    const latencyMs = Date.now() - startMs;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F60_FEATURE_ID,
      operation: "create_checkpoint",
      units: 1,
      latencyMs,
    });
    this.spanBuffer.record({
      featureId: F60_FEATURE_ID,
      operation: "create_checkpoint",
      tenantId,
      status: "ok",
      durationMs: latencyMs,
      attributes: {
        vmId: input.vmId,
        wakeSlaMet: evalResult.wakeSlaMet,
        authRefreshHookTriggered: evalResult.authRefreshHookTriggered,
      },
    });

    const cloudEvent = buildCloudEvent(
      F60_EVENT_TYPE,
      `/tenants/${tenantId}/vms/${input.vmId}`,
      tenantId,
      {
        checkpointId,
        s3ObjectKey: evalResult.s3ObjectKey,
        status: evalResult.status,
        wakeLatencyMs: evalResult.wakeLatencyMs,
        wakeSlaMet: evalResult.wakeSlaMet,
        authRefreshHookTriggered: evalResult.authRefreshHookTriggered,
      },
    );

    return {
      ok: true,
      status: 201,
      data: resultRecord,
      replayed: false,
      cloudEvent,
    };
  }

  getCheckpoint(tenantId: string, checkpointId: string): ServiceResponse<CheckpointResult> {
    const startMs = Date.now();
    const stmt = this.db.prepare(
      `SELECT * FROM ${F60_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`,
    );
    const row = stmt.get(checkpointId, tenantId) as unknown as CheckpointRow | undefined;
    if (!row) {
      return {
        ok: false,
        status: 404,
        error: buildSes2ErrorEnvelope("NOT_FOUND", "Checkpoint not found for tenant", {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      };
    }
    const latencyMs = Date.now() - startMs;
    this.spanBuffer.record({
      featureId: F60_FEATURE_ID,
      operation: "get_checkpoint",
      tenantId,
      status: "ok",
      durationMs: latencyMs,
      attributes: { checkpointId },
    });
    return {
      ok: true,
      status: 200,
      data: this.mapRowToResult(row),
    };
  }

  listCheckpoints(tenantId: string, limit = 50): ServiceResponse<CheckpointResult[]> {
    const safeLimit = Math.max(1, Math.min(200, limit));
    const stmt = this.db.prepare(
      `SELECT * FROM ${F60_TABLE_NAME} WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    );
    const rows = stmt.all(tenantId, safeLimit) as unknown as CheckpointRow[];
    return {
      ok: true,
      status: 200,
      data: rows.map((row) => this.mapRowToResult(row)),
    };
  }

  updateCheckpoint(
    tenantId: string,
    checkpointId: string,
    input: UpdateCheckpointRequest,
  ): ServiceResponse<CheckpointResult> {
    const startMs = Date.now();
    const getStmt = this.db.prepare(
      `SELECT * FROM ${F60_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`,
    );
    const existing = getStmt.get(checkpointId, tenantId) as unknown as CheckpointRow | undefined;
    if (!existing) {
      return {
        ok: false,
        status: 404,
        error: buildSes2ErrorEnvelope("NOT_FOUND", "Checkpoint not found for tenant", {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      };
    }

    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        error: buildSes2ErrorEnvelope(
          "OPTIMISTIC_LOCK_CONFLICT",
          `Version mismatch: expected ${String(input.expectedVersion)}, actual ${String(existing.version)}`,
          { retryable: true, degradedFallbackUsed: false },
        ),
      };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextVersion = existing.version + 1;
    const wakeLatencyMs = input.wakeLatencyMs ?? existing.wake_latency_ms;
    const isExpiredByTs =
      typeof input.authExpiresAtMs === "number" && input.authExpiresAtMs <= nowMs;
    const authRefreshHookTriggered =
      input.action === "refresh_auth" ||
      input.authExpired === true ||
      isExpiredByTs ||
      existing.auth_refresh_hook_triggered === 1;

    let nextStatus: CheckpointStatus;
    if (input.action === "suspend") {
      nextStatus = "suspended";
    } else if (authRefreshHookTriggered) {
      nextStatus = "resumed_auth_refresh";
    } else {
      nextStatus = "resumed";
    }

    const nextReceipt = this.computeReceiptHmac({
      id: existing.id,
      tenantId: existing.tenant_id,
      vmId: existing.vm_id,
      s3ObjectKey: existing.s3_object_key,
      ciphertextB64: existing.snapshot_ciphertext_b64,
      status: nextStatus,
      version: nextVersion,
    });

    const updateStmt = this.db.prepare(
      `UPDATE ${F60_TABLE_NAME}
       SET wake_latency_ms = ?,
           auth_refresh_hook_triggered = ?,
           checkpoint_receipt_hmac = ?,
           status = ?,
           version = ?,
           updated_at = ?
       WHERE id = ? AND tenant_id = ? AND version = ?`,
    );
    const changes = updateStmt.run(
      wakeLatencyMs,
      authRefreshHookTriggered ? 1 : 0,
      nextReceipt,
      nextStatus,
      nextVersion,
      nowIso,
      checkpointId,
      tenantId,
      input.expectedVersion,
    );

    if (Number(changes.changes) === 0) {
      return {
        ok: false,
        status: 409,
        error: buildSes2ErrorEnvelope(
          "OPTIMISTIC_LOCK_CONFLICT",
          "Concurrent modification detected",
          { retryable: true, degradedFallbackUsed: false },
        ),
      };
    }

    const updated = getStmt.get(checkpointId, tenantId) as unknown as CheckpointRow;
    const mapped = this.mapRowToResult(updated);
    const latencyMs = Date.now() - startMs;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F60_FEATURE_ID,
      operation: `update_checkpoint_${input.action}`,
      units: 1,
      latencyMs,
    });
    this.spanBuffer.record({
      featureId: F60_FEATURE_ID,
      operation: `update_checkpoint_${input.action}`,
      tenantId,
      status: "ok",
      durationMs: latencyMs,
      attributes: { checkpointId, version: nextVersion },
    });

    return {
      ok: true,
      status: 200,
      data: mapped,
    };
  }

  verifyReceipt(
    tenantId: string,
    checkpointId: string,
    receiptHmac: string,
  ): ServiceResponse<{ valid: boolean; checkpointId: string }> {
    const stmt = this.db.prepare(
      `SELECT * FROM ${F60_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`,
    );
    const row = stmt.get(checkpointId, tenantId) as unknown as CheckpointRow | undefined;
    if (!row) {
      return {
        ok: false,
        status: 404,
        error: buildSes2ErrorEnvelope("NOT_FOUND", "Checkpoint not found for tenant", {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      };
    }

    const ciphertextDigest = sha256Hex(row.snapshot_ciphertext_b64);
    const canonicalPayload = [
      row.id,
      row.tenant_id,
      row.vm_id,
      row.s3_object_key,
      ciphertextDigest,
      row.status,
      String(row.version),
    ].join("|");

    const valid = verifyHmacSha256Hex(this.signingSecret, canonicalPayload, receiptHmac);
    if (!valid) {
      return {
        ok: false,
        status: 401,
        error: buildSes2ErrorEnvelope("INVALID_RECEIPT", "Checkpoint HMAC receipt is invalid", {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      };
    }

    return {
      ok: true,
      status: 200,
      data: { valid: true, checkpointId: row.id },
    };
  }

  verifyAuditChain(tenantId: string): ServiceResponse<AuditVerificationResult> {
    const stmt = this.db.prepare(
      `SELECT id, tenant_id, idempotency_key, payload_hash, status, prev_checksum, audit_checksum
       FROM ${F60_TABLE_NAME}
       WHERE tenant_id = ?
       ORDER BY created_at ASC, rowid ASC`,
    );
    const rows = stmt.all(tenantId) as unknown as Array<{
      id: string;
      tenant_id: string;
      idempotency_key: string;
      payload_hash: string;
      status: string;
      prev_checksum: string;
      audit_checksum: string;
    }>;

    let expectedPrev = GENESIS_CHECKSUM;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row.prev_checksum !== expectedPrev) {
        return {
          ok: true,
          status: 200,
          data: {
            tenantId,
            valid: false,
            checkedCount: i + 1,
            brokenAtId: row.id,
            reason: "prev_checksum mismatch",
          },
        };
      }
      const initialStatusForAudit =
        row.status === "resumed_auth_refresh" ? "resumed_auth_refresh" : "suspended";
      const expectedChecksum = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        initialStatusForAudit,
      );
      if (row.audit_checksum !== expectedChecksum) {
        return {
          ok: true,
          status: 200,
          data: {
            tenantId,
            valid: false,
            checkedCount: i + 1,
            brokenAtId: row.id,
            reason: "audit_checksum mismatch (possible payload_hash tamper)",
          },
        };
      }
      expectedPrev = row.audit_checksum;
    }

    return {
      ok: true,
      status: 200,
      data: {
        tenantId,
        valid: true,
        checkedCount: rows.length,
        brokenAtId: null,
        reason: null,
      },
    };
  }

  getTelemetrySnapshot(): { featureId: string; spans: OtelSpanRecord[] } {
    return {
      featureId: F60_FEATURE_ID,
      spans: this.spanBuffer.snapshot(5),
    };
  }
}
