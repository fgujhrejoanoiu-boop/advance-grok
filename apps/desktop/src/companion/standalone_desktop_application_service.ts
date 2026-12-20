import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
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
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../../../server/prod/batch8-runtime.ts";
import { DesktopCompanionRepository } from "./standalone_desktop_application_adapter.ts";
import {
  F39_CONTRACT,
  F39_EVENT_TYPE,
  F39_FEATURE_ID,
  type DesktopProfileRecord,
  type DesktopProfileRow,
  type DesktopProfileStatus,
  type OfflineReconciliationState,
  type ParsedCreateDesktopProfile,
  type PlatformOs,
  type TauriNativeCapabilities,
  type UpdateDesktopProfileInput,
  type UpdaterManifest,
  type VerifyUpdaterInput,
} from "./standalone_desktop_application_schema.ts";

interface VaultCipherEnvelope {
  alg: "aes-256-gcm";
  ivB64: string;
  tagB64: string;
  ctB64: string;
  fingerprint: string;
}

export interface DesktopServiceResult<T> {
  ok: boolean;
  status: number;
  body: T;
  replayed?: boolean;
}

export interface CreateDesktopProfileResponse {
  profile: DesktopProfileRecord;
  updaterManifest: UpdaterManifest;
  event: CloudEventEnvelope<DesktopProfileRecord>;
  replayed: boolean;
  usageTotal: number;
}

export interface VerifyAuditResponse {
  featureId: typeof F39_FEATURE_ID;
  tenantId: string;
  valid: boolean;
  recordCount: number;
  brokenAtId: string | null;
  headChecksum: string;
}

export interface VerifyUpdaterResponse {
  valid: boolean;
  platformOs: PlatformOs;
  appVersion: string;
  expectedSignatureAlg: "hmac-sha256";
}

export interface DesktopCompanionServiceOptions {
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
  rateLimitRefillPerSec?: number;
  circuitFailureThreshold?: number;
  circuitWindowMs?: number;
  circuitCooldownMs?: number;
  spanBufferCapacity?: number;
}

