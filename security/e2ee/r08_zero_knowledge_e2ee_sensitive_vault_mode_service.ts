import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch4FeatureFlag,
  GENESIS_CHECKSUM,
  getValidatedSigningSecret,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch4-runtime.ts";
import { E2eeVaultRepository } from "./r08_zero_knowledge_e2ee_sensitive_vault_mode_adapter.ts";
import {
  F18_API_BASE,
  F18_CONTRACT,
  F18_EVENT_TYPE,
  F18_FEATURE_ID,
  type CheckVaultPermissionInput,
  type CreateE2eeVaultEntryInput,
  type DecryptVaultEntryInput,
  type E2eeVaultEntryPublicView,
  type E2eeVaultEntryRow,
  type E2eeVaultPayloadMeta,
  type E2eeVaultResultMeta,
  type RebacDecisionResult,
  type RotateVaultKeyInput,
  type UpsertVaultTupleInput,
  type VaultAuditVerificationResult,
  type VaultClassification,
  type VaultRelation,
  type VaultStatus,
  type VaultTupleRow,
} from "./r08_zero_knowledge_e2ee_sensitive_vault_mode_schema.ts";

const DECISION_CACHE_TTL_MS = 60_000;

const IMPLIED_BY_RELATION: Readonly<Record<VaultRelation, readonly VaultRelation[]>> = {
  owner: ["owner"],
  decryptor: ["owner", "decryptor"],
  auditor: ["owner", "decryptor", "auditor"],
};

interface CachedRebacDecision {
  allowed: boolean;
  grantedVia: VaultRelation | null;
  zedToken: number;
  expiresAtMs: number;
}

export interface E2eeVaultServiceDeps {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimiter?: TenantTokenBucketLimiter;
  flagOverrides?: Record<string, boolean>;
}

export type SealSecretOutcome =
  | {
      ok: true;
      replayed: boolean;
      entry: E2eeVaultEntryPublicView;
      ownerTuple: VaultTupleRow | null;
      event: CloudEventEnvelope<Record<string, unknown>>;
      ses2Error?: Ses2ErrorEnvelope;
    }
  | {
      ok: false;
      status: 409 | 503;
      code: string;
      error: string;
      ses2Error?: Ses2ErrorEnvelope;
    };

export type DecryptSecretOutcome =
  | {
      ok: true;
      id: string;
      vaultKeyId: string;
      classification: VaultClassification;
      plaintextSecret: string;
      decision: RebacDecisionResult;
    }
  | {
      ok: false;
      status: 403 | 404 | 409;
      code: string;
      error: string;
      decision?: RebacDecisionResult;
    };

