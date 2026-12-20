import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  getTenantUsageTotal,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  validateDagAcyclicKahn,
  type CloudEventEnvelope,
} from "../../server/prod/batch1-runtime.ts";
import {
  MultiplexerStateRepository,
  type MultiplexerCheckpointRow,
  type MultiplexerStateRow,
} from "./rust_cdp_bidi_multiplexer_v2_adapter.ts";
import {
  F01_API_BASE,
  F01_EVENT_TYPE,
  F01_FEATURE_ID,
  type CreateMultiplexerJobInput,
  type UpdateMultiplexerJobInput,
} from "./rust_cdp_bidi_multiplexer_v2_schema.ts";

export interface MultiplexerJobDto {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  status: string;
  version: number;
  executionOrder: string[];
  degradedFallbackUsed: boolean;
  auditChecksum: string;
  prevChecksum: string;
  latencyMs: number;
  createdAt: string;
  updatedAt: string;
  checkpointsCount: number;
  event: CloudEventEnvelope<{ jobId: string; status: string; order: string[]; degradedFallbackUsed: boolean }>;
}

export type MultiplexerServiceResult<T> =
  | { ok: true; status: 200 | 201; data: T }
  | { ok: false; status: 400 | 404 | 409 | 429; code: string; error: string; retryAfterSec?: number };

export class RustCdpBidiMultiplexerV2Service {
  private readonly db: DatabaseSync;
  private readonly repo: MultiplexerStateRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;

  constructor(
    db: DatabaseSync,
    options?: {
      breaker?: SlidingWindowCircuitBreaker;
      limiter?: TenantTokenBucketLimiter;
    },
  ) {
    this.db = db;
    this.repo = new MultiplexerStateRepository(db);
    this.breaker = options?.breaker ?? new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.limiter = options?.limiter ?? new TenantTokenBucketLimiter(30, 10);
  }

  public health(tenantId: string): {
    featureId: string;
    circuitState: string;
    degraded: boolean;
    usageUnits: number;
  } {
    const circuitState = this.breaker.getState();
    return {
      featureId: F01_FEATURE_ID,
      circuitState,
      degraded: circuitState === "open",
      usageUnits: getTenantUsageTotal(this.db, tenantId, F01_FEATURE_ID),
    };
  }

  public createJob(
    tenantId: string,
    input: CreateMultiplexerJobInput,
  ): MultiplexerServiceResult<MultiplexerJobDto> {
    const started = performance.now();
    const rate = this.limiter.consume(tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Per-tenant rate limit exceeded.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const dag = validateDagAcyclicKahn(
      input.nodes.map((n) => n.id),
      input.edges,
      64,
      128,
    );
    if (!dag.ok) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_DAG",
        error: dag.error ?? "Invalid DAG.",
      };
    }