function deriveVaultKey(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

function encryptVaultSecretB64(secret: string, plaintext: string): {
  vaultCiphertextB64: string;
  fingerprint: string;
} {
  const key = deriveVaultKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const fingerprint = sha256Hex(key).slice(0, 16);
  const envelope: VaultCipherEnvelope = {
    alg: "aes-256-gcm",
    ivB64: iv.toString("base64"),
    tagB64: tag.toString("base64"),
    ctB64: encrypted.toString("base64"),
    fingerprint,
  };
  return {
    vaultCiphertextB64: Buffer.from(JSON.stringify(envelope), "utf8").toString("base64"),
    fingerprint,
  };
}

function decryptVaultSecretB64(secret: string, vaultCiphertextB64: string): string {
  const decoded = Buffer.from(vaultCiphertextB64, "base64").toString("utf8");
  const envelope = JSON.parse(decoded) as VaultCipherEnvelope;
  if (envelope.alg !== "aes-256-gcm") {
    throw new Error(`Unsupported vault cipher algorithm: ${String(envelope.alg)}`);
  }
  const key = deriveVaultKey(secret);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.ivB64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(envelope.tagB64, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.ctB64, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

function buildNativeCapabilities(input: {
  platformOs: PlatformOs;
  airGappedMode: boolean;
  killSwitchHotkey: string;
  watchedFolders: string[];
}): TauriNativeCapabilities {
  const keychainBackend =
    input.platformOs === "macos"
      ? "apple_keychain"
      : input.platformOs === "windows"
        ? "windows_credential_manager"
        : "freedesktop_libsecret";

  return {
    keychainBackend,
    systemTrayEnabled: true,
    globalKillSwitchHotkey: input.killSwitchHotkey,
    updaterChannel: input.airGappedMode ? "airgapped-local" : "stable",
    fsWatchScopes: [...input.watchedFolders],
    sandboxIsolation: "tauri-v2-acl-strict",
  };
}

function buildOfflineReconciliation(
  airGappedMode: boolean,
  timestamp: string,
): OfflineReconciliationState {
  return {
    mode: airGappedMode ? "air_gapped_local_only" : "online_sync",
    syncVectorClock: 1,
    pendingDeltaCount: airGappedMode ? 0 : 0,
    lastReconciledAt: timestamp,
    conflictResolutionPolicy: "last_writer_wins_with_audit",
  };
}

function buildUpdaterPayload(platformOs: PlatformOs, appVersion: string): string {
  return canonicalJson({
    contract: F39_CONTRACT,
    featureId: F39_FEATURE_ID,
    platformOs,
    appVersion,
  });
}

function rowToRecord(row: DesktopProfileRow): DesktopProfileRecord {
  const parsedResult = JSON.parse(row.result_json) as {
    capabilities: TauriNativeCapabilities;
    offlineReconciliation: OfflineReconciliationState;
    redactedSecretPreview: string;
    secretFingerprint: string;
  };
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    platformOs: row.platform_os as PlatformOs,
    deviceId: row.device_id,
    airGappedMode: row.air_gapped_mode === 1,
    vaultCiphertextB64: row.vault_ciphertext_b64,
    updaterSignatureHmac: row.updater_signature_hmac,
    status: row.status as DesktopProfileStatus,
    version: row.version,
    capabilities: parsedResult.capabilities,
    offlineReconciliation: parsedResult.offlineReconciliation,
    redactedSecretPreview: parsedResult.redactedSecretPreview,
    secretFingerprint: parsedResult.secretFingerprint,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class DesktopCompanionService {
  private readonly db: DatabaseSync;
  private readonly repo: DesktopCompanionRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;

  constructor(db: DatabaseSync, options?: DesktopCompanionServiceOptions) {
    this.db = db;
    this.repo = new DesktopCompanionRepository(db);
    this.env = options?.env ?? process.env;
    this.breaker = new SlidingWindowCircuitBreaker(
      options?.circuitFailureThreshold ?? 3,
      options?.circuitWindowMs ?? 30_000,
      options?.circuitCooldownMs ?? 15_000,
    );
    this.limiter = new TenantTokenBucketLimiter(
      options?.rateLimitCapacity ?? 25,
      options?.rateLimitRefillPerSec ?? 1,
    );
    this.spans = new OtelSpanRingBuffer(options?.spanBufferCapacity ?? 1_000);
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  public getHealth(): {
    status: "ok" | "degraded";
    featureId: typeof F39_FEATURE_ID;
    contract: typeof F39_CONTRACT;
    circuitState: string;
    spanBufferSize: number;
    spanBufferCapacity: number;
  } {
    const circuitState = this.breaker.getState();
    return {
      status: circuitState === "open" ? "degraded" : "ok",
      featureId: F39_FEATURE_ID,
      contract: F39_CONTRACT,
      circuitState,
      spanBufferSize: this.spans.size(),
      spanBufferCapacity: this.spans.maxCapacity(),
    };
  }

  public consumeRateLimit(tenantId: string): { allowed: boolean; retryAfterSec: number } {
    return this.limiter.consume(tenantId, 1);
  }

  public decryptProfileVaultSecret(tenantId: string, id: string): string | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return null;
    }
    const secret = this.getSigningSecret();
    return decryptVaultSecretB64(secret, row.vault_ciphertext_b64);
  }

  public verifyUpdaterSignature(input: VerifyUpdaterInput): VerifyUpdaterResponse {
    const startedAt = Date.now();
    const secret = this.getSigningSecret();
    const payload = buildUpdaterPayload(input.platformOs, input.appVersion);
    const valid = verifyHmacSha256Hex(secret, payload, input.updaterSignatureHmac);
    this.spans.record({
      featureId: F39_FEATURE_ID,
      tenantId: "system",
      operation: "verify_updater_signature",
      durationMs: Math.max(0, Date.now() - startedAt),
      status: valid ? "ok" : "error",
      attributes: {
        platformOs: input.platformOs,
        appVersion: input.appVersion,
        valid,
      },
    });
    return {
      valid,
      platformOs: input.platformOs,
      appVersion: input.appVersion,
      expectedSignatureAlg: "hmac-sha256",
    };
  }

  public createProfile(
    tenantId: string,
    input: ParsedCreateDesktopProfile,
  ): DesktopServiceResult<
    CreateDesktopProfileResponse | Ses2ErrorEnvelope | { error: string; code: string }
  > {
    const startedAt = Date.now();

    if (input.simulateUpdaterDegraded) {
      this.breaker.recordFailure();
      const envelope = buildSes2ErrorEnvelope(
        "F39_UPDATER",
        "Auto-updater manifest signing service is temporarily degraded.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
      this.spans.record({
        featureId: F39_FEATURE_ID,
        tenantId,
        operation: "create_profile",
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "degraded",
        attributes: {
          platformOs: input.platformOs,
          circuitState: this.breaker.getState(),
          degradedFallbackUsed: true,
        },
      });
      return {
        ok: false,
        status: 503,
        body: envelope,
      };
    }

    if (!this.breaker.allowRequest()) {
      const envelope = buildSes2ErrorEnvelope(
        "F39_UPDATER",
        "Desktop updater circuit breaker is open.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
      return {
        ok: false,
        status: 503,
        body: envelope,
      };
    }

    const secret = this.getSigningSecret();

    // Redact plaintext browserProfileSecret before hashing/persisting JSON payloads.
    const sanitizedPayload = {
      schemaVersion: input.schemaVersion,
      idempotencyKey: input.idempotencyKey,
      platformOs: input.platformOs,
      deviceId: input.deviceId,
      airGappedMode: input.airGappedMode,
      killSwitchHotkey: input.killSwitchHotkey,
      watchedFolders: input.watchedFolders,
      appVersion: input.appVersion,
      secretSha256: sha256Hex(input.browserProfileSecret),
    };
    const payloadJson = canonicalJson(sanitizedPayload);
    const payloadHash = sha256Hex(payloadJson);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          body: {
            code: "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD",
            error: "Idempotency key already used with a different request payload.",
          },
        };
      }
      const record = rowToRecord(existing);
      const updaterManifest: UpdaterManifest = {
        featureId: F39_FEATURE_ID,
        contract: F39_CONTRACT,
        platformOs: record.platformOs,
        appVersion: input.appVersion,
        channel: record.airGappedMode ? "airgapped-local" : "stable",
        signatureAlg: "hmac-sha256",
        updaterSignatureHmac: record.updaterSignatureHmac,
        degradedFallbackUsed: record.degradedFallbackUsed,
      };
      const event = buildCloudEvent(F39_EVENT_TYPE, F39_CONTRACT, tenantId, record);
      return {
        ok: true,
        status: 200,
        replayed: true,
        body: {
          profile: record,
          updaterManifest,
          event,
          replayed: true,
          usageTotal: getTenantUsageTotal(this.db, tenantId, F39_FEATURE_ID),
        },
      };
    }

    const encryptedVault = encryptVaultSecretB64(secret, input.browserProfileSecret);
    const updaterPayload = buildUpdaterPayload(input.platformOs, input.appVersion);
    const updaterSignatureHmac = hmacSha256Hex(secret, updaterPayload);

    const now = new Date().toISOString();
    const capabilities = buildNativeCapabilities({
      platformOs: input.platformOs,
      airGappedMode: input.airGappedMode,
      killSwitchHotkey: input.killSwitchHotkey,
      watchedFolders: input.watchedFolders,
    });
    const offlineReconciliation = buildOfflineReconciliation(input.airGappedMode, now);
    const initialStatus: DesktopProfileStatus = input.airGappedMode ? "offline_queued" : "active";

    const resultJson = canonicalJson({
      capabilities,
      offlineReconciliation,
      redactedSecretPreview: `enc:aes-256-gcm:${encryptedVault.fingerprint}`,
      secretFingerprint: encryptedVault.fingerprint,
    });

    const prevChecksum = this.repo.getLatestAuditChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      initialStatus,
    );

    const id = `dsk_${randomUUID()}`;
    const inserted = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      platformOs: input.platformOs,
      deviceId: input.deviceId,
      airGappedMode: input.airGappedMode,
      vaultCiphertextB64: encryptedVault.vaultCiphertextB64,
      updaterSignatureHmac,
      status: initialStatus,
      version: 1,
      payloadJson,
      resultJson,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    });

    this.breaker.recordSuccess();
    const latencyMs = Math.max(0, Date.now() - startedAt);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F39_FEATURE_ID,
      operation: "create_desktop_profile",
      units: 1,
      latencyMs,
    });

    const record = rowToRecord(inserted);
    const updaterManifest: UpdaterManifest = {
      featureId: F39_FEATURE_ID,
      contract: F39_CONTRACT,
      platformOs: record.platformOs,
      appVersion: input.appVersion,
      channel: record.airGappedMode ? "airgapped-local" : "stable",
      signatureAlg: "hmac-sha256",
      updaterSignatureHmac: record.updaterSignatureHmac,
      degradedFallbackUsed: record.degradedFallbackUsed,
    };
    const event = buildCloudEvent(F39_EVENT_TYPE, F39_CONTRACT, tenantId, record);

    this.spans.record({
      featureId: F39_FEATURE_ID,
      tenantId,
      operation: "create_profile",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        profileId: record.id,
        platformOs: record.platformOs,
        airGappedMode: record.airGappedMode,
      },
    });

    return {
      ok: true,
      status: 201,
      replayed: false,
      body: {
        profile: record,
        updaterManifest,
        event,
        replayed: false,
        usageTotal: getTenantUsageTotal(this.db, tenantId, F39_FEATURE_ID),
      },
    };
  }

  public listProfiles(tenantId: string, limit = 50): DesktopProfileRecord[] {
    return this.repo.listByTenant(tenantId, limit).map(rowToRecord);
  }

  public getProfile(tenantId: string, id: string): DesktopProfileRecord | null {
    const row = this.repo.findById(tenantId, id);
    return row ? rowToRecord(row) : null;
  }

  public updateProfileStatus(
    tenantId: string,
    id: string,
    input: UpdateDesktopProfileInput,
  ): DesktopServiceResult<DesktopProfileRecord | { error: string; code: string; currentVersion?: number }> {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        body: { code: "NOT_FOUND", error: "Desktop companion profile not found." },
      };
    }

    const now = new Date().toISOString();
    const parsedResult = JSON.parse(existing.result_json) as {
      capabilities: TauriNativeCapabilities;
      offlineReconciliation: OfflineReconciliationState;
      redactedSecretPreview: string;
      secretFingerprint: string;
    };
    const nextReconciliation: OfflineReconciliationState = {
      ...parsedResult.offlineReconciliation,
      syncVectorClock: parsedResult.offlineReconciliation.syncVectorClock + 1,
      lastReconciledAt: now,
    };
    const nextResultJson = canonicalJson({
      ...parsedResult,
      offlineReconciliation: nextReconciliation,
    });

    const outcome = this.repo.updateStatusOptimistic({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      resultJson: nextResultJson,
      updatedAt: now,
    });

    if (outcome.kind === "not_found") {
      return {
        ok: false,
        status: 404,
        body: { code: "NOT_FOUND", error: "Desktop companion profile not found." },
      };
    }
    if (outcome.kind === "conflict") {
      return {
        ok: false,
        status: 409,
        body: {
          code: "OPTIMISTIC_LOCK_CONFLICT",
          error: `Version conflict: expected ${input.expectedVersion}, current ${outcome.currentVersion}.`,
          currentVersion: outcome.currentVersion,
        },
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F39_FEATURE_ID,
      operation: `update_status_${input.status}`,
      units: 1,
      latencyMs: 1,
    });

    return {
      ok: true,
      status: 200,
      body: rowToRecord(outcome.row),
    };
  }

  public deleteProfile(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  public verifyAuditChain(tenantId: string): VerifyAuditResponse {
    const rows = this.repo.listAuditChainRows(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          featureId: F39_FEATURE_ID,
          tenantId,
          valid: false,
          recordCount: rows.length,
          brokenAtId: row.id,
          headChecksum: row.audit_checksum,
        };
      }
      expectedPrev = row.audit_checksum;
    }
    return {
      featureId: F39_FEATURE_ID,
      tenantId,
      valid: true,
      recordCount: rows.length,
      brokenAtId: null,
      headChecksum: expectedPrev,
    };
  }
}
