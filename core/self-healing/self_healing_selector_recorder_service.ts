import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  validateDagAcyclicKahn,
  verifyHmacSha256Hex,
  type CircuitState,
  type CloudEventEnvelope,
} from "../../server/prod/batch1-runtime.ts";
import type { VerifiedPrincipal } from "../../server/security/tenant-auth-guard.ts";
import {
  SelfHealingSelectorRepository,
  type SelfHealingSelectorRow,
} from "./self_healing_selector_recorder_adapter.ts";
import {
  F05_API_BASE,
  F05_EVENT_TYPE,
  F05_FEATURE_ID,
  type CreateSelectorPolicyInput,
  type SelectorPolicyStatus,
  type UpdateSelectorPolicyInput,
} from "./self_healing_selector_recorder_schema.ts";

export interface SelectorEvaluationResult {
  domain: string;
  activeSelector: string;
  primarySelector: string;
  fallbackSelectors: string[];
  executionOrder: string[];
  degradedFallbackUsed: boolean;
  circuitState: CircuitState;
  evaluatedRuleCount: number;
}

export interface SelectorPolicyRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  selectorSignature: string;
  status: SelectorPolicyStatus;
  version: number;
  payload: CreateSelectorPolicyInput;
  result: SelectorEvaluationResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SelectorCloudEventData {
  id: string;
  domain: string;
  status: SelectorPolicyStatus;
  selectorSignature: string;
  auditChecksum: string;
  version: number;
  degradedFallbackUsed: boolean;
}

export interface ChainVerificationFailure {
  id: string;
  index: number;
  reason: string;
}

export interface ChainVerificationReport {
  valid: boolean;
  checkedCount: number;
  headChecksum: string;
  failures: ChainVerificationFailure[];
}

export interface SelectorHealthReport {
  status: "ok";
  featureId: typeof F05_FEATURE_ID;
  circuitState: CircuitState;
  usageTotal: number;
  headChecksum: string;
}

export type RecordPolicyOutcome =
  | {
      ok: true;
      status: 200 | 201;
      idempotentReplay: boolean;
      record: SelectorPolicyRecord;
      event: CloudEventEnvelope<SelectorCloudEventData>;
    }
  | {
      ok: false;
      status: 400 | 409 | 429;
      code: string;
      error: string;
      retryAfterSec?: number;
    };

export type UpdatePolicyOutcome =
  | {
      ok: true;
      status: 200;
      record: SelectorPolicyRecord;
      event: CloudEventEnvelope<SelectorCloudEventData>;
    }
  | {
      ok: false;
      status: 404 | 409 | 429;
      code: string;
      error: string;
      retryAfterSec?: number;
    };

export interface SelfHealingSelectorServiceOptions {
  env?: Record<string, string | undefined>;
  rateLimiter?: TenantTokenBucketLimiter;
  circuitBreaker?: SlidingWindowCircuitBreaker;
}

function buildSignatureMaterial(input: {
  tenantId: string;
  domain: string;
  primarySelector: string;
  fallbackSelectors: readonly string[];
  executionOrder: readonly string[];
  status: string;
}): string {
  return canonicalJson({
    tenantId: input.tenantId,
    domain: input.domain,
    primarySelector: input.primarySelector,
    fallbackSelectors: [...input.fallbackSelectors],
    executionOrder: [...input.executionOrder],
    status: input.status,
  });
}

function derivePolicyStatus(
  input: CreateSelectorPolicyInput,
  degradedFallbackUsed: boolean,
): SelectorPolicyStatus {
  if (input.rules.some((rule) => rule.action === "deny")) {
    return "quarantined";
  }
  if (degradedFallbackUsed || input.rules.some((rule) => rule.action === "heal")) {
    return "healed";
  }
  return "active";
}

