import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  aes256GcmDecrypt,
  aes256GcmEncrypt,
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  getValidatedSigningSecret,
  hmacSha256Hex,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type AesGcmEnvelope,
  type CircuitState,
  type CloudEventEnvelope,
} from "../../server/prod/batch1-runtime.ts";
import { ZeroKnowledgeVaultRepository } from "./zero_knowledge_bot_login_2fa_vault_adapter.ts";
import {
  CreateVaultEntrySchema,
  F03_API_BASE,
  F03_EVENT_TYPE,
  F03_FEATURE_ID,
  GenerateTotpSchema,
  UpdateVaultEntrySchema,
  type TotpTokenResult,
  type VaultEncryptedSecretBundle,
  type VaultEntryRecord,
  type VaultEntryStatus,
  type VaultMetadataPayload,
  type VaultPublicDto,
} from "./zero_knowledge_bot_login_2fa_vault_schema.ts";

export const VAULT_SECRET_ENV_NAME = "ADVANCE_GROK_VAULT_SECRET" as const;
const TOTP_STEP_SECONDS = 30;

export class VaultServiceError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryAfterSec?: number;
  public readonly details?: unknown;

  constructor(status: number, code: string, message: string, retryAfterSec?: number, details?: unknown) {
    super(message);
    this.name = "VaultServiceError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
    this.details = details;
  }
}

export interface ZeroKnowledgeVaultServiceOptions {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  rateLimiter?: TenantTokenBucketLimiter;
}

export interface VaultHealthResult {
  ok: boolean;
  featureId: typeof F03_FEATURE_ID;
  tenantId: string;
  circuitState: CircuitState;
  vaultKeyConfigured: boolean;
  timestamp: string;
}

