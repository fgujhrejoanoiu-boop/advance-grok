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
import {
  SemanticOpaGuardrailAdapter,
  type DestructiveClickClassifierAdapter,
} from "./pre_action_destructive_click_guardrail_adapter.ts";
import {
  F55_EVENT_TYPE,
  F55_FEATURE_ID,
  type DestructiveClickAuditVerification,
  type DestructiveClickEvaluateRequest,
  type DestructiveClickGuardrailRecord,
  type DestructiveClickPatchRequest,
  type DestructiveClickPolicyResult,
  type F55DecisionStatus,
  type F55RiskCategory,
  type GuardrailReceiptPayload,
} from "./pre_action_destructive_click_guardrail_schema.ts";

interface GuardrailDbRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  target_url: string;
  cta_label: string;
  risk_category: F55RiskCategory;
  risk_score: number;
  blocked: number;
  hitl_confirm_required: number;
  guardrail_receipt_hmac: string;
  status: F55DecisionStatus;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export class GuardrailServiceError extends Error {
  readonly statusCode: number;
  readonly envelope: Ses2ErrorEnvelope;

  constructor(statusCode: number, envelope: Ses2ErrorEnvelope) {
    super(envelope.code);
    this.name = "GuardrailServiceError";
    this.statusCode = statusCode;
    this.envelope = envelope;
  }
}

export interface DestructiveClickGuardrailServiceOptions {
  adapter?: DestructiveClickClassifierAdapter;
  signingSecret?: string;
  rateLimiterCapacity?: number;
  rateLimiterRefillPerSec?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerResetMs?: number;
}

export interface EvaluateGuardrailResponse {
  replayed: boolean;
  record: DestructiveClickGuardrailRecord;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

export interface ReceiptVerifyResponse {
  valid: boolean;
  id: string;
  tenant_id: string;
  status: F55DecisionStatus;
  risk_category: F55RiskCategory;
  blocked: boolean;
}

export class PreActionDestructiveClickGuardrailService {
  private readonly db: DatabaseSync;
  private readonly adapter: DestructiveClickClassifierAdapter;
  private readonly signingSecret: string;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly spanBuffer: OtelSpanRingBuffer;

  constructor(db: DatabaseSync, options: DestructiveClickGuardrailServiceOptions = {}) {
    this.db = db;
    this.adapter = options.adapter ?? new SemanticOpaGuardrailAdapter();
    this.signingSecret =
      options.signingSecret ?? getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", process.env);
    this.rateLimiter = new TenantTokenBucketLimiter(
      options.rateLimiterCapacity ?? 60,
      options.rateLimiterRefillPerSec ?? 20,
    );
    this.circuitBreaker = new SlidingWindowCircuitBreaker(
      options.circuitBreakerThreshold ?? 3,
      options.circuitBreakerResetMs ?? 30_000,
    );
    this.spanBuffer = new OtelSpanRingBuffer(100);
  }

  private mapRow(row: GuardrailDbRow): DestructiveClickGuardrailRecord {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      idempotency_key: row.idempotency_key,
      payload_hash: row.payload_hash,
      target_url: row.target_url,
      cta_label: row.cta_label,
      risk_category: row.risk_category,
      risk_score: row.risk_score,
      blocked: row.blocked === 1,
      hitl_confirm_required: row.hitl_confirm_required === 1,
      guardrail_receipt_hmac: row.guardrail_receipt_hmac,
      status: row.status,
      version: row.version,
      payload: JSON.parse(row.payload_json) as DestructiveClickEvaluateRequest,
      result: JSON.parse(row.result_json) as DestructiveClickPolicyResult,
      prev_checksum: row.prev_checksum,
      audit_checksum: row.audit_checksum,
      degraded_fallback_used: row.degraded_fallback_used === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private buildReceiptPayload(record: {
    id: string;
    tenant_id: string;
    idempotency_key: string;
    payload_hash: string;
    target_url: string;
    cta_label: string;
    risk_category: F55RiskCategory;
    risk_score: number;
    blocked: boolean;
    hitl_confirm_required: boolean;
    status: F55DecisionStatus;
  }): GuardrailReceiptPayload {
    return {
      feature_id: F55_FEATURE_ID,
      id: record.id,
      tenant_id: record.tenant_id,
      idempotency_key: record.idempotency_key,
      payload_hash: record.payload_hash,
      target_url: record.target_url,
      cta_label: record.cta_label,
      risk_category: record.risk_category,
      risk_score: record.risk_score,
      blocked: record.blocked,
      hitl_confirm_required: record.hitl_confirm_required,
      status: record.status,
    };
  }

  private signReceipt(payload: GuardrailReceiptPayload): string {
    return hmacSha256Hex(this.signingSecret, canonicalJson(payload));
  }

  private getLatestAuditChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_destructive_guardrails_f55
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row ? row.audit_checksum : GENESIS_CHECKSUM;
  }