    const payloadCanonical = canonicalJson({
      schemaVersion: input.schemaVersion,
      protocol: input.protocol,
      nodes: input.nodes,
      edges: input.edges,
    });
    const payloadHash = sha256Hex(payloadCanonical);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency-Key already used with a different payload.",
        };
      }
      const latencyMs = Math.max(0.01, performance.now() - started);
      return {
        ok: true,
        status: 200,
        data: this.toDto(existing, latencyMs),
      };
    }

    let degradedFallbackUsed = false;
    if (input.simulatePoolDegraded || !this.breaker.allowRequest()) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
    } else {
      this.breaker.recordSuccess();
    }

    const id = `f01_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const status = degradedFallbackUsed ? "degraded_fallback" : "compiled";
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const resultPayload = {
      executionOrder: dag.order,
      protocol: input.protocol,
      degradedFallbackUsed,
    };

    const row: MultiplexerStateRow = {
      id,
      tenant_id: tenantId,
      idempotency_key: input.idempotencyKey,
      payload_hash: payloadHash,
      status,
      version: 1,
      payload_json: payloadCanonical,
      result_json: canonicalJson(resultPayload),
      prev_checksum: prevChecksum,
      audit_checksum: auditChecksum,
      degraded_fallback_used: degradedFallbackUsed ? 1 : 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const checkpoints: MultiplexerCheckpointRow[] = dag.order.map((nodeId, idx) => ({
      checkpoint_id: `cp_${randomUUID()}`,
      state_id: id,
      tenant_id: tenantId,
      step_index: idx,
      node_id: nodeId,
      checksum: sha256Hex(`${auditChecksum}|${idx}|${nodeId}`),
      created_at: nowIso,
    }));

    this.repo.insertWithCheckpoints(row, checkpoints);
    const latencyMs = Math.max(0.01, performance.now() - started);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F01_FEATURE_ID,
      operation: "create_job",
      units: dag.order.length,
      latencyMs,
    });

    return {
      ok: true,
      status: 201,
      data: this.toDto(row, latencyMs),
    };
  }

  public listJobs(tenantId: string, limit = 50): MultiplexerJobDto[] {
    const started = performance.now();
    const rows = this.repo.listByTenant(tenantId, limit);
    const latencyMs = Math.max(0.01, performance.now() - started);
    return rows.map((row) => this.toDto(row, latencyMs));
  }

  public getJob(tenantId: string, id: string): MultiplexerJobDto | null {
    const started = performance.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    return this.toDto(row, Math.max(0.01, performance.now() - started));
  }

  public updateJob(
    tenantId: string,
    id: string,
    input: UpdateMultiplexerJobInput,
  ): MultiplexerServiceResult<MultiplexerJobDto> {
    const started = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { ok: false, status: 404, code: "NOT_FOUND", error: "Job not found." };
    }
    const parsedResult = JSON.parse(existing.result_json) as Record<string, unknown>;
    const updatedResult = canonicalJson({
      ...parsedResult,
      notes: input.notes ?? parsedResult.notes ?? "",
    });
    const newChecksum = computeAuditChecksum(
      existing.audit_checksum,
      tenantId,
      existing.idempotency_key,
      existing.payload_hash,
      input.status,
    );
    const res = this.repo.updateWithOptimisticLock(tenantId, id, input.expectedVersion, {
      status: input.status,
      resultJson: updatedResult,
      auditChecksum: newChecksum,
      updatedAt: new Date().toISOString(),
    });

    if (res.outcome === "not_found") {
      return { ok: false, status: 404, code: "NOT_FOUND", error: "Job not found." };
    }
    if (res.outcome !== "updated") {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: "Optimistic locking version mismatch.",
      };
    }

    const latencyMs = Math.max(0.01, performance.now() - started);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F01_FEATURE_ID,
      operation: "update_job",
      units: 1,
      latencyMs,
    });
    return { ok: true, status: 200, data: this.toDto(res.row, latencyMs) };
  }

  public deleteJob(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  public buildSseStream(tenantId: string, id: string): string | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    const checkpoints = this.repo.listCheckpoints(tenantId, id);
    const frames: string[] = [];
    for (const cp of checkpoints) {
      const event = buildCloudEvent(F01_EVENT_TYPE, F01_API_BASE, tenantId, {
        jobId: row.id,
        checkpointId: cp.checkpoint_id,
        stepIndex: cp.step_index,
        nodeId: cp.node_id,
        checksum: cp.checksum,
      });
      frames.push(`event: ${F01_EVENT_TYPE}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    return frames.join("");
  }

  public getCheckpointsCount(tenantId: string, stateId: string): number {
    return this.repo.listCheckpoints(tenantId, stateId).length;
  }

  private toDto(row: MultiplexerStateRow, latencyMs: number): MultiplexerJobDto {
    const parsed = JSON.parse(row.result_json) as { executionOrder?: string[] };
    const executionOrder = Array.isArray(parsed.executionOrder) ? parsed.executionOrder : [];
    const degradedFallbackUsed = row.degraded_fallback_used === 1;
    const checkpointsCount = this.repo.listCheckpoints(row.tenant_id, row.id).length;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      status: row.status,
      version: row.version,
      executionOrder,
      degradedFallbackUsed,
      auditChecksum: row.audit_checksum,
      prevChecksum: row.prev_checksum,
      latencyMs,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      checkpointsCount,
      event: buildCloudEvent(F01_EVENT_TYPE, F01_API_BASE, row.tenant_id, {
        jobId: row.id,
        status: row.status,
        order: executionOrder,
        degradedFallbackUsed,
      }),
    };
  }
}
