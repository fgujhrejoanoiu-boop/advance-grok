import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getSharedBatch12Db,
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
  LocalFirecrackerVlmAdapter,
  type SovereignVlmAdapter,
} from "./sovereign_local_vlm_browser_appliance_adapter.ts";
import {
  F59_API_BASE,
  F59_EVENT_TYPE,
  F59_FEATURE_ID,
  F59_TABLE_NAME,
  F59_WEBARENA_SLA_TARGET,
  isAllowedLocalInferenceEndpoint,
  selectModelTierByVram,
  validateReceiptVerifyInput,
  validateSovereignVlmRunInput,
  validateSovereignVlmUpdateInput,
  type F59ModelTier,
  type F59RunStatus,
  type SovereignVlmResult,
  type SovereignVlmRow,
  type SovereignVlmRunInput,
} from "./sovereign_local_vlm_browser_appliance_schema.ts";

export interface SovereignVlmRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  applianceId: string;
  modelTier: F59ModelTier;
  airGappedVerified: boolean;
  webArenaScore: number;
  webArenaSlaTarget: number;
  webArenaSlaMet: boolean;
  vlmReceiptHmac: string;
  status: F59RunStatus;
  version: number;
  degradedFallbackUsed: boolean;
  payload: SovereignVlmRunInput;
  result: SovereignVlmResult;
  prevChecksum: string;
  auditChecksum: string;
  createdAt: string;
  updatedAt: string;
  idempotentReplay: boolean;
  event: CloudEventEnvelope<Record<string, unknown>>;
  spans: OtelSpanRecord[];
}

export interface SovereignVlmServiceOptions {
  db?: DatabaseSync;
  env?: Record<string, string | undefined>;
  adapter?: SovereignVlmAdapter;
  rateLimiter?: TenantTokenBucketLimiter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  spanBuffer?: OtelSpanRingBuffer;
}

export interface AuditChainVerification {
  valid: boolean;
  count: number;
  brokenAtId: string | null;
  reason: string | null;
}

export interface ReceiptVerification {
  valid: boolean;
  id: string;
  tenantId: string;
  providedHmac: string;
}

export class SovereignVlmServiceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly envelope: Ses2ErrorEnvelope;

  constructor(
    status: number,
    code: string,
    message: string,
    options?: { retryable?: boolean; degradedFallbackUsed?: boolean },
  ) {
    super(message);
    this.name = "SovereignVlmServiceError";
    this.status = status;
    this.code = code;
    this.envelope = buildSes2ErrorEnvelope(code, message, {
      retryable: options?.retryable ?? false,
      degradedFallbackUsed: options?.degradedFallbackUsed ?? false,
    });
  }
}

interface ReceiptMaterial {
  id: string;
  tenantId: string;
  applianceId: string;
  modelTier: string;
  airGappedVerified: boolean;
  webArenaScore: number;
  runtimeAttestationDigest: string;
  payloadHash: string;
}

function buildReceiptCanonicalString(material: ReceiptMaterial): string {
  return canonicalJson({
    id: material.id,
    tenantId: material.tenantId,
    applianceId: material.applianceId,
    modelTier: material.modelTier,
    airGappedVerified: material.airGappedVerified,
    webArenaScore: material.webArenaScore,
    runtimeAttestationDigest: material.runtimeAttestationDigest,
    payloadHash: material.payloadHash,
  });
}

export class SovereignVlmService {
  readonly db: DatabaseSync;
  private readonly env: Record<string, string | undefined>;
  private readonly adapter: SovereignVlmAdapter;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly spanBuffer: OtelSpanRingBuffer;