  async evaluateClick(
    tenantId: string,
    input: DestructiveClickEvaluateRequest,
  ): Promise<EvaluateGuardrailResponse> {
    const startedAt = Date.now();

    if (!this.rateLimiter.consume(tenantId).allowed) {
      this.spanBuffer.record({
        featureId: F55_FEATURE_ID,
        operation: "evaluate_click",
        tenantId,
        status: "error",
        durationMs: Date.now() - startedAt,
        attributes: { reason: "rate_limited" },
      });
      throw new GuardrailServiceError(
        429,
        buildSes2ErrorEnvelope(
          "RATE_LIMITED",
          "Tenant rate limit exceeded for destructive-click guardrail.",
          { retryable: true, degradedFallbackUsed: false },
        ),
      );
    }

    const payloadJson = canonicalJson(input);
    const payloadHash = sha256Hex(payloadJson);

    const existing = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_destructive_guardrails_f55
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, input.idempotency_key) as GuardrailDbRow | undefined;

    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        throw new GuardrailServiceError(
          409,
          buildSes2ErrorEnvelope(
            "IDEMPOTENCY_CONFLICT",
            "Idempotency key already used with a different request payload.",
            { retryable: false, degradedFallbackUsed: false },
          ),
        );
      }
      const mapped = this.mapRow(existing);
      return {
        replayed: true,
        record: mapped,
        event: buildCloudEvent(F55_EVENT_TYPE, `/${F55_FEATURE_ID}/${tenantId}`, tenantId, {
          id: mapped.id,
          tenant_id: tenantId,
          status: mapped.status,
          replayed: true,
        }),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      this.spanBuffer.record({
        featureId: F55_FEATURE_ID,
        operation: "evaluate_click",
        tenantId,
        status: "error",
        durationMs: Date.now() - startedAt,
        attributes: { reason: "circuit_open" },
      });
      throw new GuardrailServiceError(
        503,
        buildSes2ErrorEnvelope(
          "CIRCUIT_OPEN",
          "Destructive-click guardrail classifier circuit breaker is open.",
          { retryable: true, degradedFallbackUsed: true },
        ),
      );
    }

    let policyResult: DestructiveClickPolicyResult;
    try {
      policyResult = await this.adapter.classifyAndEvaluatePolicy(input);
      this.circuitBreaker.recordSuccess();
    } catch (err) {
      this.circuitBreaker.recordFailure();
      const message = err instanceof Error ? err.message : "Adapter failure";
      this.spanBuffer.record({
        featureId: F55_FEATURE_ID,
        operation: "evaluate_click",
        tenantId,
        status: "error",
        durationMs: Date.now() - startedAt,
        attributes: { reason: "adapter_failure" },
      });
      throw new GuardrailServiceError(
        503,
        buildSes2ErrorEnvelope("ADAPTER_UNAVAILABLE", message, {
          retryable: true,
          degradedFallbackUsed: true,
        }),
      );
    }

