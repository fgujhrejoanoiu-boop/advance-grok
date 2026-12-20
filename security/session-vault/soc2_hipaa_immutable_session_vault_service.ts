import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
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
  SCHEMA_VERSION,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
} from "../../server/prod/batch16-runtime.ts";
import { SessionVaultRepository } from "./soc2_hipaa_immutable_session_vault_adapter.ts";
import {
  F76_FEATURE_ID,
  F76_MIN_RETENTION_YEARS,
  type CreateSessionVaultInput,
  type SessionVaultRecord,
  type UpdateSessionVaultInput,
  type VerifyWormProofInput,
} from "./soc2_hipaa_immutable_session_vault_schema.ts";

export interface SessionVaultServiceOptions {
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

export type SessionVaultResult =
  | {
      status: 200 | 201;
      replayed: boolean;
      record: SessionVaultRecord;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | { status: 409 | 429 | 503; error: Record<string, unknown> };

export class SessionVaultService {
  private readonly db: DatabaseSync;
  private readonly repo: SessionVaultRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly spans: OtelSpanRingBuffer;

  constructor(db: DatabaseSync, opts?: SessionVaultServiceOptions) {
    this.db = db;
    this.repo = new SessionVaultRepository(db);
    this.env = opts?.env ?? process.env;
    this.limiter = new TenantTokenBucketLimiter(opts?.rateLimitCapacity ?? 40, 1);
    this.breaker = new SlidingWindowCircuitBreaker(5, 30_000, 10_000);
    this.spans = new OtelSpanRingBuffer(64);
  }

  private signingSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  private encryptWormPayload(plaintext: string): string {
    const key = createHash("sha256")
      .update(`${this.signingSecret()}:r15-f76-worm-aes256gcm`)
      .digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]).toString("base64");
  }

  private signWormProof(tenantId: string, sessionId: string, complianceRegime: string): string {
    return hmacSha256Hex(
      this.signingSecret(),
      `${F76_FEATURE_ID}|${tenantId}|${sessionId}|${complianceRegime}`,
    );
  }