function hydrateRow(row: SelfHealingSelectorRow): SelectorPolicyRecord {
  const payload = JSON.parse(row.payload_json) as CreateSelectorPolicyInput;
  const result = JSON.parse(row.result_json) as SelectorEvaluationResult;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    selectorSignature: row.selector_signature,
    status: row.status as SelectorPolicyStatus,
    version: row.version,
    payload,
    result,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SelfHealingSelectorService {
  private readonly db: DatabaseSync;
  private readonly repo: SelfHealingSelectorRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;

  constructor(db: DatabaseSync, options: SelfHealingSelectorServiceOptions = {}) {
    this.db = db;
    this.repo = new SelfHealingSelectorRepository(db);
    this.env = options.env ?? process.env;
    this.rateLimiter = options.rateLimiter ?? new TenantTokenBucketLimiter(30, 10);
    this.circuitBreaker = options.circuitBreaker ?? new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
  }

  public getHealth(tenantId: string): SelectorHealthReport {
    return {
      status: "ok",
      featureId: F05_FEATURE_ID,
      circuitState: this.circuitBreaker.getState(),
      usageTotal: getTenantUsageTotal(this.db, tenantId, F05_FEATURE_ID),
      headChecksum: this.repo.getLatestChecksum(tenantId),
    };
  }

  public listPolicies(tenantId: string, limit = 100): SelectorPolicyRecord[] {
    return this.repo.listByTenant(tenantId, limit).map(hydrateRow);
  }

  public getPolicy(tenantId: string, id: string): SelectorPolicyRecord | null {
    const row = this.repo.findById(tenantId, id);
    return row ? hydrateRow(row) : null;
  }

  public recordPolicy(
    principal: VerifiedPrincipal,
    input: CreateSelectorPolicyInput,
  ): RecordPolicyOutcome {
    const startedAt = Date.now();
    const rate = this.rateLimiter.consume(principal.tenantId, 1);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Tenant rate limit exceeded for self-healing selector recorder.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const payloadJson = canonicalJson(input);
    const payloadHash = sha256Hex(payloadJson);

    const existing = this.repo.findByIdempotencyKey(principal.tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash === payloadHash) {
        const record = hydrateRow(existing);
        const event = buildCloudEvent<SelectorCloudEventData>(
          F05_EVENT_TYPE,
          F05_API_BASE,
          principal.tenantId,
          {
            id: record.id,
            domain: record.result.domain,
            status: record.status,
            selectorSignature: record.selectorSignature,
            auditChecksum: record.auditChecksum,
            version: record.version,
            degradedFallbackUsed: record.degradedFallbackUsed,
          },
        );
        return {
          ok: true,
          status: 200,
          idempotentReplay: true,
          record,
          event,
        };
      }
      return {
        ok: false,
        status: 409,
        code: "IDEMPOTENCY_CONFLICT",
        error: `Idempotency key "${input.idempotencyKey}" was already used with a different payload.`,
      };
    }

    const ruleIds = input.rules.map((rule) => rule.id);
    const dag = validateDagAcyclicKahn(ruleIds, input.edges, 32, 64);
    if (!dag.ok) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_RULE_DAG",
        error: dag.error ?? "Rule DAG validation failed.",
      };
    }

    let degradedFallbackUsed = false;
    if (input.simulatePoolDegraded) {
      this.circuitBreaker.recordFailure();
      degradedFallbackUsed = true;
    } else if (!this.circuitBreaker.allowRequest()) {
      degradedFallbackUsed = true;
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const status = derivePolicyStatus(input, degradedFallbackUsed);
    const activeSelector =
      degradedFallbackUsed || status === "healed"
        ? input.fallbackSelectors[0]
        : input.primarySelector;

    const secret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    const signatureMaterial = buildSignatureMaterial({
      tenantId: principal.tenantId,
      domain: input.domain,
      primarySelector: input.primarySelector,
      fallbackSelectors: input.fallbackSelectors,
      executionOrder: dag.order,
      status,
    });
    const selectorSignature = hmacSha256Hex(secret, signatureMaterial);

    const prevChecksum = this.repo.getLatestChecksum(principal.tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      principal.tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const evaluationResult: SelectorEvaluationResult = {
      domain: input.domain,
      activeSelector,
      primarySelector: input.primarySelector,
      fallbackSelectors: [...input.fallbackSelectors],
      executionOrder: dag.order,
      degradedFallbackUsed,
      circuitState: this.circuitBreaker.getState(),
      evaluatedRuleCount: input.rules.length,
    };

    const nowIso = new Date().toISOString();
    const id = `shs_${randomUUID()}`;
    const inserted = this.repo.insert({
      id,
      tenantId: principal.tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      selectorSignature,
      status,
      version: 1,
      payloadJson,
      resultJson: canonicalJson(evaluationResult),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    recordImmutableUsage(this.db, {
      tenantId: principal.tenantId,
      featureId: F05_FEATURE_ID,
      operation: "record_selector_policy",
      units: 1 + input.rules.length,
      latencyMs: Math.max(0, Date.now() - startedAt),
    });

    const record = hydrateRow(inserted);
    const event = buildCloudEvent<SelectorCloudEventData>(
      F05_EVENT_TYPE,
      F05_API_BASE,
      principal.tenantId,
      {
        id: record.id,
        domain: record.result.domain,
        status: record.status,
        selectorSignature: record.selectorSignature,
        auditChecksum: record.auditChecksum,
        version: record.version,
        degradedFallbackUsed: record.degradedFallbackUsed,
      },
    );

    return {
      ok: true,
      status: 201,
      idempotentReplay: false,
      record,
      event,
    };
  }

  public updatePolicy(
    principal: VerifiedPrincipal,
    id: string,
    input: UpdateSelectorPolicyInput,
  ): UpdatePolicyOutcome {
    const startedAt = Date.now();
    const rate = this.rateLimiter.consume(principal.tenantId, 1);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Tenant rate limit exceeded for self-healing selector recorder.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const existing = this.repo.findById(principal.tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Selector policy not found.",
      };
    }

    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Optimistic lock conflict: expected version ${input.expectedVersion}, current version is ${existing.version}.`,
      };
    }

    const currentRecord = hydrateRow(existing);
    const nextPrimarySelector = input.primarySelector ?? currentRecord.payload.primarySelector;
    const nextStatus: SelectorPolicyStatus = input.status ?? currentRecord.status;

    const nextPayload: CreateSelectorPolicyInput = {
      ...currentRecord.payload,
      primarySelector: nextPrimarySelector,
    };
    const nextPayloadJson = canonicalJson(nextPayload);
    const nextPayloadHash = sha256Hex(nextPayloadJson);

    const nextResult: SelectorEvaluationResult = {
      ...currentRecord.result,
      primarySelector: nextPrimarySelector,
      activeSelector:
        nextStatus === "healed" || currentRecord.degradedFallbackUsed
          ? nextPayload.fallbackSelectors[0]
          : nextPrimarySelector,
    };

    const secret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    const signatureMaterial = buildSignatureMaterial({
      tenantId: principal.tenantId,
      domain: nextPayload.domain,
      primarySelector: nextPrimarySelector,
      fallbackSelectors: nextPayload.fallbackSelectors,
      executionOrder: nextResult.executionOrder,
      status: nextStatus,
    });
    const nextSignature = hmacSha256Hex(secret, signatureMaterial);

    const nextAuditChecksum = computeAuditChecksum(
      existing.prev_checksum,
      principal.tenantId,
      existing.idempotency_key,
      nextPayloadHash,
      nextStatus,
    );

    const updateResult = this.repo.updateWithOptimisticLock({
      id,
      tenantId: principal.tenantId,
      expectedVersion: input.expectedVersion,
      payloadHash: nextPayloadHash,
      selectorSignature: nextSignature,
      status: nextStatus,
      payloadJson: nextPayloadJson,
      resultJson: canonicalJson(nextResult),
      auditChecksum: nextAuditChecksum,
      updatedAt: new Date().toISOString(),
    });

    if (!updateResult.updated) {
      if (updateResult.reason === "not_found") {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          error: "Selector policy not found.",
        };
      }
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Optimistic lock conflict on selector policy ${id}.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId: principal.tenantId,
      featureId: F05_FEATURE_ID,
      operation: "update_selector_policy",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedAt),
    });

    const record = hydrateRow(updateResult.row);
    const event = buildCloudEvent<SelectorCloudEventData>(
      F05_EVENT_TYPE,
      F05_API_BASE,
      principal.tenantId,
      {
        id: record.id,
        domain: record.result.domain,
        status: record.status,
        selectorSignature: record.selectorSignature,
        auditChecksum: record.auditChecksum,
        version: record.version,
        degradedFallbackUsed: record.degradedFallbackUsed,
      },
    );

    return {
      ok: true,
      status: 200,
      record,
      event,
    };
  }

  public deletePolicy(tenantId: string, id: string): boolean {
    const startedAt = Date.now();
    const deleted = this.repo.deleteById(tenantId, id);
    if (deleted) {
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F05_FEATURE_ID,
        operation: "delete_selector_policy",
        units: 1,
        latencyMs: Math.max(0, Date.now() - startedAt),
      });
    }
    return deleted;
  }

  public verifyAuditChain(tenantId: string, limit?: number): ChainVerificationReport {
    const rows = this.repo.listChronologicalByTenant(tenantId, limit);
    const secret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    const failures: ChainVerificationFailure[] = [];

    let expectedPrev = GENESIS_CHECKSUM;
    let headChecksum = GENESIS_CHECKSUM;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];

      if (row.prev_checksum !== expectedPrev) {
        failures.push({
          id: row.id,
          index: i,
          reason: `prev_checksum mismatch: expected ${expectedPrev}, got ${row.prev_checksum}`,
        });
      }

      let parsedPayload: CreateSelectorPolicyInput | null = null;
      let parsedResult: SelectorEvaluationResult | null = null;
      try {
        parsedPayload = JSON.parse(row.payload_json) as CreateSelectorPolicyInput;
        parsedResult = JSON.parse(row.result_json) as SelectorEvaluationResult;
      } catch {
        failures.push({
          id: row.id,
          index: i,
          reason: "Corrupted payload_json or result_json.",
        });
      }

      if (parsedPayload !== null) {
        const recomputedPayloadHash = sha256Hex(canonicalJson(parsedPayload));
        if (recomputedPayloadHash !== row.payload_hash) {
          failures.push({
            id: row.id,
            index: i,
            reason: "payload_json hash does not match stored payload_hash.",
          });
        }
      }

      const expectedAuditChecksum = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (row.audit_checksum !== expectedAuditChecksum) {
        failures.push({
          id: row.id,
          index: i,
          reason: "audit_checksum mismatch indicating row tampering.",
        });
      }

      if (parsedPayload !== null && parsedResult !== null) {
        const signatureMaterial = buildSignatureMaterial({
          tenantId: row.tenant_id,
          domain: parsedPayload.domain,
          primarySelector: parsedPayload.primarySelector,
          fallbackSelectors: parsedPayload.fallbackSelectors,
          executionOrder: parsedResult.executionOrder,
          status: row.status,
        });
        if (!verifyHmacSha256Hex(secret, signatureMaterial, row.selector_signature)) {
          failures.push({
            id: row.id,
            index: i,
            reason: "selector_signature HMAC-SHA256 verification failed.",
          });
        }
      }

      expectedPrev = row.audit_checksum;
      headChecksum = row.audit_checksum;
    }

    return {
      valid: failures.length === 0,
      checkedCount: rows.length,
      headChecksum,
      failures,
    };
  }
}
