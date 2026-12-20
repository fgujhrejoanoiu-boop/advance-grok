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
import { OfflinePwaSyncRepository } from "./offline_first_responsive_pwa_push_alerts_adapter.ts";
import {
  F34_CONTRACT,
  F34_EVENT_TYPE,
  F34_FEATURE_ID,
  type CreatePwaSyncInput,
  type OfflineMutation,
  type PwaCapabilities,
  type PwaSyncRecord,
  type PwaSyncResult,
  type PwaSyncStatus,
  type ReconciledEntityWrite,
  type SignedPushAlert,
  type SignPushAlertInput,
} from "./offline_first_responsive_pwa_push_alerts_schema.ts";

export interface ReconcileOutcome {
  kind: "created" | "replayed";
  record: PwaSyncRecord;
  result: PwaSyncResult;
  cloudEvent: CloudEventEnvelope<PwaSyncResult>;
  ses2Error?: Ses2ErrorEnvelope;
}

export interface ConflictOutcome {
  kind: "idempotency_conflict";
  message: string;
}

export type SyncQueueOutcome = ReconcileOutcome | ConflictOutcome;

export interface AuditVerifyResult {
  valid: boolean;
  recordCount: number;
  headChecksum: string;
  brokenAtId: string | null;
}

export interface OfflinePwaServiceDeps {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

const DEFAULT_CAPABILITIES: PwaCapabilities = {
  serviceWorker: true,
  manifestValid: true,
  offlineCache: true,
  httpsEnabled: true,
  responsiveViewport: true,
};

export function computeLighthousePwaScore(capabilities?: Partial<PwaCapabilities>): number {
  const resolved: PwaCapabilities = {
    serviceWorker: capabilities?.serviceWorker ?? DEFAULT_CAPABILITIES.serviceWorker,
    manifestValid: capabilities?.manifestValid ?? DEFAULT_CAPABILITIES.manifestValid,
    offlineCache: capabilities?.offlineCache ?? DEFAULT_CAPABILITIES.offlineCache,
    httpsEnabled: capabilities?.httpsEnabled ?? DEFAULT_CAPABILITIES.httpsEnabled,
    responsiveViewport: capabilities?.responsiveViewport ?? DEFAULT_CAPABILITIES.responsiveViewport,
  };
  let score = 0;
  if (resolved.serviceWorker) score += 20;
  if (resolved.manifestValid) score += 20;
  if (resolved.offlineCache) score += 20;
  if (resolved.httpsEnabled) score += 20;
  if (resolved.responsiveViewport) score += 20;
  return score;
}

export function reconcileOfflineMutations(
  mutations: readonly OfflineMutation[],
  lastKnownCursor: number,
): {
  syncCursor: number;
  receivedCount: number;
  deduplicatedCount: number;
  appliedCount: number;
  conflictCount: number;
  resolvedWrites: ReconciledEntityWrite[];
} {
  const seenMutationIds = new Set<string>();
  const uniqueMutations: OfflineMutation[] = [];
  let deduplicatedCount = 0;

  for (const mutation of mutations) {
    if (seenMutationIds.has(mutation.mutationId)) {
      deduplicatedCount += 1;
      continue;
    }
    seenMutationIds.add(mutation.mutationId);
    uniqueMutations.push(mutation);
  }

  const byEntityKey = new Map<string, OfflineMutation>();
  let conflictCount = 0;

  for (const mutation of uniqueMutations) {
    const existing = byEntityKey.get(mutation.entityKey);
    if (!existing) {
      byEntityKey.set(mutation.entityKey, mutation);
      continue;
    }
    conflictCount += 1;
    if (
      mutation.clientSeq > existing.clientSeq ||
      (mutation.clientSeq === existing.clientSeq && mutation.mutationId > existing.mutationId)
    ) {
      byEntityKey.set(mutation.entityKey, mutation);
    }
  }

  const resolvedWrites: ReconciledEntityWrite[] = Array.from(byEntityKey.values())
    .sort((a, b) => (a.clientSeq !== b.clientSeq ? a.clientSeq - b.clientSeq : a.entityKey.localeCompare(b.entityKey)))
    .map((m) => ({
      mutationId: m.mutationId,
      clientSeq: m.clientSeq,
      op: m.op,
      entityKey: m.entityKey,
      payload: m.payload,
    }));

  const appliedCount = resolvedWrites.length;
  return {
    syncCursor: lastKnownCursor + appliedCount,
    receivedCount: mutations.length,
    deduplicatedCount,
    appliedCount,
    conflictCount,
    resolvedWrites,
  };
}

export class OfflinePwaService {
  private readonly db: DatabaseSync;
  private readonly repo: OfflinePwaSyncRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly signingSecret: string;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;

