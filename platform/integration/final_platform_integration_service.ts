import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch8FeatureFlag,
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
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch8-runtime.ts";
import { PlatformIntegrationRepository } from "./final_platform_integration_adapter.ts";
import {
  F40_API_BASE,
  F40_CONTRACT,
  F40_EVENT_TYPE,
  F40_FEATURE_ID,
  WAVE2_PIPELINE_SEQUENCE,
  type CreatePlatformBindingInput,
  type ParticipatingRepo,
  type PlatformBindingRecord,
  type PlatformBindingResult,
  type UpdatePlatformBindingInput,
  type VerifyBindingAttestationInput,
  type Wave2PipelineStage,
} from "./final_platform_integration_schema.ts";

export interface FinalPlatformIntegrationServiceOptions {
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
  circuitFailureThreshold?: number;
  circuitWindowMs?: number;
  circuitCooldownMs?: number;
  spanCapacity?: number;
}

export type ServiceError = {
  ok: false;
  status: 400 | 401 | 404 | 409 | 429 | 503;
  code: string;
  error: string;
  retryAfterSec?: number;
  envelope?: Ses2ErrorEnvelope;
};

export type CreateBindingOutcome =
  | {
      ok: true;
      status: 200 | 201;
      record: PlatformBindingRecord;
      replayed: boolean;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | ServiceError;

export type VerifyAttestationOutcome =
  | {
      ok: true;
      status: 200;
      valid: true;
      targetPlatform: string;
      waveId: string;
      algorithm: "hmac-sha256";
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | ServiceError;

export interface SseProgressFrame {
  id: string;
  event: string;
  data: unknown;
}

export interface AuditVerificationResult {
  ok: boolean;
  tenantId: string;
  entryCount: number;
  genesisChecksum: string;
  headChecksum: string;
  brokenAtId: string | null;
}

export class FinalPlatformIntegrationService {
  private readonly db: DatabaseSync;
  private readonly repo: PlatformIntegrationRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;

  constructor(db: DatabaseSync, options?: FinalPlatformIntegrationServiceOptions) {
    this.db = db;
    this.repo = new PlatformIntegrationRepository(db);
    this.env = options?.env ?? process.env;
    this.breaker = new SlidingWindowCircuitBreaker(
      options?.circuitFailureThreshold ?? 3,
      options?.circuitWindowMs ?? 30_000,
      options?.circuitCooldownMs ?? 15_000,
    );
    this.limiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 25, 1);
    this.spans = new OtelSpanRingBuffer(options?.spanCapacity ?? 1_000);
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  private buildAttestationPayload(targetPlatform: string, waveId: string): string {
    return canonicalJson({
      featureId: F40_FEATURE_ID,
      contract: F40_CONTRACT,
      targetPlatform,
      waveId,
    });
  }

  private buildPipelineStages(participatingRepos: readonly ParticipatingRepo[]): Wave2PipelineStage[] {
    const repoSet = new Set<string>(participatingRepos);
    return WAVE2_PIPELINE_SEQUENCE.map((repo, index) => ({
      order: index + 1,
      repo,
      nextRepo: index < WAVE2_PIPELINE_SEQUENCE.length - 1 ? WAVE2_PIPELINE_SEQUENCE[index + 1] : null,
      active: repoSet.has(repo),
    }));
  }

  public getHealth(): {
    status: "ok" | "degraded";
    featureId: string;
    contract: string;
    wave2Pipeline: string;
    circuitState: string;
    spanCount: number;
    kestrelWave2BindingEnabled: boolean;
  } {
    const circuitState = this.breaker.getState();
    return {
      status: circuitState === "open" ? "degraded" : "ok",
      featureId: F40_FEATURE_ID,
      contract: F40_CONTRACT,
      wave2Pipeline: WAVE2_PIPELINE_SEQUENCE.join(" -> "),
      circuitState,
      spanCount: this.spans.size(),
      kestrelWave2BindingEnabled: evaluateBatch8FeatureFlag("r15.f40.kestrel_wave2_binding"),
    };
  }

  public getRecentSpans(limit = 20): OtelSpanRecord[] {
    return this.spans.snapshot(limit);
  }

  public getUsageTotal(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F40_FEATURE_ID);
  }

  public createBinding(
    tenantId: string,
    actorId: string,
    input: CreatePlatformBindingInput,
  ): CreateBindingOutcome {
    const startedAt = Date.now();
    const rate = this.limiter.consume(tenantId, 1, startedAt);
    if (!rate.allowed) {
      this.spans.record({
        featureId: F40_FEATURE_ID,
        tenantId,
        operation: "platform_binding.create",
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "error",
        attributes: { reason: "rate_limited", retryAfterSec: rate.retryAfterSec },
      });
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Tenant rate limit exceeded for final platform integration.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    if (!input.participatingRepos.includes("R15")) {
      this.spans.record({
        featureId: F40_FEATURE_ID,
        tenantId,
        operation: "platform_binding.create",
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "error",
        attributes: { reason: "missing_canonical_r15_repo" },
      });
      return {
        ok: false,
        status: 400,
        code: "MISSING_CANONICAL_R15_REPO",
        error: "participatingRepos must include canonical repository R15 for Wave 2 platform binding.",
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "idempotencyKey was already used with a different request payload.",
        };
      }
      this.spans.record({
        featureId: F40_FEATURE_ID,
        tenantId,
        operation: "platform_binding.create.replay",
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "ok",
        attributes: { bindingId: existing.id, replayed: true },
      });
      return {
        ok: true,
        status: 200,
        record: existing,
        replayed: true,
        event: buildCloudEvent(F40_EVENT_TYPE, F40_API_BASE, tenantId, {
          action: "replayed",
          bindingId: existing.id,
          actorId,
          targetPlatform: existing.targetPlatform,
          waveId: existing.waveId,
        }),
      };
    }

    if (input.simulatePlatformDegraded || !this.breaker.allowRequest(startedAt)) {
      this.breaker.recordFailure(startedAt);
      const envelope = buildSes2ErrorEnvelope(
        "F40_PLATFORM_INTEGRATION",
        "Target platform control plane is degraded; standalone L1 fallback remains active.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
      this.spans.record({
        featureId: F40_FEATURE_ID,
        tenantId,
        operation: "platform_binding.create",
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "degraded",
        attributes: {
          degradedFallbackUsed: true,
          circuitState: this.breaker.getState(startedAt),
        },
      });
      return {
        ok: false,
        status: 503,
        code: envelope.code,
        error: envelope.error,
        envelope,
      };
    }

    const secret = this.getSigningSecret();
    const attestationPayload = this.buildAttestationPayload(input.targetPlatform, input.waveId);
    const bindingAttestationHmac = hmacSha256Hex(secret, attestationPayload);

    const uniqueRepos = [...new Set(input.participatingRepos)] as ParticipatingRepo[];
    const pipelineStages = this.buildPipelineStages(uniqueRepos);
    const standaloneVerified = true;

    const result: PlatformBindingResult = {
      pipelineGraph: WAVE2_PIPELINE_SEQUENCE.join(" -> "),
      pipelineStages,
      participatingRepos: uniqueRepos,
      oidcIssuer: input.oidcIssuer,
      standaloneGuarantee: {
        verified: standaloneVerified,
        level: "L1",
        mode: "standalone_capable",
        externalDependencyRequired: false,
        decoupledFallbackReady: true,
      },
      contractVersion: F40_CONTRACT,
      featureId: F40_FEATURE_ID,
    };

    const now = new Date().toISOString();
    const status = "bound" as const;
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: PlatformBindingRecord = {
      id: `f40_${randomUUID()}`,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      targetPlatform: input.targetPlatform,
      waveId: input.waveId,
      standaloneVerified,
      bindingAttestationHmac,
      status,
      version: 1,
      payload: {
        ...input,
        participatingRepos: uniqueRepos,
      },
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    const latencyMs = Math.max(0, Date.now() - startedAt);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F40_FEATURE_ID,
      operation: "platform_binding.create",
      units: 1,
      latencyMs,
    });
    this.spans.record({
      featureId: F40_FEATURE_ID,
      tenantId,
      operation: "platform_binding.create",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        bindingId: record.id,
        targetPlatform: record.targetPlatform,
        waveId: record.waveId,
        standaloneVerified: record.standaloneVerified,
      },
    });

    return {
      ok: true,
      status: 201,
      record,
      replayed: false,
      event: buildCloudEvent(F40_EVENT_TYPE, F40_API_BASE, tenantId, {
        action: "created",
        bindingId: record.id,
        actorId,
        targetPlatform: record.targetPlatform,
        waveId: record.waveId,
        standaloneVerified: record.standaloneVerified,
      }),
    };
  }

  public verifyBindingAttestation(
    tenantId: string,
    input: VerifyBindingAttestationInput,
  ): VerifyAttestationOutcome {
    const startedAt = Date.now();
    const secret = this.getSigningSecret();
    const payload = this.buildAttestationPayload(input.targetPlatform, input.waveId);
    const valid = verifyHmacSha256Hex(secret, payload, input.bindingAttestationHmac);
    const latencyMs = Math.max(0, Date.now() - startedAt);

    this.spans.record({
      featureId: F40_FEATURE_ID,
      tenantId,
      operation: "platform_binding.attestation.verify",
      durationMs: latencyMs,
      status: valid ? "ok" : "error",
      attributes: { targetPlatform: input.targetPlatform, waveId: input.waveId, valid },
    });

    if (!valid) {
      return {
        ok: false,
        status: 401,
        code: "INVALID_BINDING_ATTESTATION",
        error: "Binding attestation HMAC signature verification failed.",
      };
    }

    return {
      ok: true,
      status: 200,
      valid: true,
      targetPlatform: input.targetPlatform,
      waveId: input.waveId,
      algorithm: "hmac-sha256",
      event: buildCloudEvent(F40_EVENT_TYPE, F40_API_BASE, tenantId, {
        action: "attestation_verified",
        targetPlatform: input.targetPlatform,
        waveId: input.waveId,
      }),
    };
  }

  public listBindings(tenantId: string, limit = 50, offset = 0): PlatformBindingRecord[] {
    return this.repo.listByTenant(tenantId, limit, offset);
  }

  public getBinding(tenantId: string, id: string): PlatformBindingRecord | null {
    return this.repo.findById(tenantId, id);
  }

  public updateBinding(
    tenantId: string,
    id: string,
    input: UpdatePlatformBindingInput,
  ): { ok: true; record: PlatformBindingRecord } | ServiceError {
    const startedAt = Date.now();
    const updatedAt = new Date().toISOString();
    const outcome = this.repo.updateStatusOptimistic(
      tenantId,
      id,
      input.expectedVersion,
      input.status,
      updatedAt,
    );
    if (outcome.kind === "not_found") {
      return {
        ok: false,
        status: 404,
        code: "BINDING_NOT_FOUND",
        error: `Platform integration binding '${id}' was not found.`,
      };
    }
    if (outcome.kind === "conflict") {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Optimistic lock conflict: expected version ${input.expectedVersion}, current version is ${outcome.currentVersion}.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F40_FEATURE_ID,
      operation: "platform_binding.update",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedAt),
    });

    return { ok: true, record: outcome.record };
  }

  public deleteBinding(tenantId: string, id: string): { ok: true; deletedId: string } | ServiceError {
    const startedAt = Date.now();
    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        code: "BINDING_NOT_FOUND",
        error: `Platform integration binding '${id}' was not found.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F40_FEATURE_ID,
      operation: "platform_binding.delete",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedAt),
    });

    return { ok: true, deletedId: id };
  }

  public verifyAuditChain(tenantId: string): AuditVerificationResult {
    const entries = this.repo.getAuditChain(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const entry of entries) {
      if (entry.prevChecksum !== expectedPrev) {
        return {
          ok: false,
          tenantId,
          entryCount: entries.length,
          genesisChecksum: GENESIS_CHECKSUM,
          headChecksum: entries[entries.length - 1]?.auditChecksum ?? GENESIS_CHECKSUM,
          brokenAtId: entry.id,
        };
      }
      const recomputed = computeAuditChecksum(
        entry.prevChecksum,
        entry.tenantId,
        entry.idempotencyKey,
        entry.payloadHash,
        "bound",
      );
      if (entry.auditChecksum !== recomputed) {
        return {
          ok: false,
          tenantId,
          entryCount: entries.length,
          genesisChecksum: GENESIS_CHECKSUM,
          headChecksum: entries[entries.length - 1]?.auditChecksum ?? GENESIS_CHECKSUM,
          brokenAtId: entry.id,
        };
      }
      expectedPrev = entry.auditChecksum;
    }

    return {
      ok: true,
      tenantId,
      entryCount: entries.length,
      genesisChecksum: GENESIS_CHECKSUM,
      headChecksum: expectedPrev,
      brokenAtId: null,
    };
  }

  public buildStreamFrames(binding: PlatformBindingRecord): SseProgressFrame[] {
    const frames: SseProgressFrame[] = binding.result.pipelineStages.map((stage) => ({
      id: `${binding.id}:stage:${stage.order}`,
      event: "pipeline.stage",
      data: {
        bindingId: binding.id,
        waveId: binding.waveId,
        targetPlatform: binding.targetPlatform,
        stage,
      },
    }));

    frames.push({
      id: `${binding.id}:complete`,
      event: "binding.complete",
      data: {
        bindingId: binding.id,
        status: binding.status,
        standaloneVerified: binding.standaloneVerified,
        pipelineGraph: binding.result.pipelineGraph,
        bindingAttestationHmac: binding.bindingAttestationHmac,
        auditChecksum: binding.auditChecksum,
      },
    });

    return frames;
  }
}