export type RotateVaultKeyOutcome =
  | {
      ok: true;
      entry: E2eeVaultEntryPublicView;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | {
      ok: false;
      status: 404 | 409;
      code: string;
      error: string;
    };

export class E2eeVaultService {
  private readonly db: DatabaseSync;
  private readonly repo: E2eeVaultRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly rebacBreaker: SlidingWindowCircuitBreaker;
  private readonly otelSpans: OtelSpanRingBuffer;
  private readonly flagOverrides: Record<string, boolean> | undefined;
  private readonly decisionCache: Map<string, CachedRebacDecision>;

  constructor(deps: E2eeVaultServiceDeps) {
    this.db = deps.db;
    this.repo = new E2eeVaultRepository(deps.db);
    this.env = deps.env ?? process.env;
    this.rateLimiter = deps.rateLimiter ?? new TenantTokenBucketLimiter(30, 10);
    this.rebacBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.otelSpans = new OtelSpanRingBuffer(1_000);
    this.flagOverrides = deps.flagOverrides;
    this.decisionCache = new Map<string, CachedRebacDecision>();
  }

  public checkRateLimit(tenantId: string, cost = 1): { allowed: boolean; retryAfterSec: number } {
    return this.rateLimiter.consume(tenantId, cost);
  }

  public getHealth(tenantId: string): Record<string, unknown> {
    return {
      status: "ok",
      featureId: F18_FEATURE_ID,
      contract: F18_CONTRACT,
      circuitState: this.rebacBreaker.getState(),
      flags: {
        aes256GcmE2eeVault: evaluateBatch4FeatureFlag(
          "r15.f18.aes256_gcm_e2ee_vault",
          this.flagOverrides,
        ),
        zanzibarZedTokenCache: evaluateBatch4FeatureFlag(
          "r15.f18.zanzibar_zedtoken_cache",
          this.flagOverrides,
        ),
      },
      otelSpanCount: this.otelSpans.size(),
      otelSpanCapacity: this.otelSpans.maxCapacity(),
      maxZedToken: this.repo.getMaxZedToken(tenantId),
    };
  }

  public listEntries(
    tenantId: string,
    options?: { cursor?: string; limit?: number },
  ): { items: E2eeVaultEntryPublicView[]; nextCursor: string | null } {
    const started = performance.now();
    const { items, nextCursor } = this.repo.listByTenant(tenantId, options);
    const views = items.map((row) => this.toPublicView(row));
    this.otelSpans.record({
      featureId: F18_FEATURE_ID,
      tenantId,
      operation: "vault.list",
      durationMs: Number((performance.now() - started).toFixed(4)),
      status: "ok",
      attributes: { count: views.length },
    });
    return { items: views, nextCursor };
  }

  public getEntry(tenantId: string, id: string): E2eeVaultEntryPublicView | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    return this.toPublicView(row);
  }

  public sealSecret(tenantId: string, input: CreateE2eeVaultEntryInput): SealSecretOutcome {
    const started = performance.now();
    const vaultEnabled = evaluateBatch4FeatureFlag(
      "r15.f18.aes256_gcm_e2ee_vault",
      this.flagOverrides,
    );
    if (!vaultEnabled) {
      const ses2Error = buildSes2ErrorEnvelope(
        "OWN19",
        "Zero-knowledge E2EE vault feature flag is disabled.",
        { retryable: false, degradedFallbackUsed: false },
      );
      return {
        ok: false,
        status: 503,
        code: ses2Error.code,
        error: ses2Error.error,
        ses2Error,
      };
    }

    const payloadHash = sha256Hex(
      canonicalJson({
        schemaVersion: input.schemaVersion,
        vaultKeyId: input.vaultKeyId,
        classification: input.classification,
        subjectId: input.subjectId,
        plaintextDigest: sha256Hex(input.plaintextSecret),
      }),
    );

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_KEY_CONFLICT",
          error: "Idempotency key was already used with a different vault payload.",
        };
      }
      const view = this.toPublicView(existing);
      const event = buildCloudEvent(F18_EVENT_TYPE, F18_API_BASE, tenantId, {
        action: "vault.seal.replayed",
        entryId: view.id,
        vaultKeyId: view.vaultKeyId,
        classification: view.classification,
        zedToken: view.rebacZedToken,
      });
      return { ok: true, replayed: true, entry: view, ownerTuple: null, event };
    }

    let degradedFallbackUsed = false;
    let ses2Error: Ses2ErrorEnvelope | undefined;

    if (input.simulateRebacDegraded || !this.rebacBreaker.allowRequest()) {
      if (input.simulateRebacDegraded) {
        this.rebacBreaker.recordFailure();
      }
      degradedFallbackUsed = true;
      ses2Error = buildSes2ErrorEnvelope(
        "OWN19",
        "ReBAC policy engine degraded; sealed with local owner-only fallback.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.rebacBreaker.recordSuccess();
    }

    const encrypted = this.encryptAes256Gcm(
      tenantId,
      input.vaultKeyId,
      input.classification,
      input.plaintextSecret,
    );

    const id = `vlt_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const initialStatus: VaultStatus = "sealed";

    const ownerTuple = this.repo.upsertTuple({
      id: `tup_${randomUUID()}`,
      tenantId,
      objectType: "vault_entry",
      objectId: id,
      relation: "owner",
      subjectType: "user",
      subjectId: input.subjectId,
      createdAt: nowIso,
    });

    const payloadMeta: E2eeVaultPayloadMeta = {
      schemaVersion: input.schemaVersion,
      vaultKeyId: input.vaultKeyId,
      classification: input.classification,
      subjectId: input.subjectId,
      plaintextByteLength: Buffer.byteLength(input.plaintextSecret, "utf8"),
      initialAuditStatus: initialStatus,
    };

    const resultMeta: E2eeVaultResultMeta = {
      algorithm: "aes-256-gcm",
      kdf: "scrypt",
      vaultKeyId: input.vaultKeyId,
      classification: input.classification,
      ciphertext_b64: encrypted.ciphertextB64,
      iv_b64: encrypted.ivB64,
      auth_tag_b64: encrypted.authTagB64,
      aad_hash: encrypted.aadHash,
      status: initialStatus,
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      initialStatus,
    );

    const record: E2eeVaultEntryRow = {
      id,
      tenant_id: tenantId,
      idempotency_key: input.idempotencyKey,
      payload_hash: payloadHash,
      vault_key_id: input.vaultKeyId,
      ciphertext_b64: encrypted.ciphertextB64,
      iv_b64: encrypted.ivB64,
      auth_tag_b64: encrypted.authTagB64,
      aad_hash: encrypted.aadHash,
      rebac_zed_token: ownerTuple.zed_token,
      status: initialStatus,
      version: 1,
      payload_json: JSON.stringify(payloadMeta),
      result_json: JSON.stringify(resultMeta),
      prev_checksum: prevChecksum,
      audit_checksum: auditChecksum,
      degraded_fallback_used: degradedFallbackUsed ? 1 : 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    this.repo.insert(record);

    const durationMs = Number((performance.now() - started).toFixed(4));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F18_FEATURE_ID,
      operation: "vault.seal",
      units: 1,
      latencyMs: durationMs,
    });
    this.otelSpans.record({
      featureId: F18_FEATURE_ID,
      tenantId,
      operation: "vault.seal",
      durationMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        entryId: id,
        classification: input.classification,
        degradedFallbackUsed,
      },
    });

    const view = this.toPublicView(record);
    const event = buildCloudEvent(F18_EVENT_TYPE, F18_API_BASE, tenantId, {
      action: "vault.sealed",
      entryId: view.id,
      vaultKeyId: view.vaultKeyId,
      classification: view.classification,
      zedToken: ownerTuple.zed_token,
      degradedFallbackUsed,
    });

    return {
      ok: true,
      replayed: false,
      entry: view,
      ownerTuple,
      event,
      ...(ses2Error ? { ses2Error } : {}),
    };
  }

  public upsertTuple(
    tenantId: string,
    input: UpsertVaultTupleInput,
  ): { tuple: VaultTupleRow; zedToken: number; event: CloudEventEnvelope<Record<string, unknown>> } {
    const started = performance.now();
    const tuple = this.repo.upsertTuple({
      id: `tup_${randomUUID()}`,
      tenantId,
      objectType: input.objectType,
      objectId: input.objectId,
      relation: input.relation,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      createdAt: new Date().toISOString(),
    });

    const durationMs = Number((performance.now() - started).toFixed(4));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F18_FEATURE_ID,
      operation: "rebac.tuple.upsert",
      units: 1,
      latencyMs: durationMs,
    });
    this.otelSpans.record({
      featureId: F18_FEATURE_ID,
      tenantId,
      operation: "rebac.tuple.upsert",
      durationMs,
      status: "ok",
      attributes: {
        objectId: input.objectId,
        relation: input.relation,
        zedToken: tuple.zed_token,
      },
    });

    const event = buildCloudEvent(F18_EVENT_TYPE, F18_API_BASE, tenantId, {
      action: "rebac.tuple.upserted",
      objectId: tuple.object_id,
      relation: tuple.relation,
      subjectId: tuple.subject_id,
      zedToken: tuple.zed_token,
    });

    return { tuple, zedToken: tuple.zed_token, event };
  }

  public listTuples(tenantId: string, objectId?: string): { tuples: VaultTupleRow[]; maxZedToken: number } {
    return {
      tuples: this.repo.listTuples(tenantId, objectId),
      maxZedToken: this.repo.getMaxZedToken(tenantId),
    };
  }

  public checkPermission(tenantId: string, input: CheckVaultPermissionInput): RebacDecisionResult {
    const started = performance.now();
    const cacheEnabled = evaluateBatch4FeatureFlag(
      "r15.f18.zanzibar_zedtoken_cache",
      this.flagOverrides,
    );
    const cacheKey = `${tenantId}:${input.objectId}:${input.relation}:${input.subjectId}`;
    const nowMs = Date.now();

    if (cacheEnabled) {
      const cached = this.decisionCache.get(cacheKey);
      if (
        cached &&
        nowMs < cached.expiresAtMs &&
        (input.minZedToken === undefined || cached.zedToken >= input.minZedToken)
      ) {
        const decisionLatencyMs = Number((performance.now() - started).toFixed(4));
        this.otelSpans.record({
          featureId: F18_FEATURE_ID,
          tenantId,
          operation: "rebac.check",
          durationMs: decisionLatencyMs,
          status: "ok",
          attributes: { cacheHit: true, allowed: cached.allowed, zedToken: cached.zedToken },
        });
        return {
          allowed: cached.allowed,
          objectId: input.objectId,
          relation: input.relation,
          subjectId: input.subjectId,
          grantedVia: cached.grantedVia,
          zedToken: cached.zedToken,
          cacheHit: true,
          decisionLatencyMs,
        };
      }
    }

    const tuples = this.repo.listTuples(tenantId, input.objectId);
    const maxZedToken = this.repo.getMaxZedToken(tenantId);
    const allowedRelations = IMPLIED_BY_RELATION[input.relation];

    let grantedVia: VaultRelation | null = null;
    for (const candidateRel of allowedRelations) {
      const matched = tuples.some(
        (t) => t.subject_id === input.subjectId && t.relation === candidateRel,
      );
      if (matched) {
        grantedVia = candidateRel;
        break;
      }
    }

    const allowed = grantedVia !== null;
    if (cacheEnabled) {
      this.decisionCache.set(cacheKey, {
        allowed,
        grantedVia,
        zedToken: maxZedToken,
        expiresAtMs: nowMs + DECISION_CACHE_TTL_MS,
      });
    }

    const decisionLatencyMs = Number((performance.now() - started).toFixed(4));
    this.otelSpans.record({
      featureId: F18_FEATURE_ID,
      tenantId,
      operation: "rebac.check",
      durationMs: decisionLatencyMs,
      status: "ok",
      attributes: { cacheHit: false, allowed, zedToken: maxZedToken },
    });

    return {
      allowed,
      objectId: input.objectId,
      relation: input.relation,
      subjectId: input.subjectId,
      grantedVia,
      zedToken: maxZedToken,
      cacheHit: false,
      decisionLatencyMs,
    };
  }

  public decryptSecret(
    tenantId: string,
    id: string,
    input: DecryptVaultEntryInput,
  ): DecryptSecretOutcome {
    const started = performance.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return {
        ok: false,
        status: 404,
        code: "VAULT_ENTRY_NOT_FOUND",
        error: "Vault entry not found for tenant.",
      };
    }

    if (row.status === "revoked") {
      return {
        ok: false,
        status: 403,
        code: "VAULT_ENTRY_REVOKED",
        error: "Vault entry has been revoked and cannot be decrypted.",
      };
    }

    const decision = this.checkPermission(tenantId, {
      objectId: id,
      relation: "decryptor",
      subjectId: input.subjectId,
      minZedToken: input.minZedToken,
    });

    if (!decision.allowed) {
      return {
        ok: false,
        status: 403,
        code: "REBAC_DECRYPT_DENIED",
        error: `Subject ${input.subjectId} lacks decryptor permission on vault entry ${id}.`,
        decision,
      };
    }

    const payloadMeta = this.parsePayloadMeta(row.payload_json);
    const plaintextSecret = this.decryptAes256Gcm(
      tenantId,
      row.vault_key_id,
      payloadMeta.classification,
      row.ciphertext_b64,
      row.iv_b64,
      row.auth_tag_b64,
    );

    const durationMs = Number((performance.now() - started).toFixed(4));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F18_FEATURE_ID,
      operation: "vault.decrypt",
      units: 1,
      latencyMs: durationMs,
    });
    this.otelSpans.record({
      featureId: F18_FEATURE_ID,
      tenantId,
      operation: "vault.decrypt",
      durationMs,
      status: "ok",
      attributes: { entryId: id, cacheHit: decision.cacheHit },
    });

    return {
      ok: true,
      id: row.id,
      vaultKeyId: row.vault_key_id,
      classification: payloadMeta.classification,
      plaintextSecret,
      decision,
    };
  }

  public rotateVaultKey(
    tenantId: string,
    id: string,
    input: RotateVaultKeyInput,
  ): RotateVaultKeyOutcome {
    const started = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "VAULT_ENTRY_NOT_FOUND",
        error: "Vault entry not found for tenant.",
      };
    }

    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Expected version ${input.expectedVersion}, but current version is ${existing.version}.`,
      };
    }

    const payloadMeta = this.parsePayloadMeta(existing.payload_json);
    const plaintext = this.decryptAes256Gcm(
      tenantId,
      existing.vault_key_id,
      payloadMeta.classification,
      existing.ciphertext_b64,
      existing.iv_b64,
      existing.auth_tag_b64,
    );

    const reencrypted = this.encryptAes256Gcm(
      tenantId,
      input.newVaultKeyId,
      payloadMeta.classification,
      plaintext,
    );

    const updatedPayloadMeta: E2eeVaultPayloadMeta = {
      ...payloadMeta,
      vaultKeyId: input.newVaultKeyId,
    };
    const updatedResultMeta: E2eeVaultResultMeta = {
      algorithm: "aes-256-gcm",
      kdf: "scrypt",
      vaultKeyId: input.newVaultKeyId,
      classification: payloadMeta.classification,
      ciphertext_b64: reencrypted.ciphertextB64,
      iv_b64: reencrypted.ivB64,
      auth_tag_b64: reencrypted.authTagB64,
      aad_hash: reencrypted.aadHash,
      status: input.status,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      vaultKeyId: input.newVaultKeyId,
      ciphertextB64: reencrypted.ciphertextB64,
      ivB64: reencrypted.ivB64,
      authTagB64: reencrypted.authTagB64,
      aadHash: reencrypted.aadHash,
      status: input.status,
      payloadJson: JSON.stringify(updatedPayloadMeta),
      resultJson: JSON.stringify(updatedResultMeta),
      updatedAt: new Date().toISOString(),
    });

    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: "Concurrent modification detected during vault key rotation.",
      };
    }

    const durationMs = Number((performance.now() - started).toFixed(4));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F18_FEATURE_ID,
      operation: "vault.rotate_key",
      units: 1,
      latencyMs: durationMs,
    });
    this.otelSpans.record({
      featureId: F18_FEATURE_ID,
      tenantId,
      operation: "vault.rotate_key",
      durationMs,
      status: "ok",
      attributes: { entryId: id, newVaultKeyId: input.newVaultKeyId, version: updated.version },
    });

    const view = this.toPublicView(updated);
    const event = buildCloudEvent(F18_EVENT_TYPE, F18_API_BASE, tenantId, {
      action: "vault.key_rotated",
      entryId: view.id,
      vaultKeyId: view.vaultKeyId,
      status: view.status,
      version: view.version,
    });

    return { ok: true, entry: view, event };
  }

  public deleteEntry(tenantId: string, id: string): boolean {
    const started = performance.now();
    const deleted = this.repo.deleteById(tenantId, id);
    if (deleted) {
      const durationMs = Number((performance.now() - started).toFixed(4));
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F18_FEATURE_ID,
        operation: "vault.delete",
        units: 1,
        latencyMs: durationMs,
      });
      this.otelSpans.record({
        featureId: F18_FEATURE_ID,
        tenantId,
        operation: "vault.delete",
        durationMs,
        status: "ok",
        attributes: { entryId: id },
      });
    }
    return deleted;
  }

  public verifyAuditChain(tenantId: string): VaultAuditVerificationResult {
    const rows = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;

      if (row.prev_checksum !== expectedPrev) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtId: row.id,
          latestChecksum: expectedPrev,
        };
      }

      const payloadMeta = this.parsePayloadMeta(row.payload_json);
      const auditStatus = row.version === 1 ? row.status : payloadMeta.initialAuditStatus;
      const expectedChecksum = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        auditStatus,
      );

      if (row.audit_checksum !== expectedChecksum) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtId: row.id,
          latestChecksum: expectedPrev,
        };
      }

      const expectedAadHash = sha256Hex(
        `${row.tenant_id}:${row.vault_key_id}:${payloadMeta.classification}`,
      );
      if (row.aad_hash !== expectedAadHash) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtId: row.id,
          latestChecksum: expectedPrev,
        };
      }

      expectedPrev = row.audit_checksum;
    }

    return {
      valid: true,
      checkedCount: rows.length,
      brokenAtId: null,
      latestChecksum: expectedPrev,
    };
  }

  private deriveTenantKek(tenantId: string, vaultKeyId: string): Buffer {
    const masterSecret = getValidatedSigningSecret("ADVANCE_GROK_VAULT_KEY", this.env);
    return scryptSync(masterSecret, `${tenantId}:${vaultKeyId}`, 32);
  }

  private encryptAes256Gcm(
    tenantId: string,
    vaultKeyId: string,
    classification: VaultClassification,
    plaintext: string,
  ): { ciphertextB64: string; ivB64: string; authTagB64: string; aadHash: string } {
    const kek = this.deriveTenantKek(tenantId, vaultKeyId);
    const iv = randomBytes(12);
    const aad = `${tenantId}:${vaultKeyId}:${classification}`;
    const cipher = createCipheriv("aes-256-gcm", kek, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      ciphertextB64: ciphertext.toString("base64"),
      ivB64: iv.toString("base64"),
      authTagB64: authTag.toString("base64"),
      aadHash: sha256Hex(aad),
    };
  }

  private decryptAes256Gcm(
    tenantId: string,
    vaultKeyId: string,
    classification: VaultClassification,
    ciphertextB64: string,
    ivB64: string,
    authTagB64: string,
  ): string {
    const kek = this.deriveTenantKek(tenantId, vaultKeyId);
    const iv = Buffer.from(ivB64, "base64");
    const authTag = Buffer.from(authTagB64, "base64");
    const ciphertext = Buffer.from(ciphertextB64, "base64");
    const aad = `${tenantId}:${vaultKeyId}:${classification}`;

    const decipher = createDecipheriv("aes-256-gcm", kek, iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  }

  private parsePayloadMeta(raw: string): E2eeVaultPayloadMeta {
    const parsed = JSON.parse(raw) as Partial<E2eeVaultPayloadMeta>;
    return {
      schemaVersion:
        parsed.schemaVersion === "internal.core.v1"
          ? "internal.core.v1"
          : "contracts.auth.rebac.grpc.v1",
      vaultKeyId: parsed.vaultKeyId ?? "default-key",
      classification: parsed.classification ?? "credential",
      subjectId: parsed.subjectId ?? "unknown",
      plaintextByteLength: Number(parsed.plaintextByteLength ?? 0),
      initialAuditStatus: parsed.initialAuditStatus ?? "sealed",
    };
  }

  private toPublicView(row: E2eeVaultEntryRow): E2eeVaultEntryPublicView {
    const meta = this.parsePayloadMeta(row.payload_json);
    const status: VaultStatus =
      row.status === "rotated" || row.status === "revoked" ? row.status : "sealed";
    return {
      id: row.id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      schemaVersion: meta.schemaVersion,
      vaultKeyId: row.vault_key_id,
      classification: meta.classification,
      subjectId: meta.subjectId,
      ciphertextB64: row.ciphertext_b64,
      ivB64: row.iv_b64,
      authTagB64: row.auth_tag_b64,
      aadHash: row.aad_hash,
      rebacZedToken: row.rebac_zed_token,
      status,
      version: row.version,
      prevChecksum: row.prev_checksum,
      auditChecksum: row.audit_checksum,
      degradedFallbackUsed: row.degraded_fallback_used === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