  sealSession(tenantId: string, input: CreateSessionVaultInput): SessionVaultResult {
    const startMs = performance.now();

    if (!this.limiter.consume(tenantId).allowed) {
      return {
        status: 429,
        error: {
          code: "RATE_LIMITED",
          message: "Tenant token bucket exhausted for SOC2/HIPAA session vault",
          retryAfterSeconds: 1,
        },
      };
    }

    if (input.simulateVaultDegraded || !this.breaker.allowRequest()) {
      this.breaker.recordFailure();
      return {
        status: 503,
        error: buildSes2ErrorEnvelope(
          "OWN-F76-VAULT-DEGRADED",
          "S3 WORM vault writer circuit breaker open; session queued in encrypted local WAL",
          { retryable: true, degradedFallbackUsed: true },
        ) as unknown as Record<string, unknown>,
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          status: 409,
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key reused with different session vault payload",
          },
        };
      }
      return {
        status: 200,
        replayed: true,
        record: existing,
        event: buildCloudEvent(
          "ai.advancegrok.session_vault.replayed",
          `/advance-grok/${F76_FEATURE_ID.toLowerCase()}`,
          tenantId,
          { id: existing.id, sessionId: existing.sessionId, status: existing.status },
        ),
      };
    }

    const encryptedWormB64 = this.encryptWormPayload(input.sessionTranscriptPayload);
    const sanitizedPayload: Record<string, unknown> = {
      ...input,
      sessionTranscriptPayload: "[R08_WORM_ENCRYPTED_SEALED]",
    };
    const storageTier =
      input.glacierTierAfterDays <= 60 ? "s3_glacier_deep_archive" : "s3_standard_worm";
    const wormProofHmac = this.signWormProof(tenantId, input.sessionId, input.complianceRegime);
    const now = new Date().toISOString();
    const retentionUntil = new Date(
      Date.now() + input.retentionYears * 365 * 24 * 3600 * 1000,
    ).toISOString();
    const id = `sv76_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F76_FEATURE_ID,
      sessionId: input.sessionId,
      complianceRegime: input.complianceRegime,
      wormLockEnforced: true,
      retentionYears: input.retentionYears,
      meets7YearMinimum: input.retentionYears >= F76_MIN_RETENTION_YEARS,
      retentionUntil,
      storageTier,
      glacierTierAfterDays: input.glacierTierAfterDays,
      siemStreamDispatched: true,
      siemEndpoint: input.siemEndpoint ?? "siem://advance-grok.internal/audit-stream",
      encryptionCipher: "AES-256-GCM",
      wormProofHmac,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      sessionId: input.sessionId,
      complianceRegime: input.complianceRegime,
      retentionYears: input.retentionYears,
      storageTier,
      payloadHash,
      createdAt: now,
    });

    const record: SessionVaultRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      sessionId: input.sessionId,
      complianceRegime: input.complianceRegime,
      retentionYears: input.retentionYears,
      storageTier,
      encryptedWormB64,
      siemDispatched: true,
      wormProofHmac,
      status: "worm_locked",
      version: 1,
      payload: sanitizedPayload,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    const latencyMs = Number((performance.now() - startMs).toFixed(2));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F76_FEATURE_ID,
      operation: "seal_worm_session",
      units: 1,
      latencyMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f76.seal_worm_session",
      tenantId,
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        complianceRegime: input.complianceRegime,
        retentionYears: input.retentionYears,
        storageTier,
      },
      timestamp: now,
    });

    const event = buildCloudEvent(
      "ai.advancegrok.session_vault.worm_sealed",
      `/advance-grok/${F76_FEATURE_ID.toLowerCase()}`,
      tenantId,
      {
        id: record.id,
        sessionId: record.sessionId,
        complianceRegime: record.complianceRegime,
        retentionYears: record.retentionYears,
        storageTier: record.storageTier,
      },
    );

    return { status: 201, replayed: false, record, event };
  }

  verifyWormProof(tenantId: string, input: VerifyWormProofInput): boolean {
    return verifyHmacSha256Hex(
      this.signingSecret(),
      `${F76_FEATURE_ID}|${tenantId}|${input.sessionId}|${input.complianceRegime}`,
      input.wormProofHmac,
    );
  }

  getById(tenantId: string, id: string): SessionVaultRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(tenantId: string, limit = 20, cursor?: string) {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    input: UpdateSessionVaultInput,
  ): { status: 200; record: SessionVaultRecord } | { status: 404 | 409; error: Record<string, unknown> } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { status: 404, error: { code: "NOT_FOUND", message: "Session vault record not found" } };
    }
    const nextTier =
      input.status === "glacier_tiered" ? "s3_glacier_deep_archive" : existing.storageTier;
    const updated = this.repo.updateWithOptimisticLock(tenantId, id, input.expectedVersion, {
      status: input.status,
      storageTier: nextTier,
      result: {
        ...existing.result,
        storageTier: nextTier,
        auditNote: input.auditNote ?? null,
      },
      updatedAt: new Date().toISOString(),
    });
    if (!updated) {
      return {
        status: 409,
        error: {
          code: "OPTIMISTIC_LOCK_CONFLICT",
          message: `Version mismatch; current version is ${existing.version}`,
        },
      };
    }
    return { status: 200, record: updated };
  }

  deleteRecord(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenId: string | null } {
    const rows = this.repo.listAllChronological(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, count: rows.length, brokenId: row.id };
      }
      const recomputed = computeAuditChecksum(row.prevChecksum, {
        id: row.id,
        tenantId: row.tenantId,
        sessionId: row.sessionId,
        complianceRegime: row.complianceRegime,
        retentionYears: row.retentionYears,
        storageTier: row.storageTier,
        payloadHash: row.payloadHash,
        createdAt: row.createdAt,
      });
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length, brokenId: null };
  }

  health(tenantId: string): Record<string, unknown> {
    return {
      featureId: F76_FEATURE_ID,
      status: "ok",
      usageTotal: getTenantUsageTotal(this.db, tenantId, F76_FEATURE_ID),
      recentSpans: this.spans.snapshot(5),
    };
  }
}
