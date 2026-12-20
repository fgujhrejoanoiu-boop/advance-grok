import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch8FeatureFlag,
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
import { FederationLinkRepository } from "./cross_org_federated_sharing_data_marketplace_adapter.ts";
import {
  F37_API_BASE,
  F37_CONTRACT,
  F37_EVENT_TYPE,
  F37_FEATURE_ID,
  F37_SLA_NEGOTIATION_MS,
  type CreateFederationLinkInput,
  type FederationLinkAuditVerification,
  type FederationLinkRecord,
  type FederationLinkResult,
  type UpdateFederationLinkInput,
  type VerifyHandshakeInput,
} from "./cross_org_federated_sharing_data_marketplace_schema.ts";

export class FederationLinkError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly envelope?: Ses2ErrorEnvelope;

  constructor(
    status: number,
    code: string,
    message: string,
    envelope?: Ses2ErrorEnvelope,
  ) {
    super(message);
    this.name = "FederationLinkError";
    this.status = status;
    this.code = code;
    this.envelope = envelope;
  }
}

export interface FederationLinkServiceOptions {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
  slaThresholdMs?: number;
  failureThreshold?: number;
  windowMs?: number;
  cooldownMs?: number;
}

export interface CreateFederationLinkOutcome {
  idempotentReplay: boolean;
  link: FederationLinkRecord;
  event: CloudEventEnvelope<FederationLinkRecord>;
  ses2Envelope: Ses2ErrorEnvelope | null;
}

export interface HandshakeVerificationResult {
  valid: boolean;
  partnerOrgId: string;
  negotiatedCapabilities: string[];
  verifiedAt: string;
}

export class FederationLinkService {
  private readonly db: DatabaseSync;
  private readonly env: Record<string, string | undefined>;
  private readonly repo: FederationLinkRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;
  private readonly slaThresholdMs: number;