export interface VaultCreateResult {
  status: 200 | 201;
  replayed: boolean;
  entry: VaultPublicDto;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export interface VaultUpdateResult {
  entry: VaultPublicDto;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export interface VaultTotpResponse {
  totp: TotpTokenResult;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export interface VaultDeleteResult {
  deleted: true;
  id: string;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

function parseMetadataJson(raw: string): VaultMetadataPayload {
  const parsed = JSON.parse(raw) as Partial<VaultMetadataPayload>;
  return {
    siteDomain: typeof parsed.siteDomain === "string" ? parsed.siteDomain : "",
    username: typeof parsed.username === "string" ? parsed.username : "",
    hasTotp: Boolean(parsed.hasTotp),
    keyFingerprint: typeof parsed.keyFingerprint === "string" ? parsed.keyFingerprint : "",
  };
}

function toPublicDto(record: VaultEntryRecord): VaultPublicDto {
  const meta = parseMetadataJson(record.payload_json);
  return {
    id: record.id,
    tenantId: record.tenant_id,
    idempotencyKey: record.idempotency_key,
    siteDomain: meta.siteDomain,
    username: meta.username,
    hasTotp: meta.hasTotp,
    keyFingerprint: meta.keyFingerprint,
    lamportClock: record.lamport_clock,
    status: record.status,
    version: record.version,
    prevChecksum: record.prev_checksum,
    auditChecksum: record.audit_checksum,
    degradedFallbackUsed: record.degraded_fallback_used === 1,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}

function parseAesEnvelope(raw: string): AesGcmEnvelope {
  const parsed = JSON.parse(raw) as Partial<AesGcmEnvelope>;
  if (
    parsed.alg !== "aes-256-gcm" ||
    typeof parsed.ivHex !== "string" ||
    typeof parsed.tagHex !== "string" ||
    typeof parsed.ciphertextHex !== "string" ||
    typeof parsed.keyFingerprint !== "string"
  ) {
    throw new VaultServiceError(500, "VAULT_CIPHERTEXT_CORRUPTED", "Stored vault ciphertext envelope is invalid.");
  }
  return {
    alg: "aes-256-gcm",
    ivHex: parsed.ivHex,
    tagHex: parsed.tagHex,
    ciphertextHex: parsed.ciphertextHex,
    keyFingerprint: parsed.keyFingerprint,
  };
}

export function generateRfc6238HmacSha256Totp(
  entryId: string,
  totpSeed: string,
  timestampMs = Date.now(),
  stepSeconds = TOTP_STEP_SECONDS,
): TotpTokenResult {
  const epochSeconds = Math.floor(timestampMs / 1000);
  const counter = Math.floor(epochSeconds / stepSeconds);
  const digestHex = hmacSha256Hex(totpSeed, String(counter));
  const digest = Buffer.from(digestHex, "hex");
  const lastByte = digest[digest.length - 1] ?? 0;
  const offset = lastByte & 0x0f;
  const b0 = digest[offset] ?? 0;
  const b1 = digest[offset + 1] ?? 0;
  const b2 = digest[offset + 2] ?? 0;
  const b3 = digest[offset + 3] ?? 0;
  const binaryCode = ((b0 & 0x7f) << 24) | ((b1 & 0xff) << 16) | ((b2 & 0xff) << 8) | (b3 & 0xff);
  const code = String(binaryCode % 1_000_000).padStart(6, "0");
  const remainingSeconds = stepSeconds - (epochSeconds % stepSeconds);
  const expiresAt = new Date((counter + 1) * stepSeconds * 1000).toISOString();

  return {
    entryId,
    code,
    stepSeconds,
    expiresAt,
    remainingSeconds,
  };
}

export class ZeroKnowledgeVaultService {
  private readonly db: DatabaseSync;
  private readonly repo: ZeroKnowledgeVaultRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;

  constructor(options: ZeroKnowledgeVaultServiceOptions) {
    this.db = options.db;
    this.repo = new ZeroKnowledgeVaultRepository(options.db);
    this.env = options.env ?? process.env;
    this.circuitBreaker = options.circuitBreaker ?? new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = options.rateLimiter ?? new TenantTokenBucketLimiter(30, 10);
  }

  private requireVaultSecret(): string {
    try {
      return getValidatedSigningSecret(VAULT_SECRET_ENV_NAME, this.env);
    } catch (error) {
      this.circuitBreaker.recordFailure();
      const message = error instanceof Error ? error.message : "Vault encryption secret is unavailable.";
      throw new VaultServiceError(500, "VAULT_SECRET_UNAVAILABLE", message);
    }
  }

  private enforceRateLimit(tenantId: string): void {
    const decision = this.rateLimiter.consume(tenantId, 1);
    if (!decision.allowed) {
      throw new VaultServiceError(
        429,
        "RATE_LIMIT_EXCEEDED",
        `Rate limit exceeded for tenant. Retry after ${decision.retryAfterSec}s.`,
        decision.retryAfterSec,
      );
    }
  }

  private enforceCircuitBreaker(): void {
    if (!this.circuitBreaker.allowRequest()) {
      throw new VaultServiceError(503, "CIRCUIT_BREAKER_OPEN", "Vault service circuit breaker is temporarily open.");
    }
  }

  public health(tenantId: string): VaultHealthResult {
    let vaultKeyConfigured = false;
    try {
      getValidatedSigningSecret(VAULT_SECRET_ENV_NAME, this.env);
      vaultKeyConfigured = true;
    } catch {
      vaultKeyConfigured = false;
    }

    return {
      ok: vaultKeyConfigured && this.circuitBreaker.getState() !== "open",
      featureId: F03_FEATURE_ID,
      tenantId,
      circuitState: this.circuitBreaker.getState(),
      vaultKeyConfigured,
      timestamp: new Date().toISOString(),
    };
  }

  public listEntries(tenantId: string): VaultPublicDto[] {
    const startedAt = performance.now();
    this.enforceRateLimit(tenantId);
    const records = this.repo.listByTenant(tenantId);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F03_FEATURE_ID,
      operation: "list",
      units: 1,
      latencyMs: performance.now() - startedAt,
    });
    return records.map(toPublicDto);
  }

  public getEntry(tenantId: string, entryId: string): VaultPublicDto {
    const startedAt = performance.now();
    this.enforceRateLimit(tenantId);
    const record = this.repo.findById(tenantId, entryId);
    if (!record) {
      throw new VaultServiceError(404, "VAULT_ENTRY_NOT_FOUND", "Vault entry not found.");
    }
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F03_FEATURE_ID,
      operation: "read",
      units: 1,
      latencyMs: performance.now() - startedAt,
    });
    return toPublicDto(record);
  }

  public createEntry(tenantId: string, rawInput: unknown): VaultCreateResult {
    const startedAt = performance.now();
    this.enforceRateLimit(tenantId);
    this.enforceCircuitBreaker();

    const parsed = CreateVaultEntrySchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new VaultServiceError(400, "VALIDATION_ERROR", "Invalid vault entry payload.", undefined, parsed.error.issues);
    }

    const input = parsed.data;
    const payloadHash = sha256Hex(
      canonicalJson({
        schemaVersion: input.schemaVersion,
        siteDomain: input.siteDomain,
        username: input.username,
        secretPayload: input.secretPayload,
        totpSeed: input.totpSeed ?? null,
        lamportClock: input.lamportClock,
      }),
    );

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        throw new VaultServiceError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key was already used with a different payload.",
        );
      }
      const dto = toPublicDto(existing);
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F03_FEATURE_ID,
        operation: "create_replay",
        units: 1,
        latencyMs: performance.now() - startedAt,
      });
      return {
        status: 200,
        replayed: true,
        entry: dto,
        event: buildCloudEvent(F03_EVENT_TYPE, F03_API_BASE, tenantId, {
          action: "replayed",
          entryId: dto.id,
          siteDomain: dto.siteDomain,
          version: dto.version,
          lamportClock: dto.lamportClock,
        }),
      };
    }

    const vaultSecret = this.requireVaultSecret();
    const secretBundle: VaultEncryptedSecretBundle = {
      secretPayload: input.secretPayload,
      ...(input.totpSeed !== undefined ? { totpSeed: input.totpSeed } : {}),
    };

    const envelope = aes256GcmEncrypt(vaultSecret, JSON.stringify(secretBundle));
    const metadata: VaultMetadataPayload = {
      siteDomain: input.siteDomain,
      username: input.username,
      hasTotp: input.totpSeed !== undefined,
      keyFingerprint: envelope.keyFingerprint,
    };

    const nowIso = new Date().toISOString();
    const id = `vlt_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const status: VaultEntryStatus = "active";
    const auditChecksum = computeAuditChecksum(prevChecksum, tenantId, input.idempotencyKey, payloadHash, status);

    const created = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      lamportClock: input.lamportClock,
      status,
      version: 1,
      payloadJson: JSON.stringify(metadata),
      encryptedBlobJson: JSON.stringify(envelope),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    this.circuitBreaker.recordSuccess();
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F03_FEATURE_ID,
      operation: "create",
      units: 1,
      latencyMs: performance.now() - startedAt,
    });

    const dto = toPublicDto(created);
    return {
      status: 201,
      replayed: false,
      entry: dto,
      event: buildCloudEvent(F03_EVENT_TYPE, F03_API_BASE, tenantId, {
        action: "created",
        entryId: dto.id,
        siteDomain: dto.siteDomain,
        version: dto.version,
        lamportClock: dto.lamportClock,
      }),
    };
  }

  public generateTotp(tenantId: string, rawInput: unknown): VaultTotpResponse {
    const startedAt = performance.now();
    this.enforceRateLimit(tenantId);
    this.enforceCircuitBreaker();

    const parsed = GenerateTotpSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new VaultServiceError(400, "VALIDATION_ERROR", "Invalid TOTP generation request.", undefined, parsed.error.issues);
    }

    const input = parsed.data;
    const record = this.repo.findById(tenantId, input.entryId);
    if (!record) {
      throw new VaultServiceError(404, "VAULT_ENTRY_NOT_FOUND", "Vault entry not found.");
    }
    if (record.status === "revoked") {
      throw new VaultServiceError(409, "VAULT_ENTRY_REVOKED", "Cannot generate TOTP for a revoked vault entry.");
    }

    const vaultSecret = this.requireVaultSecret();
    const envelope = parseAesEnvelope(record.encrypted_blob_json);
    let decryptedBundle: VaultEncryptedSecretBundle;
    try {
      const plaintext = aes256GcmDecrypt(vaultSecret, envelope);
      decryptedBundle = JSON.parse(plaintext) as VaultEncryptedSecretBundle;
    } catch {
      this.circuitBreaker.recordFailure();
      throw new VaultServiceError(500, "VAULT_DECRYPT_FAILED", "Unable to decrypt vault entry.");
    }

    if (!decryptedBundle.totpSeed) {
      throw new VaultServiceError(400, "TOTP_NOT_CONFIGURED", "Vault entry does not have a TOTP seed configured.");
    }

    const totp = generateRfc6238HmacSha256Totp(record.id, decryptedBundle.totpSeed, input.timestampMs);
    this.circuitBreaker.recordSuccess();
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F03_FEATURE_ID,
      operation: "generate_totp",
      units: 1,
      latencyMs: performance.now() - startedAt,
    });

    return {
      totp,
      event: buildCloudEvent(F03_EVENT_TYPE, `${F03_API_BASE}/totp`, tenantId, {
        action: "totp_generated",
        entryId: record.id,
        stepSeconds: totp.stepSeconds,
        expiresAt: totp.expiresAt,
      }),
    };
  }

  public updateEntry(tenantId: string, entryId: string, rawInput: unknown): VaultUpdateResult {
    const startedAt = performance.now();
    this.enforceRateLimit(tenantId);
    this.enforceCircuitBreaker();

    const parsed = UpdateVaultEntrySchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new VaultServiceError(400, "VALIDATION_ERROR", "Invalid vault update payload.", undefined, parsed.error.issues);
    }

    const input = parsed.data;
    if (input.secretPayload === undefined && input.status === undefined) {
      throw new VaultServiceError(400, "VALIDATION_ERROR", "At least one of secretPayload or status must be provided.");
    }

    const existing = this.repo.findById(tenantId, entryId);
    if (!existing) {
      throw new VaultServiceError(404, "VAULT_ENTRY_NOT_FOUND", "Vault entry not found.");
    }

    if (input.lamportClock <= existing.lamport_clock) {
      throw new VaultServiceError(
        409,
        "LAMPORT_CLOCK_REGRESSION",
        `Regressive Lamport clock rejected (received ${input.lamportClock}, current ${existing.lamport_clock}).`,
      );
    }

    if (input.expectedVersion !== existing.version) {
      throw new VaultServiceError(
        409,
        "OPTIMISTIC_LOCK_CONFLICT",
        `Stale version rejected (expected ${input.expectedVersion}, current ${existing.version}).`,
      );
    }

    const existingMetadata = parseMetadataJson(existing.payload_json);
    let nextEncryptedBlobJson = existing.encrypted_blob_json;
    let nextKeyFingerprint = existingMetadata.keyFingerprint;

    if (input.secretPayload !== undefined) {
      const vaultSecret = this.requireVaultSecret();
      const existingEnvelope = parseAesEnvelope(existing.encrypted_blob_json);
      let existingBundle: VaultEncryptedSecretBundle;
      try {
        existingBundle = JSON.parse(aes256GcmDecrypt(vaultSecret, existingEnvelope)) as VaultEncryptedSecretBundle;
      } catch {
        this.circuitBreaker.recordFailure();
        throw new VaultServiceError(500, "VAULT_DECRYPT_FAILED", "Unable to decrypt existing vault entry for rotation.");
      }

      const rotatedBundle: VaultEncryptedSecretBundle = {
        secretPayload: input.secretPayload,
        ...(existingBundle.totpSeed !== undefined ? { totpSeed: existingBundle.totpSeed } : {}),
      };
      const nextEnvelope = aes256GcmEncrypt(vaultSecret, JSON.stringify(rotatedBundle));
      nextEncryptedBlobJson = JSON.stringify(nextEnvelope);
      nextKeyFingerprint = nextEnvelope.keyFingerprint;
    }

    const nextStatus: VaultEntryStatus =
      input.status ?? (input.secretPayload !== undefined ? "rotated" : existing.status);

    const nextMetadata: VaultMetadataPayload = {
      siteDomain: existingMetadata.siteDomain,
      username: existingMetadata.username,
      hasTotp: existingMetadata.hasTotp,
      keyFingerprint: nextKeyFingerprint,
    };

    const nextPayloadHash = sha256Hex(
      canonicalJson({
        entryId: existing.id,
        lamportClock: input.lamportClock,
        status: nextStatus,
        rotatedSecret: input.secretPayload !== undefined,
        keyFingerprint: nextKeyFingerprint,
      }),
    );

    const prevChecksum = existing.audit_checksum;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotency_key,
      nextPayloadHash,
      nextStatus,
    );

    const updated = this.repo.updateWithOptimisticLock({
      id: existing.id,
      tenantId,
      expectedVersion: input.expectedVersion,
      payloadHash: nextPayloadHash,
      lamportClock: input.lamportClock,
      status: nextStatus,
      payloadJson: JSON.stringify(nextMetadata),
      encryptedBlobJson: nextEncryptedBlobJson,
      prevChecksum,
      auditChecksum,
      updatedAt: new Date().toISOString(),
    });

    if (!updated) {
      throw new VaultServiceError(409, "OPTIMISTIC_LOCK_CONFLICT", "Concurrent modification detected.");
    }

    this.circuitBreaker.recordSuccess();
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F03_FEATURE_ID,
      operation: "update",
      units: 1,
      latencyMs: performance.now() - startedAt,
    });

    const dto = toPublicDto(updated);
    return {
      entry: dto,
      event: buildCloudEvent(F03_EVENT_TYPE, `${F03_API_BASE}/${dto.id}`, tenantId, {
        action: "updated",
        entryId: dto.id,
        status: dto.status,
        version: dto.version,
        lamportClock: dto.lamportClock,
      }),
    };
  }

  public deleteEntry(tenantId: string, entryId: string): VaultDeleteResult {
    const startedAt = performance.now();
    this.enforceRateLimit(tenantId);

    const deleted = this.repo.deleteById(tenantId, entryId);
    if (!deleted) {
      throw new VaultServiceError(404, "VAULT_ENTRY_NOT_FOUND", "Vault entry not found.");
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F03_FEATURE_ID,
      operation: "delete",
      units: 1,
      latencyMs: performance.now() - startedAt,
    });

    return {
      deleted: true,
      id: entryId,
      event: buildCloudEvent(F03_EVENT_TYPE, `${F03_API_BASE}/${entryId}`, tenantId, {
        action: "deleted",
        entryId,
      }),
    };
  }
}
