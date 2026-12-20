import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildSes2ErrorEnvelope,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch11-runtime.ts";
import {
  computeProfileVaultPayloadHash,
  EncryptedProfileCookieVaultAdapter,
} from "./encrypted_persistent_profile_cookie_vault_adapter.ts";
import {
  EncryptedProfileVaultCreateSchema,
  EncryptedProfileVaultHydrateSchema,
  EncryptedProfileVaultReceiptVerifySchema,
  EncryptedProfileVaultUpdateSchema,
  F52_DEFAULT_COOKIE_STALE_SECONDS,
  F52_FEATURE_ID,
  F52_HYDRATE_SLA_MS,
  F52_TABLE_NAME,
  type AuditChainVerificationResult,
  type HydratedProfileVaultResponse,
  type ProfileVaultRecord,
  type ProfileVaultResultData,
  type ProfileVaultRow,
  type ProfileVaultStatus,
  type ReceiptVerificationResult,
  type ScrubbedProfileVaultPayload,
} from "./encrypted_persistent_profile_cookie_vault_schema.ts";

export class ProfileVaultServiceError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly envelope: Ses2ErrorEnvelope | null;

  constructor(
    status: number,
    code: string,
    message: string,
    envelope: Ses2ErrorEnvelope | null = null,
  ) {
    super(message);
    this.name = "ProfileVaultServiceError";
    this.status = status;
    this.code = code;
    this.envelope = envelope;
  }
}

export interface ProfileVaultServiceOptions {
  db: DatabaseSync;
  signingSecret: string;
  adapter?: EncryptedProfileCookieVaultAdapter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  rateLimiter?: TenantTokenBucketLimiter;
  spanBuffer?: OtelSpanRingBuffer;
}

export interface CreateVaultServiceResult {
  record: ProfileVaultRecord;
  idempotentReplay: boolean;
  status: 200 | 201;
}

export interface ProfileVaultTelemetrySnapshot {
  featureId: string;
  tenantId: string;
  usageTotal: number;
  circuitState: string;
  recentSpans: OtelSpanRecord[];
}