  constructor(options: FederationLinkServiceOptions) {
    this.db = options.db;
    this.env = options.env ?? process.env;
    this.repo = new FederationLinkRepository(options.db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(
      options.failureThreshold ?? 5,
      options.windowMs ?? 30_000,
      options.cooldownMs ?? 15_000,
    );
    this.rateLimiter = new TenantTokenBucketLimiter(
      options.rateLimitCapacity ?? 30,
      1,
    );
    this.spans = new OtelSpanRingBuffer(1_000);
    this.slaThresholdMs = options.slaThresholdMs ?? F37_SLA_NEGOTIATION_MS;
  }

  public checkRateLimit(tenantId: string): { allowed: boolean; retryAfterSec: number } {
    return this.rateLimiter.consume(tenantId, 1);
  }

  public getHealth(): {
    featureId: string;
    contract: string;
    status: "ok" | "degraded";
    circuitState: string;
    slaThresholdMs: number;
    capabilityHandshakeEnabled: boolean;
    spanCount: number;
  } {
    const circuitState = this.circuitBreaker.getState();
    return {
      featureId: F37_FEATURE_ID,
      contract: F37_CONTRACT,
      status: circuitState === "open" ? "degraded" : "ok",
      circuitState,
      slaThresholdMs: this.slaThresholdMs,
      capabilityHandshakeEnabled: evaluateBatch8FeatureFlag(
        "r15.f37.federation_capability_handshake",
      ),
      spanCount: this.spans.size(),
    };
  }

  public getRecentSpans(limit = 25): OtelSpanRecord[] {
    return this.spans.snapshot(limit);
  }

  public negotiateCapabilities(
    requested: readonly string[],
    supported: readonly string[],
  ): { negotiated: string[]; rejected: string[] } {
    const supportedSet = new Set(supported.map((cap) => cap.trim()));
    const negotiatedSet = new Set<string>();
    const rejectedSet = new Set<string>();

    for (const raw of requested) {
      const cap = raw.trim();
      if (supportedSet.has(cap)) {
        negotiatedSet.add(cap);
      } else {
        rejectedSet.add(cap);
      }
    }

    return {
      negotiated: [...negotiatedSet].sort(),
      rejected: [...rejectedSet].sort(),
    };
  }

  private buildHandshakePayload(
    tenantId: string,
    partnerOrgId: string,
    negotiatedCapabilities: readonly string[],
  ): string {
    const sortedCaps = [...new Set(negotiatedCapabilities.map((c) => c.trim()))].sort();
    return canonicalJson({
      featureId: F37_FEATURE_ID,
      tenantId,
      partnerOrgId,
      negotiatedCapabilities: sortedCaps,
    });
  }

  public signHandshake(
    tenantId: string,
    partnerOrgId: string,
    negotiatedCapabilities: readonly string[],
  ): string {
    const secret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    const payload = this.buildHandshakePayload(
      tenantId,
      partnerOrgId,
      negotiatedCapabilities,
    );
    return hmacSha256Hex(secret, payload);
  }

  public verifyHandshake(
    tenantId: string,
    input: VerifyHandshakeInput,
  ): HandshakeVerificationResult {
    const secret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    const sortedCaps = [...new Set(input.negotiatedCapabilities.map((c) => c.trim()))].sort();
    const payload = this.buildHandshakePayload(
      tenantId,
      input.partnerOrgId,
      sortedCaps,
    );
    const valid = verifyHmacSha256Hex(secret, payload, input.handshakeHmac);
    this.spans.record({
      featureId: F37_FEATURE_ID,
      tenantId,
      operation: "handshake.verify",
      durationMs: 0,
      status: valid ? "ok" : "error",
      attributes: {
        partnerOrgId: input.partnerOrgId,
        capabilityCount: sortedCaps.length,
        valid,
      },
    });
    return {
      valid,
      partnerOrgId: input.partnerOrgId,
      negotiatedCapabilities: sortedCaps,
      verifiedAt: new Date().toISOString(),
    };
  }

  public createFederationLink(
    tenantId: string,
    input: CreateFederationLinkInput,
  ): CreateFederationLinkOutcome {
    const startMs = performance.now();
    const payloadHash = sha256Hex(canonicalJson(input));

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new FederationLinkError(
          409,
          "IDEMPOTENCY_CONFLICT",
          `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        );
      }
      return {
        idempotentReplay: true,
        link: existing,
        event: buildCloudEvent(F37_EVENT_TYPE, F37_API_BASE, tenantId, existing),
        ses2Envelope: null,
      };
    }

    if (input.simulateFederationDegraded || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      const envelope = buildSes2ErrorEnvelope(
        "R15_F37",
        "Federated partner control plane is temporarily unavailable; degraded fallback triggered.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
      this.spans.record({
        featureId: F37_FEATURE_ID,
        tenantId,
        operation: "federation_link.create",
        durationMs: Math.max(0, performance.now() - startMs),
        status: "degraded",
        attributes: {
          partnerOrgId: input.partnerOrgId,
          degradedFallbackUsed: true,
        },
      });
      throw new FederationLinkError(503, envelope.code, envelope.error, envelope);
    }

    const negStartMs = performance.now();
    const { negotiated, rejected } = this.negotiateCapabilities(
      input.requestedCapabilities,
      input.supportedCapabilities,
    );
    const negotiationLatencyMs = Math.max(0, performance.now() - negStartMs);

    if (negotiated.length === 0) {
      this.spans.record({
        featureId: F37_FEATURE_ID,
        tenantId,
        operation: "federation_link.negotiate",
        durationMs: negotiationLatencyMs,
        status: "error",
        attributes: {
          partnerOrgId: input.partnerOrgId,
          reason: "NO_COMMON_CAPABILITIES",
        },
      });
      throw new FederationLinkError(
        400,
        "NO_COMMON_CAPABILITIES",
        "Capability handshake failed: no common capabilities between requested and supported sets.",
      );
    }

    const handshakeHmac = this.signHandshake(
      tenantId,
      input.partnerOrgId,
      negotiated,
    );
    const slaPassed = negotiationLatencyMs < this.slaThresholdMs;
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(
      Date.now() + input.ttlHours * 3_600_000,
    ).toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const status = "negotiated" as const;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const result: FederationLinkResult = {
      partnerOrgId: input.partnerOrgId,
      negotiatedCapabilities: negotiated,
      rejectedCapabilities: rejected,
      rebacScope: input.rebacScope,
      ttlHours: input.ttlHours,
      expiresAt,
      negotiationLatencyMs,
      slaThresholdMs: this.slaThresholdMs,
      slaPassed,
      handshakeHmac,
      handshakeAlgorithm: "HMAC-SHA256",
      degradedFallbackUsed: false,
    };

    const record: FederationLinkRecord = {
      id: `fed_${randomUUID()}`,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      partnerOrgId: input.partnerOrgId,
      negotiatedCapabilities: negotiated,
      negotiationLatencyMs,
      handshakeHmac,
      status,
      version: 1,
      payload: input,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.repo.insert(record);
    this.circuitBreaker.recordSuccess();

    const totalLatencyMs = Math.max(0, performance.now() - startMs);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F37_FEATURE_ID,
      operation: "federation_link.create",
      units: negotiated.length,
      latencyMs: totalLatencyMs,
    });

    this.spans.record({
      featureId: F37_FEATURE_ID,
      tenantId,
      operation: "federation_link.create",
      durationMs: totalLatencyMs,
      status: slaPassed ? "ok" : "degraded",
      attributes: {
        partnerOrgId: input.partnerOrgId,
        capabilityCount: negotiated.length,
        negotiationLatencyMs,
        slaPassed,
      },
    });

    return {
      idempotentReplay: false,
      link: record,
      event: buildCloudEvent(F37_EVENT_TYPE, F37_API_BASE, tenantId, record),
      ses2Envelope: null,
    };
  }

  public getFederationLink(tenantId: string, id: string): FederationLinkRecord {
    const record = this.repo.findById(tenantId, id);
    if (!record) {
      throw new FederationLinkError(
        404,
        "NOT_FOUND",
        `Federation link '${id}' not found for tenant.`,
      );
    }
    return record;
  }

  public listFederationLinks(tenantId: string, limit = 50): FederationLinkRecord[] {
    return this.repo.listByTenant(tenantId, limit);
  }

  public updateFederationLink(
    tenantId: string,
    id: string,
    input: UpdateFederationLinkInput,
  ): FederationLinkRecord {
    const updatedAt = new Date().toISOString();
    const outcome = this.repo.updateStatusOptimistic(
      tenantId,
      id,
      input.expectedVersion,
      input.status,
      updatedAt,
    );
    if (outcome === "not_found") {
      throw new FederationLinkError(
        404,
        "NOT_FOUND",
        `Federation link '${id}' not found for tenant.`,
      );
    }
    if (outcome === "conflict") {
      throw new FederationLinkError(
        409,
        "VERSION_CONFLICT",
        `Optimistic lock failed for federation link '${id}' at expected version ${input.expectedVersion}.`,
      );
    }
    return this.getFederationLink(tenantId, id);
  }

  public deleteFederationLink(tenantId: string, id: string): void {
    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      throw new FederationLinkError(
        404,
        "NOT_FOUND",
        `Federation link '${id}' not found for tenant.`,
      );
    }
  }

  public verifyAuditChain(tenantId: string): FederationLinkAuditVerification {
    return this.repo.verifyAuditChain(tenantId);
  }
}