  constructor(options: SovereignVlmServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.db = options.db ?? getSharedBatch12Db(this.env);
    this.adapter = options.adapter ?? new LocalFirecrackerVlmAdapter();
    this.rateLimiter = options.rateLimiter ?? new TenantTokenBucketLimiter(60, 1);
    this.circuitBreaker = options.circuitBreaker ?? new SlidingWindowCircuitBreaker(5, 30_000);
    this.spanBuffer = options.spanBuffer ?? new OtelSpanRingBuffer(64);
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  private mapRow(row: SovereignVlmRow, idempotentReplay: boolean): SovereignVlmRecord {
    const payload = JSON.parse(row.payload_json) as SovereignVlmRunInput;
    const result = JSON.parse(row.result_json) as SovereignVlmResult;
    const webArenaSlaMet = row.webarena_score >= F59_WEBARENA_SLA_TARGET;
    const airGappedVerified = row.air_gapped_verified === 1;
    const degradedFallbackUsed = row.degraded_fallback_used === 1;
    const event = buildCloudEvent(F59_EVENT_TYPE, F59_API_BASE, row.tenant_id, {
      id: row.id,
      applianceId: row.appliance_id,
      modelTier: row.model_tier,
      airGappedVerified,
      webArenaScore: row.webarena_score,
      webArenaSlaMet,
      degradedFallbackUsed,
      status: row.status,
      version: row.version,
      auditChecksum: row.audit_checksum,
    });

    return {
      id: row.id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      payloadHash: row.payload_hash,
      applianceId: row.appliance_id,
      modelTier: row.model_tier as F59ModelTier,
      airGappedVerified,
      webArenaScore: row.webarena_score,
      webArenaSlaTarget: F59_WEBARENA_SLA_TARGET,
      webArenaSlaMet,
      vlmReceiptHmac: row.vlm_receipt_hmac,
      status: row.status as F59RunStatus,
      version: row.version,
      degradedFallbackUsed,
      payload,
      result,
      prevChecksum: row.prev_checksum,
      auditChecksum: row.audit_checksum,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      idempotentReplay,
      event,
      spans: this.spanBuffer.snapshot(5),
    };
  }

  runAppliance(
    tenantId: string,
    idempotencyKey: string,
    rawInput: unknown,
  ): SovereignVlmRecord {
    const startMs = Date.now();

    if (!this.rateLimiter.consume(tenantId).allowed) {
      throw new SovereignVlmServiceError(
        429,
        "RATE_LIMIT_EXCEEDED",
        `Rate limit exceeded for tenant "${tenantId}".`,
        { retryable: true, degradedFallbackUsed: false },
      );
    }

    if (!this.circuitBreaker.allowRequest()) {
      throw new SovereignVlmServiceError(
        503,
        "CIRCUIT_BREAKER_OPEN",
        "Sovereign Local-VLM appliance circuit breaker is open.",
        { retryable: true, degradedFallbackUsed: true },
      );
    }

    const parsed = validateSovereignVlmRunInput(rawInput);
    if (!parsed.ok) {
      throw new SovereignVlmServiceError(400, parsed.code, parsed.message);
    }
    const input = parsed.value;

    const airGap = isAllowedLocalInferenceEndpoint(input.inferenceEndpoint);
    if (!airGap.allowed) {
      throw new SovereignVlmServiceError(403, "EGRESS_FORBIDDEN_AIRGAPPED", airGap.reason, {
        retryable: false,
        degradedFallbackUsed: false,
      });
    }

    const key = idempotencyKey.trim().length > 0 ? idempotencyKey.trim() : `f59-${randomUUID()}`;
    const payloadJson = canonicalJson(input);
    const payloadHash = sha256Hex(payloadJson);

    const existing = this.db
      .prepare(
        `SELECT * FROM ${F59_TABLE_NAME} WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
      )
      .get(tenantId, key) as unknown as SovereignVlmRow | undefined;

    if (existing !== undefined) {
      if (existing.payload_hash !== payloadHash) {
        throw new SovereignVlmServiceError(
          409,
          "IDEMPOTENCY_CONFLICT",
          `Idempotency key "${key}" was already used with a different payload.`,
        );
      }
      return this.mapRow(existing, true);
    }

    const selection = selectModelTierByVram(input.availableVramGb, input.requestedModelTier);
    let result: SovereignVlmResult;
    try {
      result = this.adapter.execute(input, selection);
      this.circuitBreaker.recordSuccess();
    } catch (err) {
      this.circuitBreaker.recordFailure();
      const message = err instanceof Error ? err.message : "Local VLM execution failed.";
      if (message.startsWith("EGRESS_FORBIDDEN_AIRGAPPED:")) {
        throw new SovereignVlmServiceError(
          403,
          "EGRESS_FORBIDDEN_AIRGAPPED",
          message.slice("EGRESS_FORBIDDEN_AIRGAPPED:".length),
        );
      }
      throw new SovereignVlmServiceError(503, "VLM_RUNTIME_FAILURE", message, {
        retryable: true,
        degradedFallbackUsed: true,
      });
    }

    const id = `f59_${randomUUID()}`;
    const status: F59RunStatus = result.degradedFallbackUsed
      ? "degraded"
      : result.webArenaSlaMet
        ? "verified"
        : "completed";

    const secret = this.getSigningSecret();
    const receiptCanonical = buildReceiptCanonicalString({
      id,
      tenantId,
      applianceId: input.applianceId,
      modelTier: result.modelTier,
      airGappedVerified: result.airGappedVerified,
      webArenaScore: result.webArenaScore,
      runtimeAttestationDigest: result.attestation.runtimeAttestationDigest,
      payloadHash,
    });
    const vlmReceiptHmac = hmacSha256Hex(secret, receiptCanonical);

    const lastRow = this.db
      .prepare(
        `SELECT audit_checksum FROM ${F59_TABLE_NAME} WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(tenantId) as unknown as { audit_checksum: string } | undefined;
    const prevChecksum = lastRow !== undefined ? lastRow.audit_checksum : GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      key,
      payloadHash,
      status,
    );

    const nowIso = new Date().toISOString();
    const resultJson = canonicalJson(result);

    this.db
      .prepare(
        `INSERT INTO ${F59_TABLE_NAME} (
          id, tenant_id, idempotency_key, payload_hash, appliance_id, model_tier,
          air_gapped_verified, webarena_score, vlm_receipt_hmac, status, version,
          payload_json, result_json, prev_checksum, audit_checksum,
          degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        tenantId,
        key,
        payloadHash,
        input.applianceId,
        result.modelTier,
        result.airGappedVerified ? 1 : 0,
        result.webArenaScore,
        vlmReceiptHmac,
        status,
        1,
        payloadJson,
        resultJson,
        prevChecksum,
        auditChecksum,
        result.degradedFallbackUsed ? 1 : 0,
        nowIso,
        nowIso,
      );

    const latencyMs = Math.max(0, Date.now() - startMs);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F59_FEATURE_ID,
      operation: "run",
      units: 1,
      latencyMs,
    });
    this.spanBuffer.record({
      featureId: F59_FEATURE_ID,
      operation: "run",
      tenantId,
      status: "ok",
      durationMs: latencyMs,
      attributes: {
        applianceId: input.applianceId,
        modelTier: result.modelTier,
        airGappedVerified: result.airGappedVerified,
        degradedFallbackUsed: result.degradedFallbackUsed,
        webArenaScore: result.webArenaScore,
      },
    });

    const inserted = this.db
      .prepare(`SELECT * FROM ${F59_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as SovereignVlmRow | undefined;

    if (inserted === undefined) {
      throw new SovereignVlmServiceError(500, "PERSISTENCE_ERROR", "Failed to read persisted run.");
    }
    return this.mapRow(inserted, false);
  }

  getById(tenantId: string, id: string): SovereignVlmRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM ${F59_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as SovereignVlmRow | undefined;
    if (row === undefined) {
      return null;
    }
    return this.mapRow(row, false);
  }

  listByTenant(tenantId: string, limit = 50): SovereignVlmRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM ${F59_TABLE_NAME} WHERE tenant_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as SovereignVlmRow[];
    return rows.map((row) => this.mapRow(row, false));
  }

  updateById(tenantId: string, id: string, rawInput: unknown): SovereignVlmRecord {
    const startMs = Date.now();
    const parsed = validateSovereignVlmUpdateInput(rawInput);
    if (!parsed.ok) {
      throw new SovereignVlmServiceError(400, parsed.code, parsed.message);
    }
    const input = parsed.value;

    const existing = this.db
      .prepare(`SELECT * FROM ${F59_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as SovereignVlmRow | undefined;
    if (existing === undefined) {
      throw new SovereignVlmServiceError(404, "NOT_FOUND", `Run "${id}" not found for tenant.`);
    }

    if (existing.version !== input.expectedVersion) {
      throw new SovereignVlmServiceError(
        409,
        "OPTIMISTIC_LOCK_CONFLICT",
        `Version mismatch for run "${id}": expected ${input.expectedVersion}, found ${existing.version}.`,
      );
    }

    const currentPayload = JSON.parse(existing.payload_json) as SovereignVlmRunInput;
    const currentResult = JSON.parse(existing.result_json) as SovereignVlmResult;

    const nextPayload: SovereignVlmRunInput = {
      applianceId: currentPayload.applianceId,
      inferenceEndpoint: currentPayload.inferenceEndpoint,
      backend: currentPayload.backend,
      availableVramGb: currentPayload.availableVramGb,
      taskPrompt: input.taskPrompt ?? currentPayload.taskPrompt,
      targetUrl: currentPayload.targetUrl,
    };
    if (currentPayload.requestedModelTier !== undefined) {
      nextPayload.requestedModelTier = currentPayload.requestedModelTier;
    }
    if (input.webArenaScore !== undefined) {
      nextPayload.webArenaScore = input.webArenaScore;
    } else if (currentPayload.webArenaScore !== undefined) {
      nextPayload.webArenaScore = currentPayload.webArenaScore;
    }
    if (currentPayload.firecrackerKernelSha256 !== undefined) {
      nextPayload.firecrackerKernelSha256 = currentPayload.firecrackerKernelSha256;
    }
    if (currentPayload.ociImageDigest !== undefined) {
      nextPayload.ociImageDigest = currentPayload.ociImageDigest;
    }
    if (currentPayload.metadata !== undefined) {
      nextPayload.metadata = currentPayload.metadata;
    }

    const nextScore = input.webArenaScore ?? existing.webarena_score;
    const nextStatus: F59RunStatus = input.status ?? (existing.status as F59RunStatus);
    const nextResult: SovereignVlmResult = {
      inferenceEndpoint: currentResult.inferenceEndpoint,
      backend: currentResult.backend,
      modelTier: currentResult.modelTier,
      requestedModelTier: currentResult.requestedModelTier,
      availableVramGb: currentResult.availableVramGb,
      airGappedVerified: currentResult.airGappedVerified,
      webArenaScore: nextScore,
      webArenaSlaTarget: F59_WEBARENA_SLA_TARGET,
      webArenaSlaMet: nextScore >= F59_WEBARENA_SLA_TARGET,
      degradedFallbackUsed: currentResult.degradedFallbackUsed,
      downgradeReason: currentResult.downgradeReason,
      attestation: currentResult.attestation,
      executedSteps: currentResult.executedSteps,
      actionSummary: currentResult.actionSummary,
    };

    const nextPayloadJson = canonicalJson(nextPayload);
    const nextPayloadHash = sha256Hex(nextPayloadJson);
    const nextResultJson = canonicalJson(nextResult);
    const nextVersion = existing.version + 1;
    const nowIso = new Date().toISOString();

    const secret = this.getSigningSecret();
    const nextReceiptHmac = hmacSha256Hex(
      secret,
      buildReceiptCanonicalString({
        id: existing.id,
        tenantId: existing.tenant_id,
        applianceId: existing.appliance_id,
        modelTier: existing.model_tier,
        airGappedVerified: existing.air_gapped_verified === 1,
        webArenaScore: nextScore,
        runtimeAttestationDigest: nextResult.attestation.runtimeAttestationDigest,
        payloadHash: nextPayloadHash,
      }),
    );

    const nextAuditChecksum = computeAuditChecksum(
      existing.prev_checksum,
      existing.tenant_id,
      existing.idempotency_key,
      nextPayloadHash,
      nextStatus,
    );

    const updateResult = this.db
      .prepare(
        `UPDATE ${F59_TABLE_NAME}
         SET payload_hash = ?, webarena_score = ?, vlm_receipt_hmac = ?, status = ?,
             version = ?, payload_json = ?, result_json = ?, audit_checksum = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND version = ?`,
      )
      .run(
        nextPayloadHash,
        nextScore,
        nextReceiptHmac,
        nextStatus,
        nextVersion,
        nextPayloadJson,
        nextResultJson,
        nextAuditChecksum,
        nowIso,
        id,
        tenantId,
        input.expectedVersion,
      );

    if (Number(updateResult.changes) === 0) {
      throw new SovereignVlmServiceError(
        409,
        "OPTIMISTIC_LOCK_CONFLICT",
        `Concurrent modification detected for run "${id}".`,
      );
    }

    const latencyMs = Math.max(0, Date.now() - startMs);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F59_FEATURE_ID,
      operation: "update",
      units: 1,
      latencyMs,
    });
    this.spanBuffer.record({
      featureId: F59_FEATURE_ID,
      operation: "update",
      tenantId,
      status: "ok",
      durationMs: latencyMs,
      attributes: { id, version: nextVersion, status: nextStatus },
    });

    const updated = this.db
      .prepare(`SELECT * FROM ${F59_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as SovereignVlmRow | undefined;
    if (updated === undefined) {
      throw new SovereignVlmServiceError(500, "PERSISTENCE_ERROR", "Failed to read updated run.");
    }
    return this.mapRow(updated, false);
  }

  verifyReceipt(tenantId: string, rawInput: unknown): ReceiptVerification {
    const parsed = validateReceiptVerifyInput(rawInput);
    if (!parsed.ok) {
      throw new SovereignVlmServiceError(400, parsed.code, parsed.message);
    }
    const { id, receiptHmac } = parsed.value;

    const row = this.db
      .prepare(`SELECT * FROM ${F59_TABLE_NAME} WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .get(id, tenantId) as unknown as SovereignVlmRow | undefined;
    if (row === undefined) {
      throw new SovereignVlmServiceError(404, "NOT_FOUND", `Run "${id}" not found for tenant.`);
    }

    const result = JSON.parse(row.result_json) as SovereignVlmResult;
    const secret = this.getSigningSecret();
    const canonical = buildReceiptCanonicalString({
      id: row.id,
      tenantId: row.tenant_id,
      applianceId: row.appliance_id,
      modelTier: row.model_tier,
      airGappedVerified: row.air_gapped_verified === 1,
      webArenaScore: row.webarena_score,
      runtimeAttestationDigest: result.attestation.runtimeAttestationDigest,
      payloadHash: row.payload_hash,
    });

    const valid =
      verifyHmacSha256Hex(secret, canonical, receiptHmac) &&
      row.vlm_receipt_hmac === receiptHmac;

    return {
      valid,
      id: row.id,
      tenantId: row.tenant_id,
      providedHmac: receiptHmac,
    };
  }

  verifyAuditChain(tenantId: string): AuditChainVerification {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${F59_TABLE_NAME} WHERE tenant_id = ? ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as SovereignVlmRow[];

    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      let recomputedPayloadHash: string;
      try {
        const parsedPayload = JSON.parse(row.payload_json) as unknown;
        recomputedPayloadHash = sha256Hex(canonicalJson(parsedPayload));
      } catch {
        return {
          valid: false,
          count: rows.length,
          brokenAtId: row.id,
          reason: `Malformed payload_json for row "${row.id}".`,
        };
      }

      if (recomputedPayloadHash !== row.payload_hash) {
        return {
          valid: false,
          count: rows.length,
          brokenAtId: row.id,
          reason: `payload_hash mismatch for row "${row.id}".`,
        };
      }

      if (row.prev_checksum !== expectedPrev) {
        return {
          valid: false,
          count: rows.length,
          brokenAtId: row.id,
          reason: `prev_checksum mismatch for row "${row.id}".`,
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
          count: rows.length,
          brokenAtId: row.id,
          reason: `audit_checksum mismatch for row "${row.id}".`,
        };
      }

      expectedPrev = row.audit_checksum;
    }

    return {
      valid: true,
      count: rows.length,
      brokenAtId: null,
      reason: null,
    };
  }

  getHealth(): {
    featureId: string;
    status: "ok";
    spans: OtelSpanRecord[];
  } {
    return {
      featureId: F59_FEATURE_ID,
      status: "ok",
      spans: this.spanBuffer.snapshot(5),
    };
  }
}
