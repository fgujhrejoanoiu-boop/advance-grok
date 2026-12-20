import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch5FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch5-runtime.ts";
import { CrdtCollabRepository } from "./r11_crdt_multiplayer_co_editing_presence_adapter.ts";
import {
  F22_API_BASE,
  F22_EVENT_TYPE,
  F22_FEATURE_ID,
  type ApplyCrdtDeltaInput,
  type CrdtLwwRegister,
  type CrdtMapState,
  type CrdtOperation,
  type CrdtSnapshotRecord,
  type CrdtSnapshotView,
  type CrdtValue,
  type CreateCrdtSnapshotInput,
  type PresenceCursor,
  type PresenceSessionRecord,
  type PresenceSessionView,
  type StateVector,
  type UpsertPresenceInput,
} from "./r11_crdt_multiplayer_co_editing_presence_schema.ts";

export interface CrdtMergeResult {
  crdtState: CrdtMapState;
  stateVector: StateVector;
  resolvedValues: Record<string, CrdtValue>;
  snapshotDigest: string;
}

export interface AuditVerifyResult {
  ok: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  expectedChecksum: string | null;
  actualChecksum: string | null;
  latestChecksum: string;
}

export interface CreateSnapshotOutcome {
  ok: boolean;
  statusCode: number;
  replayed?: boolean;
  snapshot?: CrdtSnapshotView;
  event?: CloudEventEnvelope<CrdtSnapshotView>;
  errorEnvelope?: Ses2ErrorEnvelope;
  error?: string;
  code?: string;
}

export interface ApplyDeltaOutcome {
  ok: boolean;
  statusCode: number;
  snapshot?: CrdtSnapshotView;
  event?: CloudEventEnvelope<CrdtSnapshotView>;
  error?: string;
  code?: string;
}

export interface SyncDeltaOutcome {
  ok: boolean;
  statusCode: number;
  snapshotId?: string;
  docId?: string;
  serverStateVector?: StateVector;
  missingOperations?: CrdtOperation[];
  missingCount?: number;
  snapshotDigest?: string;
  error?: string;
  code?: string;
}

export interface UpsertPresenceOutcome {
  ok: boolean;
  statusCode: number;
  session?: PresenceSessionView;
  error?: string;
  code?: string;
}

export interface ListPresenceOutcome {
  docId: string;
  evictedCount: number;
  activeCount: number;
  sessions: PresenceSessionView[];
}

function compareLww(
  candidateClock: number,
  candidateClientId: string,
  current: CrdtLwwRegister,
): number {
  if (candidateClock !== current.clock) {
    return candidateClock > current.clock ? 1 : -1;
  }
  if (candidateClientId === current.clientId) {
    return 0;
  }
  return candidateClientId > current.clientId ? 1 : -1;
}

/**
 * Commutative, associative, idempotent LWW-Map + Lamport-clock CRDT merge engine.
 * Tie-breaking order: (clock DESC, clientId DESC).
 */
export function mergeCrdtOperations(
  existingState: CrdtMapState,
  existingStateVector: StateVector,
  operations: readonly CrdtOperation[],
): CrdtMergeResult {
  const nextState: CrdtMapState = {};
  for (const [key, reg] of Object.entries(existingState)) {
    nextState[key] = {
      value: reg.value,
      clock: reg.clock,
      clientId: reg.clientId,
    };
  }

  const nextVector: StateVector = {};
  for (const [clientId, clock] of Object.entries(existingStateVector)) {
    nextVector[clientId] = clock;
  }

  for (const op of operations) {
    const prevClientClock = nextVector[op.clientId] ?? 0;
    if (op.clock > prevClientClock) {
      nextVector[op.clientId] = op.clock;
    }

    const current = nextState[op.key];
    if (!current || compareLww(op.clock, op.clientId, current) > 0) {
      nextState[op.key] = {
        value: op.value,
        clock: op.clock,
        clientId: op.clientId,
      };
    }
  }

  const sortedKeys = Object.keys(nextState).sort();
  const resolvedValues: Record<string, CrdtValue> = {};
  const normalizedState: CrdtMapState = {};
  for (const key of sortedKeys) {
    const reg = nextState[key];
    if (reg) {
      normalizedState[key] = reg;
      resolvedValues[key] = reg.value;
    }
  }

  const sortedClients = Object.keys(nextVector).sort();
  const normalizedVector: StateVector = {};
  for (const clientId of sortedClients) {
    const clock = nextVector[clientId];
    if (clock !== undefined) {
      normalizedVector[clientId] = clock;
    }
  }

  const snapshotDigest = sha256Hex(canonicalJson(normalizedState));
  return {
    crdtState: normalizedState,
    stateVector: normalizedVector,
    resolvedValues,
    snapshotDigest,
  };
}