  constructor(deps: OfflinePwaServiceDeps) {
    this.db = deps.db;
    this.repo = new OfflinePwaSyncRepository(deps.db);
    this.env = deps.env ?? process.env;
    this.signingSecret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    this.breaker = new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.limiter = new TenantTokenBucketLimiter(deps.rateLimitCapacity ?? 30, 1);
    this.spans = new OtelSpanRingBuffer(1_000);
  }

  public consumeRateLimit(tenantId: string): { allowed: boolean; retryAfterSec: number } {
    return this.limiter.consume(tenantId, 1);
  }

  public getHealth(tenantId: string): {
    status: "ok" | "degraded";
    featureId: string;
    contract: string;
    circuitState: string;
    spanBufferSize: number;
    flags: { offlineOpfsSync: boolean };
    auditValid: boolean;
  } {
    const audit = this.verifyAuditChain(tenantId);
    const circuitState = this.breaker.getState();
    return {
      status: circuitState === "open" || !audit.valid ? "degraded" : "ok",
      featureId: F34_FEATURE_ID,
      contract: F34_CONTRACT,
      circuitState,
      spanBufferSize: this.spans.size(),
      flags: {
        offlineOpfsSync: evaluateBatch7FeatureFlag("r15.f34.offline_opfs_sync"),
      },
      auditValid: audit.valid,
    };
  }

  public reconcileAndPersist(tenantId: string, input: CreatePwaSyncInput): SyncQueueOutcome {
    const startedMs = Date.now();
    const canonicalPayload = canonicalJson(input);
    const payloadHash = sha256Hex(canonicalPayload);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        this.spans.record({
          featureId: F34_FEATURE_ID,
          operation: "reconcile_sync_queue",
          tenantId,
          status: "error",
          durationMs: Date.now() - startedMs,
          attributes: { reason: "idempotency_payload_mismatch" },
        });
        return {
          kind: "idempotency_conflict",
          message: `Idempotency key '${input.idempotencyKey}' already used with a different payload.`,
        };
      }
      const existingResult = JSON.parse(existing.resultJson) as PwaSyncResult;
      const cloudEvent = buildCloudEvent(F34_EVENT_TYPE, `/${F34_FEATURE_ID}`, tenantId, existingResult);
      this.spans.record({
        featureId: F34_FEATURE_ID,
        operation: "reconcile_sync_queue",
        tenantId,
        status: existing.degradedFallbackUsed ? "degraded" : "ok",
        durationMs: Date.now() - startedMs,
        attributes: { replayed: true, syncCursor: existing.syncCursor },
      });
      return {
        kind: "replayed",
        record: existing,
        result: existingResult,
        cloudEvent,
      };
    }

    const reconciled = reconcileOfflineMutations(input.mutations, input.lastKnownCursor);
    const lighthousePwaScore = computeLighthousePwaScore(input.pwaCapabilities);
    const lighthouseSlaMet = lighthousePwaScore >= 95;

    let degradedFallbackUsed = false;
    let ses2Error: Ses2ErrorEnvelope | undefined;
    if (input.simulatePushDegraded || !this.breaker.allowRequest()) {
      degradedFallbackUsed = true;
      this.breaker.recordFailure();
      ses2Error = buildSes2ErrorEnvelope(
        "CORE_F34",
        "Push alert dispatch gateway unavailable; offline sync cursor committed with queued push retry.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.breaker.recordSuccess();
    }

    const status: PwaSyncStatus = reconciled.conflictCount > 0 ? "conflict_resolved" : "synced";
    const id = `pwa_${randomUUID()}`;
    const now = new Date().toISOString();

    const cloudEventPreview = buildCloudEvent(F34_EVENT_TYPE, `/${F34_FEATURE_ID}`, tenantId, {
      deviceId: input.deviceId,
      lastKnownCursor: input.lastKnownCursor,
      syncCursor: reconciled.syncCursor,
      receivedCount: reconciled.receivedCount,
      deduplicatedCount: reconciled.deduplicatedCount,
      appliedCount: reconciled.appliedCount,
      conflictCount: reconciled.conflictCount,
      resolvedWrites: reconciled.resolvedWrites,
      lighthousePwaScore,
      lighthouseSlaMet,
      pushDispatchStatus: degradedFallbackUsed ? "degraded" : "ready",
      offlineQueueEngine: "indexeddb_opfs",
      degradedFallbackUsed,
      cloudEventId: "",
    } satisfies PwaSyncResult);

    const result: PwaSyncResult = {
      ...cloudEventPreview.data,
      cloudEventId: cloudEventPreview.id,
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      deviceId: input.deviceId,
      syncCursor: reconciled.syncCursor,
      lighthousePwaScore,
      status,
      payloadJson: canonicalPayload,
      resultJson: JSON.stringify(result),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    });