function rowToRecord(row: ProfileVaultRow): ProfileVaultRecord {
  const payload = JSON.parse(row.payload_json) as ScrubbedProfileVaultPayload;
  const result = JSON.parse(row.result_json) as ProfileVaultResultData;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    profileKey: row.profile_key,
    kmsKeyId: row.kms_key_id,
    hydrateLatencyMs: Number(row.hydrate_latency_ms),
    hydrateSlaMet: Number(row.hydrate_latency_ms) < F52_HYDRATE_SLA_MS,
    reauthHookTriggered: Number(row.reauth_hook_triggered) === 1,
    profileReceiptHmac: row.profile_receipt_hmac,
    status: row.status as ProfileVaultStatus,
    version: Number(row.version),
    payload,
    result,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class EncryptedProfileCookieVaultService {
  private readonly db: DatabaseSync;
  private readonly adapter: EncryptedProfileCookieVaultAdapter;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;

  constructor(options: ProfileVaultServiceOptions) {
    this.db = options.db;
    this.adapter = options.adapter ?? new EncryptedProfileCookieVaultAdapter(options.signingSecret);
    this.circuitBreaker = options.circuitBreaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.rateLimiter = options.rateLimiter ?? new TenantTokenBucketLimiter(60, 20);
    this.spanBuffer = options.spanBuffer ?? new OtelSpanRingBuffer(1_000);
  }

  private enforceRateLimit(tenantId: string): void {
    const decision = this.rateLimiter.consume(tenantId);
    if (!decision.allowed) {
      throw new ProfileVaultServiceError(
        429,
        "F52_RATE_LIMITED",
        `Rate limit exceeded for tenant ${tenantId}. Retry after ${decision.retryAfterSec}s.`,
      );
    }
  }

  private enforceCircuitBreaker(): void {
    if (!this.circuitBreaker.allowRequest()) {
      const envelope = buildSes2ErrorEnvelope(
        "F52",
        "Encrypted profile vault KMS/crypto circuit breaker is open.",
        { retryable: true, degradedFallbackUsed: true },
      );
      throw new ProfileVaultServiceError(503, envelope.code, envelope.error, envelope);
    }
  }

  private getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM ${F52_TABLE_NAME}
         WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  public createOrSealVault(
    tenantId: string,
    rawInput: unknown,
  ): CreateVaultServiceResult {
    this.enforceRateLimit(tenantId);
    this.enforceCircuitBreaker();

    const parsed = EncryptedProfileVaultCreateSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ProfileVaultServiceError(
        400,
        "F52_VALIDATION_ERROR",
        `Invalid profile vault request: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }

    const input = parsed.data;
    const localStorage = input.localStorage ?? {};
    const payloadHash = computeProfileVaultPayloadHash({
      profileKey: input.profileKey,
      kmsKeyId: input.kmsKeyId,
      originDomain: input.originDomain,
      cookies: input.cookies,
      localStorage,
      staleAfterSeconds: input.staleAfterSeconds,
    });

    const existing = this.db
      .prepare(
        `SELECT * FROM ${F52_TABLE_NAME}
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, input.idempotencyKey) as unknown as ProfileVaultRow | undefined;

    if (existing) {
      if (existing.payload_hash === payloadHash) {
        return {
          record: rowToRecord(existing),
          idempotentReplay: true,
          status: 200,
        };
      }
      throw new ProfileVaultServiceError(
        409,
        "F52_IDEMPOTENCY_CONFLICT",
        "Idempotency key already used with a different encrypted profile payload.",
      );
    }

    const id = `pv52_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    let sealed: ReturnType<EncryptedProfileCookieVaultAdapter["sealVault"]>;
    try {
      sealed = this.adapter.sealVault({
        recordId: id,
        tenantId,
        idempotencyKey: input.idempotencyKey,
        profileKey: input.profileKey,
        kmsKeyId: input.kmsKeyId,
        originDomain: input.originDomain,
        cookies: input.cookies,
        localStorage,
        staleAfterSeconds: input.staleAfterSeconds,
        payloadHash,
        version: 1,
        nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
        simulatedHydrateLatencyMs: input.simulatedHydrateLatencyMs,
        metadata: input.metadata,
      });
      this.circuitBreaker.recordSuccess();
    } catch (error) {
      this.circuitBreaker.recordFailure();
      const message = error instanceof Error ? error.message : "Vault encryption failure.";
      const envelope = buildSes2ErrorEnvelope("F52", message, {
        retryable: true,
        degradedFallbackUsed: true,
      });
      throw new ProfileVaultServiceError(503, envelope.code, envelope.error, envelope);
    }

    const prevChecksum = this.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      sealed.status,
    );

    const payloadJson = JSON.stringify(sealed.scrubbedPayload);
    const resultJson = JSON.stringify(sealed.result);
    const createdAt = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO ${F52_TABLE_NAME} (
          id, tenant_id, idempotency_key, payload_hash,
          profile_key, kms_key_id, vault_ciphertext_b64,
          hydrate_latency_ms, reauth_hook_triggered, profile_receipt_hmac,
          status, version, payload_json, result_json,
          prev_checksum, audit_checksum, degraded_fallback_used,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        tenantId,
        input.idempotencyKey,
        payloadHash,
        input.profileKey,
        input.kmsKeyId,
        sealed.vaultCiphertextB64,
        sealed.hydrateLatencyMs,
        sealed.reauthHookTriggered ? 1 : 0,
        sealed.profileReceiptHmac,
        sealed.status,
        1,
        payloadJson,
        resultJson,
        prevChecksum,
        auditChecksum,
        0,
        createdAt,
        createdAt,
      );

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F52_FEATURE_ID,
      operation: "seal_vault",
      units: 1,
      latencyMs: sealed.hydrateLatencyMs,
    });

    this.spanBuffer.record({
      featureId: F52_FEATURE_ID,
      operation: "seal_vault",
      tenantId,
      status: sealed.reauthHookTriggered ? "degraded" : "ok",
      durationMs: sealed.hydrateLatencyMs,
      attributes: {
        profileKey: input.profileKey,
        kmsKeyId: input.kmsKeyId,
        hydrateSlaMet: sealed.hydrateSlaMet,
        reauthHookTriggered: sealed.reauthHookTriggered,
      },
    });

    const inserted = this.db
      .prepare(`SELECT * FROM ${F52_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as ProfileVaultRow;

    return {
      record: rowToRecord(inserted),
      idempotentReplay: false,
      status: 201,
    };
  }

  public getById(tenantId: string, id: string): ProfileVaultRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM ${F52_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as ProfileVaultRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50, offset = 0): ProfileVaultRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const safeOffset = Math.max(0, Math.trunc(offset));
    const rows = this.db
      .prepare(
        `SELECT * FROM ${F52_TABLE_NAME}
         WHERE tenant_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(tenantId, safeLimit, safeOffset) as unknown as ProfileVaultRow[];
    return rows.map(rowToRecord);
  }

  public hydrateVault(
    tenantId: string,
    id: string,
    rawInput?: unknown,
  ): HydratedProfileVaultResponse {
    this.enforceRateLimit(tenantId);
    this.enforceCircuitBreaker();

    const parsed = EncryptedProfileVaultHydrateSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new ProfileVaultServiceError(
        400,
        "F52_VALIDATION_ERROR",
        `Invalid hydrate request: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }

    const row = this.db
      .prepare(`SELECT * FROM ${F52_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as ProfileVaultRow | undefined;

    if (!row) {
      throw new ProfileVaultServiceError(404, "F52_NOT_FOUND", `Profile vault ${id} not found.`);
    }

    const scrubbedPayload = JSON.parse(row.payload_json) as ScrubbedProfileVaultPayload;
    const staleAfterSeconds =
      typeof scrubbedPayload.staleAfterSeconds === "number"
        ? scrubbedPayload.staleAfterSeconds
        : F52_DEFAULT_COOKIE_STALE_SECONDS;
    const nowIso = parsed.data.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    let hydrated: ReturnType<EncryptedProfileCookieVaultAdapter["hydrateVault"]>;
    try {
      hydrated = this.adapter.hydrateVault({
        tenantId,
        kmsKeyId: row.kms_key_id,
        vaultCiphertextB64: row.vault_ciphertext_b64,
        staleAfterSeconds,
        nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
        simulatedHydrateLatencyMs: parsed.data.simulatedHydrateLatencyMs,
      });
      this.circuitBreaker.recordSuccess();
    } catch (error) {
      this.circuitBreaker.recordFailure();
      const message = error instanceof Error ? error.message : "Vault decrypt failure.";
      const envelope = buildSes2ErrorEnvelope("F52", message, {
        retryable: true,
        degradedFallbackUsed: true,
      });
      throw new ProfileVaultServiceError(503, envelope.code, envelope.error, envelope);
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F52_FEATURE_ID,
      operation: "hydrate_vault",
      units: 1,
      latencyMs: hydrated.hydrateLatencyMs,
    });

    this.spanBuffer.record({
      featureId: F52_FEATURE_ID,
      operation: "hydrate_vault",
      tenantId,
      status: hydrated.reauthHookTriggered ? "degraded" : "ok",
      durationMs: hydrated.hydrateLatencyMs,
      attributes: {
        profileKey: row.profile_key,
        hydrateSlaMet: hydrated.hydrateSlaMet,
        reauthHookTriggered: hydrated.reauthHookTriggered,
      },
    });

    const status: ProfileVaultStatus = hydrated.reauthHookTriggered
      ? "reauth_required"
      : (row.status as ProfileVaultStatus);

    return {
      id: row.id,
      tenantId: row.tenant_id,
      profileKey: row.profile_key,
      kmsKeyId: row.kms_key_id,
      originDomain: hydrated.secret.originDomain,
      cookies: hydrated.secret.cookies,
      localStorage: hydrated.secret.localStorage,
      hydrateLatencyMs: hydrated.hydrateLatencyMs,
      hydrateSlaMs: F52_HYDRATE_SLA_MS,
      hydrateSlaMet: hydrated.hydrateSlaMet,
      reauthHookTriggered: hydrated.reauthHookTriggered,
      staleCookieNames: hydrated.staleCookieNames,
      status,
    };
  }

  public updateVault(
    tenantId: string,
    id: string,
    rawInput: unknown,
  ): ProfileVaultRecord {
    this.enforceRateLimit(tenantId);
    this.enforceCircuitBreaker();

    const parsed = EncryptedProfileVaultUpdateSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ProfileVaultServiceError(
        400,
        "F52_VALIDATION_ERROR",
        `Invalid update request: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }

    const row = this.db
      .prepare(`SELECT * FROM ${F52_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as ProfileVaultRow | undefined;

    if (!row) {
      throw new ProfileVaultServiceError(404, "F52_NOT_FOUND", `Profile vault ${id} not found.`);
    }

    if (Number(row.version) !== parsed.data.expectedVersion) {
      throw new ProfileVaultServiceError(
        409,
        "F52_VERSION_CONFLICT",
        `Optimistic lock conflict: expected version ${parsed.data.expectedVersion}, actual ${row.version}.`,
      );
    }

    const existingPayload = JSON.parse(row.payload_json) as ScrubbedProfileVaultPayload;
    const currentHydrated = this.adapter.hydrateVault({
      tenantId,
      kmsKeyId: row.kms_key_id,
      vaultCiphertextB64: row.vault_ciphertext_b64,
      staleAfterSeconds: existingPayload.staleAfterSeconds,
      nowMs: Date.now(),
    });

    const nextKmsKeyId = parsed.data.kmsKeyId ?? row.kms_key_id;
    const nextCookies = parsed.data.cookies ?? currentHydrated.secret.cookies;
    const nextLocalStorage = parsed.data.localStorage ?? currentHydrated.secret.localStorage;
    const nextStaleAfterSeconds = parsed.data.staleAfterSeconds ?? existingPayload.staleAfterSeconds;
    const nextVersion = Number(row.version) + 1;
    const nextPayloadHash = computeProfileVaultPayloadHash({
      profileKey: row.profile_key,
      kmsKeyId: nextKmsKeyId,
      originDomain: currentHydrated.secret.originDomain,
      cookies: nextCookies,
      localStorage: nextLocalStorage,
      staleAfterSeconds: nextStaleAfterSeconds,
    });
    const nowIso = parsed.data.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    const sealed = this.adapter.sealVault({
      recordId: row.id,
      tenantId,
      idempotencyKey: row.idempotency_key,
      profileKey: row.profile_key,
      kmsKeyId: nextKmsKeyId,
      originDomain: currentHydrated.secret.originDomain,
      cookies: nextCookies,
      localStorage: nextLocalStorage,
      staleAfterSeconds: nextStaleAfterSeconds,
      payloadHash: nextPayloadHash,
      version: nextVersion,
      nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
      simulatedHydrateLatencyMs: parsed.data.simulatedHydrateLatencyMs,
      metadata: parsed.data.metadata ?? existingPayload.metadata,
    });

    const nextAuditChecksum = computeAuditChecksum(
      row.prev_checksum,
      tenantId,
      row.idempotency_key,
      nextPayloadHash,
      sealed.status,
    );
    const updatedAt = new Date().toISOString();

    const updateResult = this.db
      .prepare(
        `UPDATE ${F52_TABLE_NAME}
         SET payload_hash = ?,
             kms_key_id = ?,
             vault_ciphertext_b64 = ?,
             hydrate_latency_ms = ?,
             reauth_hook_triggered = ?,
             profile_receipt_hmac = ?,
             status = ?,
             version = ?,
             payload_json = ?,
             result_json = ?,
             audit_checksum = ?,
             updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        nextPayloadHash,
        nextKmsKeyId,
        sealed.vaultCiphertextB64,
        sealed.hydrateLatencyMs,
        sealed.reauthHookTriggered ? 1 : 0,
        sealed.profileReceiptHmac,
        sealed.status,
        nextVersion,
        JSON.stringify(sealed.scrubbedPayload),
        JSON.stringify(sealed.result),
        nextAuditChecksum,
        updatedAt,
        id,
        tenantId,
        parsed.data.expectedVersion,
      );

    if (Number(updateResult.changes) === 0) {
      throw new ProfileVaultServiceError(
        409,
        "F52_VERSION_CONFLICT",
        "Concurrent update detected while updating profile vault.",
      );
    }

    const updated = this.db
      .prepare(`SELECT * FROM ${F52_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as ProfileVaultRow;
    return rowToRecord(updated);
  }

  public verifyReceipt(tenantId: string, rawInput: unknown): ReceiptVerificationResult {
    const parsed = EncryptedProfileVaultReceiptVerifySchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ProfileVaultServiceError(
        400,
        "F52_VALIDATION_ERROR",
        `Invalid receipt verification payload: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }

    const row = this.db
      .prepare(`SELECT * FROM ${F52_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(parsed.data.recordId, tenantId) as unknown as ProfileVaultRow | undefined;

    if (!row) {
      return {
        valid: false,
        recordId: parsed.data.recordId,
        status: null,
        reason: "Profile vault record not found for tenant.",
      };
    }

    const valid = this.adapter.verifyReceipt(
      {
        recordId: row.id,
        tenantId: row.tenant_id,
        profileKey: row.profile_key,
        kmsKeyId: row.kms_key_id,
        payloadHash: row.payload_hash,
        status: row.status as ProfileVaultStatus,
        reauthHookTriggered: Number(row.reauth_hook_triggered) === 1,
        version: Number(row.version),
      },
      parsed.data.receiptHmac,
    );

    return {
      valid,
      recordId: row.id,
      status: row.status as ProfileVaultStatus,
      reason: valid ? null : "Receipt HMAC mismatch.",
    };
  }

  public verifyAuditChain(tenantId: string): AuditChainVerificationResult {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${F52_TABLE_NAME}
         WHERE tenant_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(tenantId) as unknown as ProfileVaultRow[];

    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          reason: `prev_checksum mismatch at ${row.id}`,
        };
      }
      const expectedChecksum = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (row.audit_checksum !== expectedChecksum) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          reason: `audit_checksum mismatch at ${row.id}`,
        };
      }
      expectedPrev = row.audit_checksum;
    }

    return {
      valid: true,
      checkedCount: rows.length,
      brokenAtId: null,
      reason: null,
    };
  }

  public getTelemetrySnapshot(tenantId: string): ProfileVaultTelemetrySnapshot {
    return {
      featureId: F52_FEATURE_ID,
      tenantId,
      usageTotal: getTenantUsageTotal(this.db, tenantId, F52_FEATURE_ID),
      circuitState: this.circuitBreaker.getState(),
      recentSpans: this.spanBuffer.snapshot(5),
    };
  }
}
