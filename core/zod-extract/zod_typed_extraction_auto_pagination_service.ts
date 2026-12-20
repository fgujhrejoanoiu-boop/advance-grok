import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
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
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch11-runtime.ts";
import { executeAutoPaginationExtraction } from "./zod_typed_extraction_auto_pagination_adapter.ts";
import {
  F53_EVENT_TYPE,
  F53_FEATURE_ID,
  type AuditChainVerificationResult,
  type CreateExtractionRequest,
  type ExtractionExecutionResult,
  type ExtractionStatus,
  type ReceiptVerificationResult,
  type UpdateExtractionRequest,
  type ZodExtractionRecord,
  type ZodExtractionRow,
} from "./zod_typed_extraction_auto_pagination_schema.ts";

export interface ZodTypedExtractionServiceOptions {
  signingSecret?: string;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
  rateLimitRefillPerSecond?: number;
  circuitFailureThreshold?: number;
  circuitWindowMs?: number;
  circuitCooldownMs?: number;
  spanBufferCapacity?: number;
}

export type CreateExtractionOutcome =
  | {
      kind: "created";
      status: 201;
      record: ZodExtractionRecord;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | {
      kind: "replayed";
      status: 200;
      record: ZodExtractionRecord;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | {
      kind: "idempotency_conflict";
      status: 409;
      error: string;
      code: string;
    }
  | {
      kind: "rate_limited";
      status: 429;
      retryAfterSec: number;
      error: string;
      code: string;
    }
  | {
      kind: "circuit_open";
      status: 503;
      envelope: Ses2ErrorEnvelope;
    }
  | {
      kind: "upstream_failed";
      status: 503;
      envelope: Ses2ErrorEnvelope;
    };

export type UpdateExtractionOutcome =
  | {
      kind: "updated";
      status: 200;
      record: ZodExtractionRecord;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | { kind: "not_found"; status: 404; error: string; code: string }
  | { kind: "version_conflict"; status: 409; error: string; code: string };

function mapRowToRecord(row: ZodExtractionRow): ZodExtractionRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    extractionKey: row.extraction_key,
    pagesFetched: row.pages_fetched,
    itemsExtracted: row.items_extracted,
    schemaValidityRatio: row.schema_validity_ratio,
    piiRedactionsCount: row.pii_redactions_count,
    extractionReceiptHmac: row.extraction_receipt_hmac,
    status: row.status as ExtractionStatus,
    version: row.version,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    result: JSON.parse(row.result_json) as ExtractionExecutionResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildReceiptPayload(params: {
  id: string;
  tenantId: string;
  extractionKey: string;
  payloadHash: string;
  pagesFetched: number;
  itemsExtracted: number;
  schemaValidityRatio: number;
  piiRedactionsCount: number;
}): string {
  return canonicalJson(params);
}

export class ZodTypedExtractionService {
  private readonly db: DatabaseSync;
  private readonly signingSecret: string;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;

  constructor(db: DatabaseSync, options?: ZodTypedExtractionServiceOptions) {
    this.db = db;
    this.signingSecret =
      options?.signingSecret ??
      getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", options?.env ?? process.env);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(
      options?.circuitFailureThreshold ?? 3,
      options?.circuitWindowMs ?? 30_000,
      options?.circuitCooldownMs ?? 15_000,
    );
    this.rateLimiter = new TenantTokenBucketLimiter(
      options?.rateLimitCapacity ?? 30,
      options?.rateLimitRefillPerSecond ?? 10,
    );
    this.spanBuffer = new OtelSpanRingBuffer(options?.spanBufferCapacity ?? 1_000);
  }

  private getLatestAuditChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum FROM advance_grok_zod_extractions_f53
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  private signReceipt(params: {
    id: string;
    tenantId: string;
    extractionKey: string;
    payloadHash: string;
    pagesFetched: number;
    itemsExtracted: number;
    schemaValidityRatio: number;
    piiRedactionsCount: number;
  }): string {
    return hmacSha256Hex(this.signingSecret, buildReceiptPayload(params));
  }

  public createOrReplayExtraction(
    tenantId: string,
    idempotencyKey: string,
    input: CreateExtractionRequest,
  ): CreateExtractionOutcome {
    const startedAt = Date.now();

    const rateDecision = this.rateLimiter.consume(tenantId, 1, startedAt);
    if (!rateDecision.allowed) {
      this.spanBuffer.record({
        featureId: F53_FEATURE_ID,
        operation: "create_extraction",
        tenantId,
        status: "error",
        durationMs: Math.max(0, Date.now() - startedAt),
        attributes: { reason: "rate_limited", retryAfterSec: rateDecision.retryAfterSec },
      });
      return {
        kind: "rate_limited",
        status: 429,
        retryAfterSec: rateDecision.retryAfterSec,
        error: "Rate limit exceeded for tenant.",
        code: "F53_RATE_LIMITED",
      };
    }

    if (!this.circuitBreaker.allowRequest(startedAt)) {
      const envelope = buildSes2ErrorEnvelope(
        F53_FEATURE_ID,
        "Extraction circuit breaker is open due to repeated upstream failures.",
        { retryable: true, degradedFallbackUsed: true },
      );
      this.spanBuffer.record({
        featureId: F53_FEATURE_ID,
        operation: "create_extraction",
        tenantId,
        status: "degraded",
        durationMs: Math.max(0, Date.now() - startedAt),
        attributes: { circuitState: this.circuitBreaker.getState(startedAt) },
      });
      return { kind: "circuit_open", status: 503, envelope };
    }

    const canonicalPayload = canonicalJson(input);
    const payloadHash = sha256Hex(canonicalPayload);

    const existing = this.db
      .prepare(
        `SELECT * FROM advance_grok_zod_extractions_f53
         WHERE tenant_id = ? AND idempotency_key = ?`,
      )
      .get(tenantId, idempotencyKey) as unknown as ZodExtractionRow | undefined;

    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        this.spanBuffer.record({
          featureId: F53_FEATURE_ID,
          operation: "create_extraction",
          tenantId,
          status: "error",
          durationMs: Math.max(0, Date.now() - startedAt),
          attributes: { reason: "idempotency_conflict" },
        });
        return {
          kind: "idempotency_conflict",
          status: 409,
          error: "Idempotency key already used with a different request payload.",
          code: "F53_IDEMPOTENCY_CONFLICT",
        };
      }
      const record = mapRowToRecord(existing);
      const event = buildCloudEvent(
        F53_EVENT_TYPE,
        `/tenants/${tenantId}/f53/${record.id}`,
        tenantId,
        {
          id: record.id,
          extractionKey: record.extractionKey,
          pagesFetched: record.pagesFetched,
          itemsExtracted: record.itemsExtracted,
          schemaValidityRatio: record.schemaValidityRatio,
          piiRedactionsCount: record.piiRedactionsCount,
          replayed: true,
        },
      );
      this.spanBuffer.record({
        featureId: F53_FEATURE_ID,
        operation: "replay_extraction",
        tenantId,
        status: "ok",
        durationMs: Math.max(0, Date.now() - startedAt),
        attributes: { id: record.id, replayed: true },
      });
      return { kind: "replayed", status: 200, record, event };
    }

    if (input.simulateUpstreamFailure === true) {
      const nextState = this.circuitBreaker.recordFailure(Date.now());
      const envelope = buildSes2ErrorEnvelope(
        F53_FEATURE_ID,
        "Simulated upstream pagination failure during extraction.",
        { retryable: true, degradedFallbackUsed: true },
      );
      this.spanBuffer.record({
        featureId: F53_FEATURE_ID,
        operation: "create_extraction",
        tenantId,
        status: "error",
        durationMs: Math.max(0, Date.now() - startedAt),
        attributes: { circuitState: nextState, simulatedFailure: true },
      });
      return { kind: "upstream_failed", status: 503, envelope };
    }

    const result = executeAutoPaginationExtraction(input, false);
    this.circuitBreaker.recordSuccess();

    const id = `ext_${randomUUID()}`;
    const status: ExtractionStatus = result.maxItemGuardTriggered
      ? "partial"
      : result.meetsValidityTarget
        ? "completed"
        : "partial";
    const now = new Date().toISOString();
    const prevChecksum = this.getLatestAuditChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      idempotencyKey,
      payloadHash,
      status,
    );
    const extractionReceiptHmac = this.signReceipt({
      id,
      tenantId,
      extractionKey: input.extractionKey,
      payloadHash,
      pagesFetched: result.pagesFetched,
      itemsExtracted: result.itemsExtracted,
      schemaValidityRatio: result.schemaValidityRatio,
      piiRedactionsCount: result.piiRedactionsCount,
    });

    this.db
      .prepare(
        `INSERT INTO advance_grok_zod_extractions_f53 (
          id, tenant_id, idempotency_key, payload_hash, extraction_key,
          pages_fetched, items_extracted, schema_validity_ratio, pii_redactions_count,
          extraction_receipt_hmac, status, version, payload_json, result_json,
          prev_checksum, audit_checksum, degraded_fallback_used, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        tenantId,
        idempotencyKey,
        payloadHash,
        input.extractionKey,
        result.pagesFetched,
        result.itemsExtracted,
        result.schemaValidityRatio,
        result.piiRedactionsCount,
        extractionReceiptHmac,
        status,
        1,
        canonicalPayload,
        JSON.stringify(result),
        prevChecksum,
        auditChecksum,
        result.degradedFallbackUsed ? 1 : 0,
        now,
        now,
      );

    const latencyMs = Math.max(0, Date.now() - startedAt);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F53_FEATURE_ID,
      operation: "create_extraction",
      units: 1,
      latencyMs,
    });
    this.spanBuffer.record({
      featureId: F53_FEATURE_ID,
      operation: "create_extraction",
      tenantId,
      status: "ok",
      durationMs: latencyMs,
      attributes: {
        id,
        pagesFetched: result.pagesFetched,
        itemsExtracted: result.itemsExtracted,
        schemaValidityRatio: result.schemaValidityRatio,
        piiRedactionsCount: result.piiRedactionsCount,
        maxItemGuardTriggered: result.maxItemGuardTriggered,
      },
    });

    const row = this.db
      .prepare(`SELECT * FROM advance_grok_zod_extractions_f53 WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, id) as unknown as ZodExtractionRow;
    const record = mapRowToRecord(row);
    const event = buildCloudEvent(
      F53_EVENT_TYPE,
      `/tenants/${tenantId}/f53/${record.id}`,
      tenantId,
      {
        id: record.id,
        extractionKey: record.extractionKey,
        pagesFetched: record.pagesFetched,
        itemsExtracted: record.itemsExtracted,
        schemaValidityRatio: record.schemaValidityRatio,
        piiRedactionsCount: record.piiRedactionsCount,
        maxItemGuardTriggered: record.result.maxItemGuardTriggered,
        replayed: false,
      },
    );

    return { kind: "created", status: 201, record, event };
  }

  public getById(tenantId: string, id: string): ZodExtractionRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM advance_grok_zod_extractions_f53 WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, id) as unknown as ZodExtractionRow | undefined;
    return row ? mapRowToRecord(row) : null;
  }

  public listByTenant(tenantId: string, limit = 50): ZodExtractionRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_zod_extractions_f53
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as ZodExtractionRow[];
    return rows.map(mapRowToRecord);
  }

  public updateWithOptimisticLock(
    tenantId: string,
    id: string,
    patch: UpdateExtractionRequest,
  ): UpdateExtractionOutcome {
    const startedAt = Date.now();
    const existing = this.db
      .prepare(`SELECT * FROM advance_grok_zod_extractions_f53 WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, id) as unknown as ZodExtractionRow | undefined;

    if (!existing) {
      return {
        kind: "not_found",
        status: 404,
        error: "Extraction record not found.",
        code: "F53_NOT_FOUND",
      };
    }

    if (existing.version !== patch.expectedVersion) {
      return {
        kind: "version_conflict",
        status: 409,
        error: `Optimistic lock conflict: expected version ${patch.expectedVersion}, actual version ${existing.version}.`,
        code: "F53_VERSION_CONFLICT",
      };
    }

    const nextStatus = patch.status ?? (existing.status as ExtractionStatus);
    const nextVersion = existing.version + 1;
    const now = new Date().toISOString();
    const currentPayload = JSON.parse(existing.payload_json) as Record<string, unknown>;
    const nextPayload: Record<string, unknown> = patch.metadata
      ? Object.assign({}, currentPayload, { metadata: patch.metadata })
      : currentPayload;
    const nextPayloadJson = canonicalJson(nextPayload);
    const nextPayloadHash = sha256Hex(nextPayloadJson);
    const nextAuditChecksum = computeAuditChecksum(
      existing.prev_checksum,
      tenantId,
      existing.idempotency_key,
      nextPayloadHash,
      nextStatus,
    );
    const nextReceiptHmac = this.signReceipt({
      id: existing.id,
      tenantId,
      extractionKey: existing.extraction_key,
      payloadHash: nextPayloadHash,
      pagesFetched: existing.pages_fetched,
      itemsExtracted: existing.items_extracted,
      schemaValidityRatio: existing.schema_validity_ratio,
      piiRedactionsCount: existing.pii_redactions_count,
    });

    const updateResult = this.db
      .prepare(
        `UPDATE advance_grok_zod_extractions_f53
         SET status = ?, version = ?, payload_json = ?, payload_hash = ?,
             extraction_receipt_hmac = ?, audit_checksum = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        nextStatus,
        nextVersion,
        nextPayloadJson,
        nextPayloadHash,
        nextReceiptHmac,
        nextAuditChecksum,
        now,
        tenantId,
        id,
        patch.expectedVersion,
      );

    if (Number(updateResult.changes) === 0) {
      return {
        kind: "version_conflict",
        status: 409,
        error: "Optimistic lock conflict during concurrent update.",
        code: "F53_VERSION_CONFLICT",
      };
    }

    this.spanBuffer.record({
      featureId: F53_FEATURE_ID,
      operation: "update_extraction",
      tenantId,
      status: "ok",
      durationMs: Math.max(0, Date.now() - startedAt),
      attributes: { id, version: nextVersion, status: nextStatus },
    });

    const updatedRow = this.db
      .prepare(`SELECT * FROM advance_grok_zod_extractions_f53 WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, id) as unknown as ZodExtractionRow;
    const record = mapRowToRecord(updatedRow);
    const event = buildCloudEvent(
      F53_EVENT_TYPE,
      `/tenants/${tenantId}/f53/${record.id}`,
      tenantId,
      {
        id: record.id,
        extractionKey: record.extractionKey,
        status: record.status,
        version: record.version,
      },
    );

    return { kind: "updated", status: 200, record, event };
  }

  public verifyReceipt(tenantId: string, id: string, receiptHmac: string): ReceiptVerificationResult {
    const row = this.db
      .prepare(`SELECT * FROM advance_grok_zod_extractions_f53 WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, id) as unknown as ZodExtractionRow | undefined;

    if (!row) {
      return { ok: false, id, expectedMatches: false };
    }

    const expectedPayload = buildReceiptPayload({
      id: row.id,
      tenantId: row.tenant_id,
      extractionKey: row.extraction_key,
      payloadHash: row.payload_hash,
      pagesFetched: row.pages_fetched,
      itemsExtracted: row.items_extracted,
      schemaValidityRatio: row.schema_validity_ratio,
      piiRedactionsCount: row.pii_redactions_count,
    });

    const matchesStored = verifyHmacSha256Hex(this.signingSecret, expectedPayload, receiptHmac);
    const matchesRow = receiptHmac === row.extraction_receipt_hmac;
    return {
      ok: matchesStored && matchesRow,
      id,
      expectedMatches: matchesStored && matchesRow,
    };
  }

  public verifyAuditChain(tenantId: string): AuditChainVerificationResult {
    const rows = this.db
      .prepare(
        `SELECT * FROM advance_grok_zod_extractions_f53
         WHERE tenant_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as ZodExtractionRow[];

    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          ok: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          reason: "prev_checksum_mismatch",
        };
      }

      const recomputedPayloadHash = sha256Hex(canonicalJson(JSON.parse(row.payload_json)));
      if (row.payload_hash !== recomputedPayloadHash) {
        return {
          ok: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          reason: "payload_hash_tamper_detected",
        };
      }

      const recomputedChecksum = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (row.audit_checksum !== recomputedChecksum) {
        return {
          ok: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          reason: "audit_checksum_mismatch",
        };
      }

      expectedPrev = row.audit_checksum;
    }

    return {
      ok: true,
      checkedCount: rows.length,
      brokenAtId: null,
      reason: null,
    };
  }

  public getHealth(): {
    featureId: string;
    status: "ok" | "degraded";
    circuitState: string;
    recentSpans: OtelSpanRecord[];
  } {
    const circuitState = this.circuitBreaker.getState();
    return {
      featureId: F53_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "ok",
      circuitState,
      recentSpans: this.spanBuffer.snapshot(5),
    };
  }
}
