import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch9FeatureFlag,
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
} from "../../server/prod/batch9-runtime.ts";
import { BlindFillVaultRepository } from "./zero_exposure_credential_injection_vault_adapter.ts";
import {
  F45_CONTRACT,
  F45_EVENT_TYPE,
  F45_FEATURE_ID,
  type BlindFillCdpInstruction,
  type BlindFillMaskBox,
  type BlindFillVaultRecord,
  type CreateBlindFillInput,
} from "./zero_exposure_credential_injection_vault_schema.ts";

const AES_GCM_IV_BYTES = 12;
const AES_GCM_AUTH_TAG_BYTES = 16;

export class BlindFillVaultService {
  private readonly db: DatabaseSync;
  private readonly repo: BlindFillVaultRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new BlindFillVaultRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  private deriveVaultKey(): Buffer {
    return createHash("sha256")
      .update(`${this.getSigningSecret()}:f45-aes-256-gcm-vault-v1`, "utf8")
      .digest();
  }

  encryptForVault(credentialPlaintext: string, tenantId: string, secretRef: string): string {
    const key = this.deriveVaultKey();
    const iv = randomBytes(AES_GCM_IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`${tenantId}:${secretRef}`, "utf8"));
    const encrypted = Buffer.concat([
      cipher.update(credentialPlaintext, "utf8"),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([iv, authTag, encrypted]).toString("base64");
  }

  decryptFromVault(vaultCiphertextB64: string, tenantId: string, secretRef: string): string {
    const packed = Buffer.from(vaultCiphertextB64, "base64");
    if (packed.length < AES_GCM_IV_BYTES + AES_GCM_AUTH_TAG_BYTES + 1) {
      throw new Error("INVALID_VAULT_CIPHERTEXT");
    }
    const iv = packed.subarray(0, AES_GCM_IV_BYTES);
    const authTag = packed.subarray(AES_GCM_IV_BYTES, AES_GCM_IV_BYTES + AES_GCM_AUTH_TAG_BYTES);
    const ciphertext = packed.subarray(AES_GCM_IV_BYTES + AES_GCM_AUTH_TAG_BYTES);
    const key = this.deriveVaultKey();
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(`${tenantId}:${secretRef}`, "utf8"));
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  }

  signInjectionReceipt(tenantId: string, secretRef: string, targetOrigin: string): string {
    const normalizedOrigin = new URL(targetOrigin).origin;
    return hmacSha256Hex(this.getSigningSecret(), `${tenantId}:${secretRef}:${normalizedOrigin}`);
  }