    const id = `f55_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const prevChecksum = this.getLatestAuditChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotency_key,
      payloadHash,
      policyResult.status,
    );

    const receiptPayload = this.buildReceiptPayload({
      id,
      tenant_id: tenantId,
      idempotency_key: input.idempotency_key,
      payload_hash: payloadHash,
      target_url: input.target_url,
      cta_label: input.cta_label,
      risk_category: policyResult.risk_category,
      risk_score: policyResult.risk_score,
      blocked: policyResult.blocked,
      hitl_confirm_required: policyResult.hitl_confirm_required,
      status: policyResult.status,
    });
    const receiptHmac = this.signReceipt(receiptPayload);

    this.db
      .prepare(
        `INSERT INTO advance_grok_destructive_guardrails_f55 (
          id,
          tenant_id,
          idempotency_key,
          payload_hash,
          target_url,
          cta_label,
          risk_category,
          risk_score,
          blocked,
          hitl_confirm_required,
          guardrail_receipt_hmac,
          status,
          version,
          payload_json,
          result_json,
          prev_checksum,
          audit_checksum,
          degraded_fallback_used,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        tenantId,
        input.idempotency_key,
        payloadHash,
        input.target_url,
        input.cta_label,
        policyResult.risk_category,
        policyResult.risk_score,
        policyResult.blocked ? 1 : 0,
        policyResult.hitl_confirm_required ? 1 : 0,
        receiptHmac,
        policyResult.status,
        1,
        payloadJson,
        canonicalJson(policyResult),
        prevChecksum,
        auditChecksum,
        policyResult.degraded_fallback_used ? 1 : 0,
        nowIso,
        nowIso,
      );

