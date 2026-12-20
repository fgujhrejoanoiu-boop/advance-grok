import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch5-runtime.ts";

export interface PerfBenchmarkRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  cache_namespace: string;
  baseline_p95_ms: number;
  optimized_p95_ms: number;
  reduction_pct: number;
  status: string;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface InsertPerfBenchmarkParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  cacheNamespace: string;
  baselineP95Ms: number;
  optimizedP95Ms: number;
  reductionPct: number;
  status: string;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export class EdgePerfBenchmarkRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): PerfBenchmarkRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_perf_benchmark_runs_f21
         WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as PerfBenchmarkRow | undefined;
    return row ?? null;
  }

  public findById(tenantId: string, id: string): PerfBenchmarkRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM advance_grok_perf_benchmark_runs_f21
         WHERE tenant_id = ? AND id = ? LIMIT 1`,
      )
      .get(tenantId, id) as PerfBenchmarkRow | undefined;
    return row ?? null;
  }

  public listByTenant(
    tenantId: string,
    limit = 20,
    cursor?: string,
  ): { items: PerfBenchmarkRow[]; nextCursor: string | null } {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = (
      cursor
        ? this.db
            .prepare(
              `SELECT * FROM advance_grok_perf_benchmark_runs_f21
               WHERE tenant_id = ? AND id < ?
               ORDER BY id DESC LIMIT ?`,
            )
            .all(tenantId, cursor, safeLimit + 1)
        : this.db
            .prepare(
              `SELECT * FROM advance_grok_perf_benchmark_runs_f21
               WHERE tenant_id = ?
               ORDER BY id DESC LIMIT ?`,
            )
            .all(tenantId, safeLimit + 1)
    ) as unknown as PerfBenchmarkRow[];

    const hasMore = rows.length > safeLimit;
    const items = hasMore ? rows.slice(0, safeLimit) : rows;
    const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;
    return { items, nextCursor };
  }

  public listAllForAudit(tenantId: string): PerfBenchmarkRow[] {
    return this.db
      .prepare(
        `SELECT * FROM advance_grok_perf_benchmark_runs_f21
         WHERE tenant_id = ? ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as PerfBenchmarkRow[];
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_perf_benchmark_runs_f21
         WHERE tenant_id = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(params: InsertPerfBenchmarkParams): PerfBenchmarkRow {
    this.db
      .prepare(
        `INSERT INTO advance_grok_perf_benchmark_runs_f21 (
          id, tenant_id, idempotency_key, payload_hash, cache_namespace,
          baseline_p95_ms, optimized_p95_ms, reduction_pct, status, version,
          payload_json, result_json, prev_checksum, audit_checksum,
          degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.tenantId,
        params.idempotencyKey,
        params.payloadHash,
        params.cacheNamespace,
        params.baselineP95Ms,
        params.optimizedP95Ms,
        params.reductionPct,
        params.status,
        params.payloadJson,
        params.resultJson,
        params.prevChecksum,
        params.auditChecksum,
        params.degradedFallbackUsed ? 1 : 0,
        params.createdAt,
        params.updatedAt,
      );
    return this.findById(params.tenantId, params.id)!;
  }

  public updateWithOptimisticLock(params: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    status: string;
    auditChecksum: string;
    updatedAt: string;
  }): { outcome: "updated"; row: PerfBenchmarkRow } | { outcome: "not_found" | "conflict" } {
    const existing = this.findById(params.tenantId, params.id);
    if (!existing) {
      return { outcome: "not_found" };
    }
    const res = this.db
      .prepare(
        `UPDATE advance_grok_perf_benchmark_runs_f21
         SET status = ?, audit_checksum = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        params.status,
        params.auditChecksum,
        params.updatedAt,
        params.tenantId,
        params.id,
        params.expectedVersion,
      );
    if (Number(res.changes) === 0) {
      return { outcome: "conflict" };
    }
    return { outcome: "updated", row: this.findById(params.tenantId, params.id)! };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM advance_grok_perf_benchmark_runs_f21
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(res.changes) > 0;
  }
}