  verifyInjectionReceipt(
    tenantId: string,
    secretRef: string,
    targetOrigin: string,
    receiptHex: string,
  ): boolean {
    const normalizedOrigin = new URL(targetOrigin).origin;
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${secretRef}:${normalizedOrigin}`,
      receiptHex,
    );
  }

  createInjection(
    tenantId: string,
    input: CreateBlindFillInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: BlindFillVaultRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    const normalizedOrigin = new URL(input.targetOrigin).origin;
    const credentialDigest = sha256Hex(input.credentialPlaintext);

    // Strictly redacted payload: credentialPlaintext is never stored in payload_json, logs, or events.
    const redactedPayload: Record<string, unknown> = {
      schemaVersion: input.schemaVersion,
      idempotencyKey: input.idempotencyKey,
      secretRef: input.secretRef,
      targetOrigin: normalizedOrigin,
      fieldSelector: input.fieldSelector,
      credentialRedacted: true,
      credentialLength: input.credentialPlaintext.length,
      credentialDigest,
      echoedFieldBbox: input.echoedFieldBbox ?? null,
      simulateVaultDegraded: Boolean(input.simulateVaultDegraded),
    };

    const payloadHash = sha256Hex(canonicalJson(redactedPayload));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return { status: 409, error: "IDEMPOTENCY_KEY_CONFLICT" };
      }
      return {
        status: 200,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F45_EVENT_TYPE, `/tenants/${tenantId}/${F45_FEATURE_ID}`, tenantId, {
          id: existing.id,
          secretRef: existing.secretRef,
          targetOrigin: existing.targetOrigin,
          zeroSecretsInLlmLogs: true,
          replayed: true,
        }),
      };
    }

    if (input.simulateVaultDegraded || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      const ses2 = buildSes2ErrorEnvelope(
        "CORE_F45",
        "Blind-fill vault enclave unreachable; aborted credential injection without exposing plaintext",
        { retryable: true, degradedFallbackUsed: true },
      );
      return { status: 503, error: ses2.code, ses2 };
    }

    const vaultCiphertextB64 = this.encryptForVault(
      input.credentialPlaintext,
      tenantId,
      input.secretRef,
    );
    const injectionReceiptHmac = this.signInjectionReceipt(
      tenantId,
      input.secretRef,
      normalizedOrigin,
    );

    const cdpInstruction: BlindFillCdpInstruction = {
      method: "Input.insertText",
      params: {
        text: input.secretRef,
      },
      targetOrigin: normalizedOrigin,
      fieldSelector: input.fieldSelector,
      boundOriginStrict: true,
    };

    const maskBox: BlindFillMaskBox | null = input.echoedFieldBbox
      ? {
          x: input.echoedFieldBbox.x,
          y: input.echoedFieldBbox.y,
          w: input.echoedFieldBbox.w,
          h: input.echoedFieldBbox.h,
          fill: "#000000",
          reason: "echoed_field_redaction",
        }
      : null;

    const durationMs = Number((performance.now() - startMs).toFixed(3));
    const nowIso = new Date().toISOString();
    const id = `f45_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const status = "injected";
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: BlindFillVaultRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      secretRef: input.secretRef,
      targetOrigin: normalizedOrigin,
      vaultCiphertextB64,
      injectionReceiptHmac,
      status,
      version: 1,
      payload: redactedPayload,
      result: {
        contract: F45_CONTRACT,
        zeroSecretsInLlmLogs: true,
        encryptionAlgorithm: "aes-256-gcm",
        ivLengthBytes: AES_GCM_IV_BYTES,
        authTagLengthBytes: AES_GCM_AUTH_TAG_BYTES,
        cdpInstruction,
        maskBox,
        maskApplied: maskBox !== null,
        blindFillEnabled: evaluateBatch9FeatureFlag("r15.f45.zero_exposure_blind_fill"),
      },
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.repo.insert(record);
    this.circuitBreaker.recordSuccess();
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F45_FEATURE_ID,
      operation: "blind_fill.inject_credential",
      units: 1,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F45_FEATURE_ID,
      operation: "blind_fill.inject_credential",
      tenantId,
      status: "ok",
      durationMs,
      attributes: {
        secretRef: input.secretRef,
        targetOrigin: normalizedOrigin,
        zeroSecretsInLlmLogs: true,
        maskApplied: maskBox !== null,
      },
    });

    const event = buildCloudEvent(F45_EVENT_TYPE, `/tenants/${tenantId}/${F45_FEATURE_ID}`, tenantId, {
      id: record.id,
      secretRef: record.secretRef,
      targetOrigin: record.targetOrigin,
      zeroSecretsInLlmLogs: true,
      maskApplied: maskBox !== null,
    });
    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): BlindFillVaultRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: BlindFillVaultRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
  ): { status: 200; record: BlindFillVaultRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { status: 404, error: "NOT_FOUND" };
    }
    const updated = this.repo.updateWithOptimisticLock(
      tenantId,
      id,
      expectedVersion,
      status,
      new Date().toISOString(),
    );
    if (!updated) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    return { status: 200, record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenAtId: string | null } {
    const records = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const rec of records) {
      const recomputed = computeAuditChecksum(
        expectedPrev,
        rec.tenantId,
        rec.idempotencyKey,
        rec.payloadHash,
        "injected",
      );
      if (rec.prevChecksum !== expectedPrev || rec.auditChecksum !== recomputed) {
        return { valid: false, count: records.length, brokenAtId: rec.id };
      }
      expectedPrev = rec.auditChecksum;
    }
    return { valid: true, count: records.length, brokenAtId: null };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F45_FEATURE_ID,
      contract: F45_CONTRACT,
      circuitBreakerState: this.circuitBreaker.getState(),
      spanBufferSize: this.spanBuffer.size(),
      zeroSecretsInLlmLogs: true,
      encryptionAlgorithm: "aes-256-gcm",
    };
  }
}