    const latencyMs = Date.now() - startedAt;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F55_FEATURE_ID,
      operation: "evaluate_click",
      units: 1,
      latencyMs,
    });
    this.spanBuffer.record({
      featureId: F55_FEATURE_ID,
      operation: "evaluate_click",
      tenantId,
      status: "ok",
      durationMs: latencyMs,
      attributes: {
        risk_category: policyResult.risk_category,
        blocked: policyResult.blocked,
      },
    });

    const record = this.getById(tenantId, id);
    if (!record) {
      throw new GuardrailServiceError(
        500,
        buildSes2ErrorEnvelope("PERSISTENCE_ERROR", "Failed to load persisted guardrail record.", {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      );
    }

    return {
      replayed: false,
      record,
      event: buildCloudEvent(F55_EVENT_TYPE, `/${F55_FEATURE_ID}/${tenantId}`, tenantId, {
        id: record.id,
        tenant_id: tenantId,
        risk_category: record.risk_category,
        blocked: record.blocked,
        status: record.status,
      }),
    };
  }

  getById(tenantId: string, id: string): DestructiveClickGuardrailRecord | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_destructive_guardrails_f55
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as GuardrailDbRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  listByTenant(tenantId: string, limit = 50): DestructiveClickGuardrailRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_destructive_guardrails_f55
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(tenantId, safeLimit) as unknown as GuardrailDbRow[];
    return rows.map((row) => this.mapRow(row));
  }

  patchDecision(
    tenantId: string,
    id: string,
    patch: DestructiveClickPatchRequest,
  ): DestructiveClickGuardrailRecord {
    const startedAt = Date.now();
    const existing = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_destructive_guardrails_f55
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as GuardrailDbRow | undefined;

    if (!existing) {
      throw new GuardrailServiceError(
        404,
        buildSes2ErrorEnvelope("NOT_FOUND", `Guardrail decision ${id} not found for tenant.`, {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      );
    }

    if (existing.version !== patch.expected_version) {
      throw new GuardrailServiceError(
        409,
        buildSes2ErrorEnvelope(
          "OPTIMISTIC_LOCK_CONFLICT",
          `Version mismatch: expected ${patch.expected_version}, current ${existing.version}.`,
          { retryable: true, degradedFallbackUsed: false },
        ),
      );
    }

    const updatedResult = JSON.parse(existing.result_json) as DestructiveClickPolicyResult;
    const isBlocked = patch.status !== "hitl_approved";
    const nextResult: DestructiveClickPolicyResult = {
      ...updatedResult,
      status: patch.status,
      blocked: isBlocked,
      rationale: patch.decision_note ?? updatedResult.rationale,
    };

    const nextVersion = existing.version + 1;
    const nowIso = new Date().toISOString();
    const receiptPayload = this.buildReceiptPayload({
      id: existing.id,
      tenant_id: existing.tenant_id,
      idempotency_key: existing.idempotency_key,
      payload_hash: existing.payload_hash,
      target_url: existing.target_url,
      cta_label: existing.cta_label,
      risk_category: existing.risk_category,
      risk_score: existing.risk_score,
      blocked: isBlocked,
      hitl_confirm_required: existing.hitl_confirm_required === 1,
      status: patch.status,
    });
    const nextReceipt = this.signReceipt(receiptPayload);

    const updateRes = this.db
      .prepare(
        `UPDATE advance_grok_destructive_guardrails_f55
         SET status = ?, blocked = ?, result_json = ?, guardrail_receipt_hmac = ?, version = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(
        patch.status,
        isBlocked ? 1 : 0,
        canonicalJson(nextResult),
        nextReceipt,
        nextVersion,
        nowIso,
        tenantId,
        id,
        patch.expected_version,
      );

    if (updateRes.changes === 0) {
      throw new GuardrailServiceError(
        409,
        buildSes2ErrorEnvelope(
          "OPTIMISTIC_LOCK_CONFLICT",
          "Concurrent update detected while updating guardrail decision.",
          { retryable: true, degradedFallbackUsed: false },
        ),
      );
    }

    this.spanBuffer.record({
      featureId: F55_FEATURE_ID,
      operation: "patch_decision",
      tenantId,
      status: "ok",
      durationMs: Date.now() - startedAt,
      attributes: {
        status: patch.status,
        version: nextVersion,
      },
    });

    const refreshed = this.getById(tenantId, id);
    if (!refreshed) {
      throw new GuardrailServiceError(
        404,
        buildSes2ErrorEnvelope("NOT_FOUND", `Guardrail decision ${id} not found after update.`, {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      );
    }
    return refreshed;
  }

  verifyReceipt(
    tenantId: string,
    id: string,
    providedHmac: string,
  ): ReceiptVerifyResponse {
    const record = this.getById(tenantId, id);
    if (!record) {
      throw new GuardrailServiceError(
        404,
        buildSes2ErrorEnvelope("NOT_FOUND", `Guardrail decision ${id} not found for tenant.`, {
          retryable: false,
          degradedFallbackUsed: false,
        }),
      );
    }

    const receiptPayload = this.buildReceiptPayload({
      id: record.id,
      tenant_id: record.tenant_id,
      idempotency_key: record.idempotency_key,
      payload_hash: record.payload_hash,
      target_url: record.target_url,
      cta_label: record.cta_label,
      risk_category: record.risk_category,
      risk_score: record.risk_score,
      blocked: record.blocked,
      hitl_confirm_required: record.hitl_confirm_required,
      status: record.status,
    });

    const valid =
      verifyHmacSha256Hex(this.signingSecret, canonicalJson(receiptPayload), providedHmac) &&
      verifyHmacSha256Hex(this.signingSecret, canonicalJson(receiptPayload), record.guardrail_receipt_hmac);

    if (!valid) {
      throw new GuardrailServiceError(
        401,
        buildSes2ErrorEnvelope(
          "INVALID_RECEIPT_HMAC",
          "Guardrail receipt HMAC verification failed.",
          { retryable: false, degradedFallbackUsed: false },
        ),
      );
    }

    return {
      valid: true,
      id: record.id,
      tenant_id: record.tenant_id,
      status: record.status,
      risk_category: record.risk_category,
      blocked: record.blocked,
    };
  }

  verifyAuditChain(tenantId: string): DestructiveClickAuditVerification {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, idempotency_key, payload_hash, status, prev_checksum, audit_checksum
         FROM advance_grok_destructive_guardrails_f55
         WHERE tenant_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(tenantId) as unknown as Array<{
      id: string;
      tenant_id: string;
      idempotency_key: string;
      payload_hash: string;
      status: string;
      prev_checksum: string;
      audit_checksum: string;
    }>;

    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          tenant_id: tenantId,
          valid: false,
          checked_count: rows.length,
          broken_at_id: row.id,
          reason: "prev_checksum_mismatch",
        };
      }
      const recomputed = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (row.audit_checksum !== recomputed) {
        return {
          tenant_id: tenantId,
          valid: false,
          checked_count: rows.length,
          broken_at_id: row.id,
          reason: "audit_checksum_mismatch",
        };
      }
      expectedPrev = row.audit_checksum;
    }

    return {
      tenant_id: tenantId,
      valid: true,
      checked_count: rows.length,
      broken_at_id: null,
      reason: null,
    };
  }

  recentSpans(limit = 5): OtelSpanRecord[] {
    return this.spanBuffer.snapshot(limit);
  }
}