/**
 * Computes operations present in the snapshot that are unseen by remoteStateVector.
 */
export function computeMissingDelta(
  crdtState: CrdtMapState,
  remoteStateVector: StateVector,
): CrdtOperation[] {
  const missing: CrdtOperation[] = [];
  for (const [key, reg] of Object.entries(crdtState)) {
    const seenClock = remoteStateVector[reg.clientId] ?? 0;
    if (reg.clock > seenClock) {
      missing.push({
        clientId: reg.clientId,
        clock: reg.clock,
        key,
        value: reg.value,
      });
    }
  }
  missing.sort((a, b) => {
    if (a.clock !== b.clock) return a.clock - b.clock;
    if (a.clientId !== b.clientId) return a.clientId < b.clientId ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return missing;
}

function parseJsonObject<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class CrdtCollabService {
  private readonly db: DatabaseSync;
  private readonly repo: CrdtCollabRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly spans: OtelSpanRingBuffer;
  private readonly rateLimiter: TenantTokenBucketLimiter;

  constructor(
    db: DatabaseSync,
    options?: {
      rateLimitCapacity?: number;
      rateLimitRefillPerSecond?: number;
    },
  ) {
    this.db = db;
    this.repo = new CrdtCollabRepository(db);
    // [SES-2] circuit breaker: 5 failures / 30s window, 15s cooldown
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    // [SES-3] non-blocking 1000-event OTel ring buffer
    this.spans = new OtelSpanRingBuffer(1_000);
    this.rateLimiter = new TenantTokenBucketLimiter(
      options?.rateLimitCapacity ?? 120,
      options?.rateLimitRefillPerSecond ?? 60,
    );
  }

  public checkRateLimit(tenantId: string): { allowed: boolean; retryAfterSec: number } {
    return this.rateLimiter.consume(tenantId, 1);
  }

  public getHealth(): {
    featureId: string;
    status: "ok" | "degraded";
    circuitState: string;
    spanCount: number;
    spanCapacity: number;
    flags: Record<string, boolean>;
  } {
    const circuitState = this.circuitBreaker.getState();
    return {
      featureId: F22_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "ok",
      circuitState,
      spanCount: this.spans.size(),
      spanCapacity: this.spans.maxCapacity(),
      flags: {
        "r15.f22.yjs_delta_sync": evaluateBatch5FeatureFlag("r15.f22.yjs_delta_sync"),
        "r15.f22.presence_ttl_eviction": evaluateBatch5FeatureFlag("r15.f22.presence_ttl_eviction"),
      },
    };
  }

  public toView(record: CrdtSnapshotRecord): CrdtSnapshotView {
    const stateVector = parseJsonObject<StateVector>(record.state_vector_json, {});
    const crdtState = parseJsonObject<CrdtMapState>(record.crdt_state_json, {});
    const resolvedValues: Record<string, CrdtValue> = {};
    for (const [key, reg] of Object.entries(crdtState)) {
      resolvedValues[key] = reg.value;
    }
    return {
      id: record.id,
      tenantId: record.tenant_id,
      idempotencyKey: record.idempotency_key,
      docId: record.doc_id,
      stateVector,
      crdtState,
      resolvedValues,
      snapshotDigest: record.snapshot_digest,
      status: record.status,
      version: record.version,
      operationCount: Object.keys(crdtState).length,
      prevChecksum: record.prev_checksum,
      auditChecksum: record.audit_checksum,
      degradedFallbackUsed: record.degraded_fallback_used === 1,
      createdAt: record.created_at,
      updatedAt: record.updated_at,
    };
  }

  public toPresenceView(record: PresenceSessionRecord): PresenceSessionView {
    const cursor = parseJsonObject<PresenceCursor>(record.cursor_json, {
      line: 0,
      col: 0,
      selectionLen: 0,
    });
    return {
      id: record.id,
      tenantId: record.tenant_id,
      snapshotId: record.snapshot_id,
      docId: record.doc_id,
      editorId: record.editor_id,
      cursor,
      expiresAt: record.expires_at,
      updatedAt: record.updated_at,
    };
  }

  public createSnapshot(tenantId: string, input: CreateCrdtSnapshotInput): CreateSnapshotOutcome {
    const startMs = performance.now();
    const payloadCanonical = canonicalJson({
      schemaVersion: input.schemaVersion,
      docId: input.docId,
      operations: input.operations,
    });
    const payloadHash = sha256Hex(payloadCanonical);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          statusCode: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency key was already used with a different CRDT payload.",
        };
      }
      const view = this.toView(existing);
      const event = buildCloudEvent(F22_EVENT_TYPE, F22_API_BASE, tenantId, view);
      this.spans.record({
        featureId: F22_FEATURE_ID,
        tenantId,
        operation: "create_snapshot_replay",
        durationMs: performance.now() - startMs,
        status: "ok",
        attributes: { docId: input.docId, replayed: true },
      });
      return {
        ok: true,
        statusCode: 200,
        replayed: true,
        snapshot: view,
        event,
      };
    }

    let degradedFallbackUsed = false;
    let errorEnvelope: Ses2ErrorEnvelope | undefined;
    if (input.simulateWsDegraded || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      degradedFallbackUsed = true;
      errorEnvelope = buildSes2ErrorEnvelope(
        "OWN06",
        "WebSocket CRDT relay unavailable; persisted locally using deterministic LWW-Map fallback.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const merged = mergeCrdtOperations({}, {}, input.operations);
    const id = `crdt_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const status = degradedFallbackUsed ? "degraded_local_sync" : "synced";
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
      docId: input.docId,
      stateVectorJson: JSON.stringify(merged.stateVector),
      crdtStateJson: JSON.stringify(merged.crdtState),
      snapshotDigest: merged.snapshotDigest,
      status,
      version: 1,
      payloadJson: payloadCanonical,
      resultJson: JSON.stringify({
        snapshotDigest: merged.snapshotDigest,
        operationCount: input.operations.length,
        resolvedKeys: Object.keys(merged.resolvedValues).length,
      }),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: degradedFallbackUsed ? 1 : 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const latencyMs = performance.now() - startMs;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F22_FEATURE_ID,
      operation: "crdt.snapshot.create",
      units: input.operations.length,
      latencyMs,
    });

    this.spans.record({
      featureId: F22_FEATURE_ID,
      tenantId,
      operation: "create_snapshot",
      durationMs: latencyMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        docId: input.docId,
        opCount: input.operations.length,
        degraded: degradedFallbackUsed,
      },
    });

    const view = this.toView(record);
    const event = buildCloudEvent(F22_EVENT_TYPE, F22_API_BASE, tenantId, view);
    return {
      ok: true,
      statusCode: 201,
      replayed: false,
      snapshot: view,
      event,
      errorEnvelope,
    };
  }

  public getSnapshot(tenantId: string, id: string): CrdtSnapshotView | null {
    const record = this.repo.findById(tenantId, id);
    return record ? this.toView(record) : null;
  }

  public listSnapshots(
    tenantId: string,
    cursor?: string,
    limit = 20,
  ): { items: CrdtSnapshotView[]; nextCursor: string | null } {
    const result = this.repo.listByTenant(tenantId, cursor, limit);
    return {
      items: result.items.map((row) => this.toView(row)),
      nextCursor: result.nextCursor,
    };
  }

  public applyDelta(
    tenantId: string,
    id: string,
    input: ApplyCrdtDeltaInput,
  ): ApplyDeltaOutcome {
    const startMs = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        statusCode: 404,
        code: "NOT_FOUND",
        error: "CRDT snapshot not found.",
      };
    }

    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        statusCode: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Expected version ${input.expectedVersion}, but current version is ${existing.version}.`,
      };
    }

    const currentState = parseJsonObject<CrdtMapState>(existing.crdt_state_json, {});
    const currentVector = parseJsonObject<StateVector>(existing.state_vector_json, {});
    const merged = mergeCrdtOperations(currentState, currentVector, input.operations);
    const nowIso = new Date().toISOString();

    const updated = this.repo.updateWithOptimisticLock({
      id,
      tenantId,
      expectedVersion: input.expectedVersion,
      stateVectorJson: JSON.stringify(merged.stateVector),
      crdtStateJson: JSON.stringify(merged.crdtState),
      snapshotDigest: merged.snapshotDigest,
      status: existing.status,
      resultJson: JSON.stringify({
        snapshotDigest: merged.snapshotDigest,
        lastDeltaOps: input.operations.length,
        resolvedKeys: Object.keys(merged.resolvedValues).length,
      }),
      degradedFallbackUsed: existing.degraded_fallback_used,
      updatedAt: nowIso,
    });

    if (!updated) {
      return {
        ok: false,
        statusCode: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: "Concurrent update modified this CRDT snapshot.",
      };
    }

    const latencyMs = performance.now() - startMs;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F22_FEATURE_ID,
      operation: "crdt.delta.apply",
      units: input.operations.length,
      latencyMs,
    });

    this.spans.record({
      featureId: F22_FEATURE_ID,
      tenantId,
      operation: "apply_delta",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        docId: updated.doc_id,
        opCount: input.operations.length,
        version: updated.version,
      },
    });

    const view = this.toView(updated);
    const event = buildCloudEvent(F22_EVENT_TYPE, F22_API_BASE, tenantId, view);
    return {
      ok: true,
      statusCode: 200,
      snapshot: view,
      event,
    };
  }

  public syncStateVector(
    tenantId: string,
    id: string,
    remoteStateVector: StateVector,
  ): SyncDeltaOutcome {
    const startMs = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        statusCode: 404,
        code: "NOT_FOUND",
        error: "CRDT snapshot not found.",
      };
    }

    const crdtState = parseJsonObject<CrdtMapState>(existing.crdt_state_json, {});
    const serverStateVector = parseJsonObject<StateVector>(existing.state_vector_json, {});
    const missingOperations = evaluateBatch5FeatureFlag("r15.f22.yjs_delta_sync")
      ? computeMissingDelta(crdtState, remoteStateVector)
      : computeMissingDelta(crdtState, {});

    this.spans.record({
      featureId: F22_FEATURE_ID,
      tenantId,
      operation: "sync_state_vector",
      durationMs: performance.now() - startMs,
      status: "ok",
      attributes: {
        docId: existing.doc_id,
        missingCount: missingOperations.length,
      },
    });

    return {
      ok: true,
      statusCode: 200,
      snapshotId: existing.id,
      docId: existing.doc_id,
      serverStateVector,
      missingOperations,
      missingCount: missingOperations.length,
      snapshotDigest: existing.snapshot_digest,
    };
  }

  public upsertPresence(tenantId: string, input: UpsertPresenceInput): UpsertPresenceOutcome {
    const startMs = performance.now();
    const snapshot = this.repo.findById(tenantId, input.snapshotId);
    if (!snapshot) {
      return {
        ok: false,
        statusCode: 404,
        code: "SNAPSHOT_NOT_FOUND",
        error: "Referenced CRDT snapshot does not exist for this tenant.",
      };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + input.ttlSec * 1_000).toISOString();

    const record = this.repo.upsertPresence({
      id: `prs_${randomUUID()}`,
      tenantId,
      snapshotId: input.snapshotId,
      docId: input.docId,
      editorId: input.editorId,
      cursorJson: JSON.stringify(input.cursor),
      expiresAt,
      updatedAt: nowIso,
    });

    this.spans.record({
      featureId: F22_FEATURE_ID,
      tenantId,
      operation: "upsert_presence",
      durationMs: performance.now() - startMs,
      status: "ok",
      attributes: { docId: input.docId, editorId: input.editorId, ttlSec: input.ttlSec },
    });

    return {
      ok: true,
      statusCode: 200,
      session: this.toPresenceView(record),
    };
  }

  public listActivePresence(tenantId: string, docId: string, nowIso = new Date().toISOString()): ListPresenceOutcome {
    const shouldEvict = evaluateBatch5FeatureFlag("r15.f22.presence_ttl_eviction");
    const effectiveNow = shouldEvict ? nowIso : "1970-01-01T00:00:00.000Z";
    const result = this.repo.listActivePresence(tenantId, docId, effectiveNow);
    return {
      docId,
      evictedCount: result.evictedCount,
      activeCount: result.sessions.length,
      sessions: result.sessions.map((row) => this.toPresenceView(row)),
    };
  }

  public deleteSnapshot(tenantId: string, id: string): boolean {
    const startMs = performance.now();
    const deleted = this.repo.deleteById(tenantId, id);
    if (deleted) {
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F22_FEATURE_ID,
        operation: "crdt.snapshot.delete",
        units: 1,
        latencyMs: performance.now() - startMs,
      });
    }
    return deleted;
  }

  public verifyAuditChain(tenantId: string): AuditVerifyResult {
    const rows = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;

    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          ok: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          expectedChecksum: expectedPrev,
          actualChecksum: row.prev_checksum,
          latestChecksum: expectedPrev,
        };
      }
      const recomputed = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (recomputed !== row.audit_checksum) {
        return {
          ok: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          expectedChecksum: recomputed,
          actualChecksum: row.audit_checksum,
          latestChecksum: expectedPrev,
        };
      }
      expectedPrev = row.audit_checksum;
    }

    return {
      ok: true,
      checkedCount: rows.length,
      brokenAtId: null,
      expectedChecksum: null,
      actualChecksum: null,
      latestChecksum: expectedPrev,
    };
  }
}
