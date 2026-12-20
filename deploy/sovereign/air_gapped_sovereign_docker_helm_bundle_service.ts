import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch7FeatureFlag,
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
} from "../../server/prod/batch7-runtime.ts";
import { SovereignDeploymentRepository } from "./air_gapped_sovereign_docker_helm_bundle_adapter.ts";
import {
  F31_CONTRACT,
  F31_EVENT_TYPE,
  F31_FEATURE_ID,
  type CreateSovereignBundleInput,
  type SovereignReleaseRecord,
} from "./air_gapped_sovereign_docker_helm_bundle_schema.ts";

const DISALLOWED_PUBLIC_REGISTRIES = ["docker.io/", "ghcr.io/", "gcr.io/", "quay.io/"];

export class SovereignDeploymentService {
  private readonly db: DatabaseSync;
  private readonly repo: SovereignDeploymentRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly signingSecret: string;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new SovereignDeploymentRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.signingSecret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", options?.env);
  }

  renderHelmValuesYaml(input: CreateSovereignBundleInput): string {
    const lines: string[] = [
      `releaseTag: "${input.releaseTag}"`,
      `clusterProfile: "${input.clusterProfile}"`,
      `networkPolicy:`,
      `  egressBlocked: ${String(input.egressBlocked)}`,
      `  internalRegistryHost: "${input.internalRegistryHost}"`,
      `replicaCount: ${input.replicas}`,
      `images:`,
    ];
    for (const img of input.images) {
      lines.push(`  - name: "${img.name}"`);
      lines.push(`    ref: "${input.internalRegistryHost}/${img.repository}@${img.digest}"`);
    }
    return `${lines.join("\n")}\n`;
  }

  signReleaseAttestation(tenantId: string, releaseTag: string, manifestSha256: string): string {
    return hmacSha256Hex(this.signingSecret, `${tenantId}:${releaseTag}:${manifestSha256}`);
  }

  verifyReleaseAttestation(
    tenantId: string,
    releaseTag: string,
    manifestSha256: string,
    attestationHmac: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.signingSecret,
      `${tenantId}:${releaseTag}:${manifestSha256}`,
      attestationHmac,
    );
  }

  reconcileBundle(
    tenantId: string,
    input: CreateSovereignBundleInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: SovereignReleaseRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    const strictPinning = evaluateBatch7FeatureFlag("r15.f31.strict_digest_pinning");
    if (strictPinning && input.egressBlocked) {
      for (const img of input.images) {
        const lowerRepo = img.repository.toLowerCase();
        if (
          lowerRepo.includes(":latest") ||
          DISALLOWED_PUBLIC_REGISTRIES.some((prefix) => lowerRepo.startsWith(prefix))
        ) {
          return { status: 400, error: "AIRGAP_POLICY_VIOLATION_EXTERNAL_OR_UNPINNED_IMAGE" };
        }
      }
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return { status: 409, error: "IDEMPOTENCY_KEY_CONFLICT" };
      }
      return {
        status: 200,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F31_EVENT_TYPE, `/tenants/${tenantId}/${F31_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (input.simulateRegistryDegraded || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      const ses2 = buildSes2ErrorEnvelope(
        "CORE_F31",
        "Air-gapped OCI mirror unreachable; serving offline cached Helm chart bundle",
        { retryable: true, degradedFallbackUsed: true },
      );
      return { status: 503, error: ses2.code, ses2 };
    }

    const helmValuesYaml = this.renderHelmValuesYaml(input);
    const manifestSha256 = sha256Hex(helmValuesYaml);
    const attestationHmac = this.signReleaseAttestation(tenantId, input.releaseTag, manifestSha256);
    const bootEstimateSec = Number((18 + input.images.length * 2.5 + input.replicas * 1.2).toFixed(2));
    const durationMs = Number((performance.now() - startMs).toFixed(3));
    const nowIso = new Date().toISOString();
    const id = `f31_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const status = "reconciled";
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: SovereignReleaseRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      releaseTag: input.releaseTag,
      clusterProfile: input.clusterProfile,
      manifestSha256,
      attestationHmac,
      bootEstimateSec,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        contract: F31_CONTRACT,
        helmValuesYaml,
        imageCount: input.images.length,
        coldBootSlaMet: bootEstimateSec < 90,
        gitopsReconciled: evaluateBatch7FeatureFlag("r15.f31.airgap_gitops_reconcile"),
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
      featureId: F31_FEATURE_ID,
      operation: "sovereign.reconcile",
      units: input.images.length,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F31_FEATURE_ID,
      operation: "sovereign.reconcile",
      tenantId,
      status: "ok",
      durationMs,
      attributes: { releaseTag: input.releaseTag, clusterProfile: input.clusterProfile },
    });

    const event = buildCloudEvent(F31_EVENT_TYPE, `/tenants/${tenantId}/${F31_FEATURE_ID}`, tenantId, {
      id: record.id,
      releaseTag: record.releaseTag,
      manifestSha256,
    });
    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): SovereignReleaseRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: SovereignReleaseRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
  ): { status: 200; record: SovereignReleaseRecord } | { status: 404 | 409; error: string } {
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

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenAtId?: string } {
    const rows = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      const recomputed = computeAuditChecksum(
        row.prevChecksum,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        row.status,
      );
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F31_FEATURE_ID,
      contract: F31_CONTRACT,
      circuitState: this.circuitBreaker.getState(),
      spanCount: this.spanBuffer.size(),
      status: "ok",
    };
  }
}