    const durationMs = Date.now() - startedMs;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F34_FEATURE_ID,
      operation: "reconcile_sync_queue",
      units: reconciled.appliedCount,
      latencyMs: durationMs,
    });

    this.spans.record({
      featureId: F34_FEATURE_ID,
      operation: "reconcile_sync_queue",
      tenantId,
      status: degradedFallbackUsed ? "degraded" : "ok",
      durationMs,
      attributes: {
        syncCursor: reconciled.syncCursor,
        deduplicatedCount: reconciled.deduplicatedCount,
        conflictCount: reconciled.conflictCount,
        lighthousePwaScore,
      },
    });

    const cloudEvent = {
      ...cloudEventPreview,
      data: result,
    };

    return {
      kind: "created",
      record,
      result,
      cloudEvent,
      ses2Error,
    };
  }

  public signPushAlert(tenantId: string, input: SignPushAlertInput): SignedPushAlert {
    const startedMs = Date.now();
    const issuedAt = new Date().toISOString();
    const canonicalPayload = canonicalJson({
      tenantId,
      deviceId: input.deviceId,
      title: input.title,
      body: input.body,
      urgency: input.urgency,
      issuedAt,
      contract: F34_CONTRACT,
    });
    const signatureHmac = hmacSha256Hex(this.signingSecret, canonicalPayload);

    this.spans.record({
      featureId: F34_FEATURE_ID,
      operation: "sign_push_alert",
      tenantId,
      status: "ok",
      durationMs: Date.now() - startedMs,
      attributes: { deviceId: input.deviceId, urgency: input.urgency },
    });

    return {
      deviceId: input.deviceId,
      title: input.title,
      body: input.body,
      urgency: input.urgency,
      issuedAt,
      signatureHmac,
      algorithm: "hmac-sha256",
      contract: F34_CONTRACT,
    };
  }

  public verifyPushAlertSignature(tenantId: string, alert: SignedPushAlert): boolean {
    const canonicalPayload = canonicalJson({
      tenantId,
      deviceId: alert.deviceId,
      title: alert.title,
      body: alert.body,
      urgency: alert.urgency,
      issuedAt: alert.issuedAt,
      contract: alert.contract,
    });
    return verifyHmacSha256Hex(this.signingSecret, canonicalPayload, alert.signatureHmac);
  }

  public listRecords(tenantId: string, limit = 50, deviceId?: string): PwaSyncRecord[] {
    return this.repo.listByTenant(tenantId, limit, deviceId);
  }

  public getRecord(tenantId: string, id: string): PwaSyncRecord | null {
    return this.repo.findById(tenantId, id);
  }

  public updateRecord(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: PwaSyncStatus,
  ): { kind: "updated"; record: PwaSyncRecord } | { kind: "not_found" } | { kind: "conflict"; currentVersion: number } {
    return this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion,
      status,
      updatedAt: new Date().toISOString(),
    });
  }

  public deleteRecord(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  public verifyAuditChain(tenantId: string): AuditVerifyResult {
    const rows = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return {
          valid: false,
          recordCount: rows.length,
          headChecksum: row.auditChecksum,
          brokenAtId: row.id,
        };
      }
      const recomputedSynced = computeAuditChecksum(
        row.prevChecksum,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        row.status,
      );
      const recomputedInitial =
        row.version > 1
          ? computeAuditChecksum(
              row.prevChecksum,
              row.tenantId,
              row.idempotencyKey,
              row.payloadHash,
              "synced",
            )
          : recomputedSynced;
      const recomputedConflict =
        row.version > 1
          ? computeAuditChecksum(
              row.prevChecksum,
              row.tenantId,
              row.idempotencyKey,
              row.payloadHash,
              "conflict_resolved",
            )
          : recomputedSynced;

      if (
        row.auditChecksum !== recomputedSynced &&
        row.auditChecksum !== recomputedInitial &&
        row.auditChecksum !== recomputedConflict
      ) {
        return {
          valid: false,
          recordCount: rows.length,
          headChecksum: row.auditChecksum,
          brokenAtId: row.id,
        };
      }
      expectedPrev = row.auditChecksum;
    }
    return {
      valid: true,
      recordCount: rows.length,
      headChecksum: expectedPrev,
      brokenAtId: null,
    };
  }
}
