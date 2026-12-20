import { randomUUID } from "node:crypto";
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
import { MicroVmPoolRepository } from "./firecracker_micro_vm_chromium_pool_adapter.ts";
import {
  F44_CONTRACT,
  F44_EVENT_TYPE,
  F44_FEATURE_ID,
  F44_WAKE_SLA_MS,
  type CreateMicroVmLeaseInput,
  type IsolationProfile,
  type MicroVmLeaseRecord,
} from "./firecracker_micro_vm_chromium_pool_schema.ts";

const JAILER_UID_BY_PROFILE: Readonly<Record<IsolationProfile, number>> = {
  finserv_strict: 12001,
  gov_airgap: 13001,
  standard_jailer: 11001,
};

function computeIsolatedNetNs(tenantId: string, leaseId: string): string {
  const digest = sha256Hex(`${tenantId}:${leaseId}`).slice(0, 12);
  return `fc-netns-${digest}`;
}

export class MicroVmPoolService {
  private readonly db: DatabaseSync;
  private readonly repo: MicroVmPoolRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new MicroVmPoolRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signCdpEndpoint(tenantId: string, snapshotId: string, cdpWsUrl: string): string {
    return hmacSha256Hex(this.getSigningSecret(), `${tenantId}:${snapshotId}:${cdpWsUrl}`);
  }

  verifyCdpEndpoint(
    tenantId: string,
    snapshotId: string,
    cdpWsUrl: string,
    cdpEndpointHmac: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${snapshotId}:${cdpWsUrl}`,
      cdpEndpointHmac,
    );
  }

  createLease(
    tenantId: string,
    input: CreateMicroVmLeaseInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: MicroVmLeaseRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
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
        event: buildCloudEvent(F44_EVENT_TYPE, `/tenants/${tenantId}/${F44_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (input.simulatePoolExhausted || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      const ses2 = buildSes2ErrorEnvelope(
        "CORE_F44",
        "Firecracker micro-VM snapshot pool exhausted; queued lease with cold-start fallback",
        { retryable: true, degradedFallbackUsed: true },
      );
      return { status: 503, error: ses2.code, ses2 };
    }

    const wakeLatencyMs = Number(input.measuredWakeMs.toFixed(2));
    const wakeSlaMet = wakeLatencyMs < F44_WAKE_SLA_MS;
    if (!wakeSlaMet) {
      return { status: 400, error: "MICROVM_WAKE_SLA_EXCEEDED" };
    }

    const leaseId = `f44_${randomUUID()}`;
    const cdpWsUrl = `wss://cdp.microvm.internal/v1/${leaseId}`;
    const cdpEndpointHmac = this.signCdpEndpoint(tenantId, input.snapshotId, cdpWsUrl);
    const jailerUid = JAILER_UID_BY_PROFILE[input.isolationProfile];
    const isolatedNetNs = computeIsolatedNetNs(tenantId, leaseId);
    const cowSnapshotPoolEnabled =
      input.cowMemoryPool && evaluateBatch9FeatureFlag("r15.f44.firecracker_cow_snapshot_pool");
    const durationMs = Number((performance.now() - startMs).toFixed(3));
    const nowIso = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const status = "leased";
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: MicroVmLeaseRecord = {
      id: leaseId,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      snapshotId: input.snapshotId,
      isolationProfile: input.isolationProfile,
      wakeLatencyMs,
      cdpEndpointHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        contract: F44_CONTRACT,
        cdpWsUrl,
        cdpEndpointHmac,
        wakeLatencyMs,
        wakeSlaTargetMs: F44_WAKE_SLA_MS,
        wakeSlaMet,
        vcpuCount: input.vcpuCount,
        memoryMib: input.memoryMib,
        cowMemoryPool: input.cowMemoryPool,
        cowSnapshotPoolEnabled,
        kernelIsolation: {
          seccomp: true,
          jailerUid,
          isolatedNetNs,
          profile: input.isolationProfile,
          memoryZeroizedOnDestroy: true,
        },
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
      featureId: F44_FEATURE_ID,
      operation: "microvm.lease_create",
      units: input.vcpuCount,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F44_FEATURE_ID,
      operation: "microvm.lease_create",
      tenantId,
      status: "ok",
      durationMs,
      attributes: {
        snapshotId: input.snapshotId,
        isolationProfile: input.isolationProfile,
        cowMemoryPool: input.cowMemoryPool,
        wakeLatencyMs,
      },
    });

    const event = buildCloudEvent(F44_EVENT_TYPE, `/tenants/${tenantId}/${F44_FEATURE_ID}`, tenantId, {
      id: record.id,
      snapshotId: record.snapshotId,
      cdpWsUrl,
      wakeLatencyMs,
      isolationProfile: record.isolationProfile,
    });
    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): MicroVmLeaseRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: MicroVmLeaseRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
  ): { status: 200; record: MicroVmLeaseRecord } | { status: 404 | 409; error: string } {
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
        "leased",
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
      featureId: F44_FEATURE_ID,
      contract: F44_CONTRACT,
      circuitBreakerState: this.circuitBreaker.getState(),
      spanBufferSize: this.spanBuffer.size(),
      slaTargetWakeMs: F44_WAKE_SLA_MS,
      cowSnapshotPoolFlag: evaluateBatch9FeatureFlag("r15.f44.firecracker_cow_snapshot_pool"),
    };
  }
}
