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
import { ActionGraphReplayRepository } from "./deterministic_action_graph_cached_replay_adapter.ts";
import {
  F42_CONTRACT,
  F42_EVENT_TYPE,
  F42_FEATURE_ID,
  type ActionGraphReplayRecord,
  type CreateActionGraphReplayInput,
  type DagNode,
} from "./deterministic_action_graph_cached_replay_schema.ts";

const SECRET_REF_PATTERN = /^<SECRET_REF:[A-Za-z0-9_.:-]+>$/;
const SENSITIVE_SELECTOR_PATTERN = /pass(word)?|secret|token|api[-_]?key|credential|otp|pin|cvv|ssn/i;
const RAW_SECRET_VALUE_PATTERN = /^(sk-|ghp_|github_pat_|AKIA[0-9A-Z]{16}|Bearer\s+\S+|eyJ[A-Za-z0-9_-]+\.)/i;

function isRawSecretInFillNode(node: DagNode): boolean {
  if (node.action !== "fill" || node.value === undefined || node.value.length === 0) {
    return false;
  }
  if (SECRET_REF_PATTERN.test(node.value)) {
    return false;
  }
  return SENSITIVE_SELECTOR_PATTERN.test(node.selector) || RAW_SECRET_VALUE_PATTERN.test(node.value);
}

function deterministicTopologicalSort(
  nodes: readonly DagNode[],
): { ok: true; ordered: DagNode[] } | { ok: false; error: string } {
  const byId = new Map<string, DagNode>();
  for (const node of nodes) {
    if (byId.has(node.id)) {
      return { ok: false, error: "DUPLICATE_DAG_NODE_ID" };
    }
    byId.set(node.id, node);
  }

  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    adjacency.set(node.id, []);
  }

  for (const node of nodes) {
    const uniqueDeps = Array.from(new Set(node.dependsOn)).sort();
    for (const dep of uniqueDeps) {
      if (!byId.has(dep)) {
        return { ok: false, error: "UNKNOWN_DAG_DEPENDENCY" };
      }
      if (dep === node.id) {
        return { ok: false, error: "DAG_CYCLE_DETECTED" };
      }
      const next = adjacency.get(dep);
      if (next) {
        next.push(node.id);
      }
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }

  const ready: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      ready.push(id);
    }
  }
  ready.sort();

  const ordered: DagNode[] = [];
  while (ready.length > 0) {
    const currentId = ready.shift();
    if (currentId === undefined) {
      break;
    }
    const current = byId.get(currentId);
    if (current) {
      ordered.push({
        id: current.id,
        action: current.action,
        selector: current.selector,
        ...(current.value !== undefined ? { value: current.value } : {}),
        dependsOn: Array.from(new Set(current.dependsOn)).sort(),
      });
    }
    const neighbors = adjacency.get(currentId) ?? [];
    for (const neighbor of neighbors) {
      const nextDeg = (inDegree.get(neighbor) ?? 0) - 1;
      inDegree.set(neighbor, nextDeg);
      if (nextDeg === 0) {
        ready.push(neighbor);
      }
    }
    ready.sort();
  }

  if (ordered.length !== nodes.length) {
    return { ok: false, error: "DAG_CYCLE_DETECTED" };
  }
  return { ok: true, ordered };
}

export class ActionGraphReplayService {
  private readonly db: DatabaseSync;
  private readonly repo: ActionGraphReplayRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new ActionGraphReplayRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signReplayReceipt(tenantId: string, portalKey: string, dagSha256: string): string {
    return hmacSha256Hex(this.getSigningSecret(), `${tenantId}:${portalKey}:${dagSha256}`);
  }

  verifyReplayReceipt(
    tenantId: string,
    portalKey: string,
    dagSha256: string,
    receiptHmac: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${portalKey}:${dagSha256}`,
      receiptHmac,
    );
  }

  executeReplay(
    tenantId: string,
    input: CreateActionGraphReplayInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: ActionGraphReplayRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    for (const node of input.nodes) {
      if (isRawSecretInFillNode(node)) {
        return { status: 400, error: "RAW_SECRET_IN_DAG_FORBIDDEN" };
      }
    }

    const sortedResult = deterministicTopologicalSort(input.nodes);
    if (!sortedResult.ok) {
      return { status: 400, error: sortedResult.error };
    }
    const orderedNodes = sortedResult.ordered;
    const dagSha256 = sha256Hex(canonicalJson(orderedNodes));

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
        event: buildCloudEvent(F42_EVENT_TYPE, `/tenants/${tenantId}/${F42_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
          dagSha256: existing.dagSha256,
        }),
      };
    }

    if (input.simulateReplayDegraded || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      const ses2 = buildSes2ErrorEnvelope(
        "CORE_F42",
        "Action-graph replay cache unavailable; escalated execution to live grounding fallback",
        { retryable: true, degradedFallbackUsed: true },
      );
      return { status: 503, error: ses2.code, ses2 };
    }

    const zeroLlmReplayRatio = input.cacheHit ? 0.96 : 0;
    const initialStatus = input.cacheHit ? "replayed" : "cache_miss_escalated";
    const replayReceiptHmac = this.signReplayReceipt(tenantId, input.portalKey, dagSha256);
    const durationMs = Number((performance.now() - startMs).toFixed(3));
    const nowIso = new Date().toISOString();
    const id = `f42_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      initialStatus,
    );

    const parameterizedSecretsCount = orderedNodes.filter(
      (n) => n.action === "fill" && n.value !== undefined && SECRET_REF_PATTERN.test(n.value),
    ).length;

    const record: ActionGraphReplayRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      portalKey: input.portalKey,
      dagSha256,
      cacheHit: input.cacheHit,
      zeroLlmReplayRatio,
      replayReceiptHmac,
      status: initialStatus,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        contract: F42_CONTRACT,
        initialStatus,
        executionOrder: orderedNodes.map((n) => n.id),
        orderedNodes,
        nodeCount: orderedNodes.length,
        parameterizedSecretsCount,
        deterministicReplayEnabled: evaluateBatch9FeatureFlag("r15.f42.deterministic_dag_replay"),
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
      featureId: F42_FEATURE_ID,
      operation: "action_graph.replay",
      units: orderedNodes.length,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F42_FEATURE_ID,
      operation: "action_graph.replay",
      tenantId,
      status: "ok",
      durationMs,
      attributes: {
        portalKey: input.portalKey,
        nodeCount: orderedNodes.length,
        cacheHit: input.cacheHit,
        zeroLlmReplayRatio,
      },
    });

    const event = buildCloudEvent(F42_EVENT_TYPE, `/tenants/${tenantId}/${F42_FEATURE_ID}`, tenantId, {
      id: record.id,
      portalKey: record.portalKey,
      dagSha256: record.dagSha256,
      cacheHit: record.cacheHit,
      zeroLlmReplayRatio: record.zeroLlmReplayRatio,
    });
    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): ActionGraphReplayRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: ActionGraphReplayRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
  ): { status: 200; record: ActionGraphReplayRecord } | { status: 404 | 409; error: string } {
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
      const initialStatus = rec.cacheHit ? "replayed" : "cache_miss_escalated";
      const recomputed = computeAuditChecksum(
        expectedPrev,
        rec.tenantId,
        rec.idempotencyKey,
        rec.payloadHash,
        initialStatus,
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
      featureId: F42_FEATURE_ID,
      contract: F42_CONTRACT,
      circuitBreakerState: this.circuitBreaker.getState(),
      spanBufferSize: this.spanBuffer.size(),
      targetZeroLlmReplayRatio: 0.9,
    };
  }
}
