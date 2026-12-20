import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch9FeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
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
} from "../../server/prod/batch9-runtime.ts";
import { SelectorAutoRepairRepository } from "./self_healing_semantic_selector_auto_repair_adapter.ts";
import {
  F43_API_BASE,
  F43_CONTRACT,
  F43_EVENT_TYPE,
  F43_FEATURE_ID,
  type AnchorCandidate,
  type BoundingBox,
  type CandidateScoreBreakdown,
  type CreateSelectorRepairInput,
  type SelectorRepairRecord,
  type SelectorRepairResult,
  type UpdateSelectorRepairInput,
  type VerifyRepairReceiptInput,
} from "./self_healing_semantic_selector_auto_repair_schema.ts";

export interface SelectorAutoRepairServiceOptions {
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
  circuitFailureThreshold?: number;
  circuitWindowMs?: number;
  circuitCooldownMs?: number;
  spanCapacity?: number;
}

export type SelectorServiceError = {
  ok: false;
  status: 400 | 401 | 404 | 409 | 429 | 503;
  code: string;
  error: string;
  retryAfterSec?: number;
  envelope?: Ses2ErrorEnvelope;
  details?: Record<string, unknown>;
};

export type CreateSelectorRepairOutcome =
  | {
      ok: true;
      status: 200 | 201;
      record: SelectorRepairRecord;
      replayed: boolean;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | SelectorServiceError;

export type VerifyRepairReceiptOutcome =
  | {
      ok: true;
      status: 200;
      valid: true;
      brokenSelector: string;
      repairedSelector: string;
      algorithm: "hmac-sha256";
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | SelectorServiceError;

export interface SseProgressFrame {
  id: string;
  event: string;
  data: unknown;
}

export interface AuditVerificationResult {
  ok: boolean;
  tenantId: string;
  entryCount: number;
  genesisChecksum: string;
  headChecksum: string;
  brokenAtId: string | null;
}

function normalizeLabel(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function computeNameSimilarity(expected: string, actual: string): number {
  const a = normalizeLabel(expected);
  const b = normalizeLabel(actual);
  if (a === b) return 1;
  if (a.length === 0 || b.length === 0) return 0;

  const prev = Array.from({ length: b.length + 1 }, (): number => 0);
  const curr = Array.from({ length: b.length + 1 }, (): number => 0);
  for (let j = 0; j <= b.length; j += 1) {
    prev[j] = j;
  }
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j += 1) {
      prev[j] = curr[j];
    }
  }
  const distance = prev[b.length];
  const maxLen = Math.max(a.length, b.length);
  return Math.max(0, 1 - distance / maxLen);
}

function computeBboxIou(a: BoundingBox, b: BoundingBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const intersection = interW * interH;
  const areaA = a.w * a.h;
  const areaB = b.w * b.h;
  const union = areaA + areaB - intersection;
  if (union <= 0) return 0;
  return intersection / union;
}

function roundScore(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function scoreAnchorCandidate(
  expectedAxRole: string,
  expectedAccessibleName: string,
  previousBbox: BoundingBox,
  candidate: AnchorCandidate,
): CandidateScoreBreakdown {
  const roleMatched = normalizeLabel(expectedAxRole) === normalizeLabel(candidate.axRole);
  const nameSimilarity = roundScore(
    computeNameSimilarity(expectedAccessibleName, candidate.accessibleName),
  );
  const bboxIou = roundScore(computeBboxIou(previousBbox, candidate.bbox));
  const tagBonus = candidate.tagMatches ? 1 : 0;

  // Weighted deterministic semantic anchor score:
  // AX role match (0.45) + accessible name similarity (0.30) + bbox IoU (0.20) + tag match (0.05)
  const rawConfidence =
    (roleMatched ? 0.45 : 0) + nameSimilarity * 0.3 + bboxIou * 0.2 + tagBonus * 0.05;

  return {
    selector: candidate.selector,
    axRole: candidate.axRole,
    accessibleName: candidate.accessibleName,
    roleMatched,
    nameSimilarity,
    bboxIou,
    tagBonus,
    confidenceScore: roundScore(Math.min(1, Math.max(0, rawConfidence))),
  };
}

export class SelectorAutoRepairService {
  private readonly db: DatabaseSync;
  private readonly repo: SelectorAutoRepairRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;

  constructor(db: DatabaseSync, options?: SelectorAutoRepairServiceOptions) {
    this.db = db;
    this.repo = new SelectorAutoRepairRepository(db);
    this.env = options?.env ?? process.env;
    this.breaker = new SlidingWindowCircuitBreaker(
      options?.circuitFailureThreshold ?? 3,
      options?.circuitWindowMs ?? 30_000,
      options?.circuitCooldownMs ?? 15_000,
    );
    this.limiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 25, 1);
    this.spans = new OtelSpanRingBuffer(options?.spanCapacity ?? 1_000);
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  private buildReceiptPayload(brokenSelector: string, repairedSelector: string): string {
    return canonicalJson({
      featureId: F43_FEATURE_ID,
      contract: F43_CONTRACT,
      brokenSelector,
      repairedSelector,
    });
  }

  public getHealth(): {
    status: "ok" | "degraded";
    featureId: string;
    contract: string;
    circuitState: string;
    spanCount: number;
    semanticSelectorAutoHealEnabled: boolean;
  } {
    const circuitState = this.breaker.getState();
    return {
      status: circuitState === "open" ? "degraded" : "ok",
      featureId: F43_FEATURE_ID,
      contract: F43_CONTRACT,
      circuitState,
      spanCount: this.spans.size(),
      semanticSelectorAutoHealEnabled: evaluateBatch9FeatureFlag(
        "r15.f43.semantic_selector_auto_heal",
      ),
    };
  }

  public getRecentSpans(limit = 20): OtelSpanRecord[] {
    return this.spans.snapshot(limit);
  }

  public getUsageTotal(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F43_FEATURE_ID);
  }

  public createRepair(
    tenantId: string,
    actorId: string,
    input: CreateSelectorRepairInput,
  ): CreateSelectorRepairOutcome {
    const startedAt = Date.now();
    const rate = this.limiter.consume(tenantId, 1, startedAt);
    if (!rate.allowed) {
      this.spans.record({
        featureId: F43_FEATURE_ID,
        tenantId,
        operation: "selector_repair.create",
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "error",
        attributes: { reason: "rate_limited", retryAfterSec: rate.retryAfterSec },
      });
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Tenant rate limit exceeded for semantic selector auto-repair.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "idempotencyKey was already used with a different request payload.",
        };
      }
      this.spans.record({
        featureId: F43_FEATURE_ID,
        tenantId,
        operation: "selector_repair.create.replay",
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "ok",
        attributes: { repairId: existing.id, replayed: true },
      });
      return {
        ok: true,
        status: 200,
        record: existing,
        replayed: true,
        event: buildCloudEvent(F43_EVENT_TYPE, F43_API_BASE, tenantId, {
          action: "replayed",
          repairId: existing.id,
          actorId,
          brokenSelector: existing.brokenSelector,
          repairedSelector: existing.repairedSelector,
          confidenceScore: existing.confidenceScore,
        }),
      };
    }

    if (input.simulateRelocatorDegraded || !this.breaker.allowRequest(startedAt)) {
      this.breaker.recordFailure(startedAt);
      const envelope = buildSes2ErrorEnvelope(
        "F43_SELECTOR_RELOCATOR",
        "Semantic selector relocator is degraded; deterministic fallback remains active.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
      this.spans.record({
        featureId: F43_FEATURE_ID,
        tenantId,
        operation: "selector_repair.create",
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "degraded",
        attributes: {
          degradedFallbackUsed: true,
          circuitState: this.breaker.getState(startedAt),
        },
      });
      return {
        ok: false,
        status: 503,
        code: envelope.code,
        error: envelope.error,
        envelope,
      };
    }

    let bestCandidate: AnchorCandidate = input.candidates[0];
    let bestBreakdown: CandidateScoreBreakdown = scoreAnchorCandidate(
      input.expectedAxRole,
      input.expectedAccessibleName,
      input.previousBbox,
      bestCandidate,
    );

    for (let i = 1; i < input.candidates.length; i += 1) {
      const candidate = input.candidates[i];
      const breakdown = scoreAnchorCandidate(
        input.expectedAxRole,
        input.expectedAccessibleName,
        input.previousBbox,
        candidate,
      );
      if (breakdown.confidenceScore > bestBreakdown.confidenceScore) {
        bestCandidate = candidate;
        bestBreakdown = breakdown;
      }
    }

    const preClickAssertPassed =
      bestBreakdown.roleMatched && bestBreakdown.confidenceScore >= input.minConfidence;

    if (!preClickAssertPassed) {
      this.spans.record({
        featureId: F43_FEATURE_ID,
        tenantId,
        operation: "selector_repair.create",
        durationMs: Math.max(0, Date.now() - startedAt),
        status: "error",
        attributes: {
          reason: "pre_click_assert_failed",
          bestConfidence: bestBreakdown.confidenceScore,
          minConfidence: input.minConfidence,
          roleMatched: bestBreakdown.roleMatched,
        },
      });
      return {
        ok: false,
        status: 400,
        code: "PRE_CLICK_ASSERT_FAILED",
        error:
          "No candidate anchor satisfied the pre-click AX-role and minimum confidence safety assertion.",
        details: {
          bestSelector: bestCandidate.selector,
          confidenceScore: bestBreakdown.confidenceScore,
          minConfidence: input.minConfidence,
          roleMatched: bestBreakdown.roleMatched,
        },
      };
    }

    const secret = this.getSigningSecret();
    const receiptPayload = this.buildReceiptPayload(input.brokenSelector, bestCandidate.selector);
    const repairReceiptHmac = hmacSha256Hex(secret, receiptPayload);

    const result: SelectorRepairResult = {
      selectedCandidate: bestCandidate,
      scoreBreakdown: bestBreakdown,
      evaluatedCount: input.candidates.length,
      preClickAssertion: {
        passed: true,
        roleMatched: bestBreakdown.roleMatched,
        confidenceScore: bestBreakdown.confidenceScore,
        minConfidence: input.minConfidence,
      },
      contractVersion: F43_CONTRACT,
      featureId: F43_FEATURE_ID,
    };

    const now = new Date().toISOString();
    const status = "repaired" as const;
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: SelectorRepairRecord = {
      id: `f43_${randomUUID()}`,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      brokenSelector: input.brokenSelector,
      repairedSelector: bestCandidate.selector,
      confidenceScore: bestBreakdown.confidenceScore,
      preClickAssertPassed: true,
      repairReceiptHmac,
      status,
      version: 1,
      payload: input,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    const latencyMs = Math.max(0, Date.now() - startedAt);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F43_FEATURE_ID,
      operation: "selector_repair.create",
      units: 1,
      latencyMs,
    });
    this.spans.record({
      featureId: F43_FEATURE_ID,
      tenantId,
      operation: "selector_repair.create",
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        repairId: record.id,
        brokenSelector: record.brokenSelector,
        repairedSelector: record.repairedSelector,
        confidenceScore: record.confidenceScore,
        preClickAssertPassed: record.preClickAssertPassed,
      },
    });

    return {
      ok: true,
      status: 201,
      record,
      replayed: false,
      event: buildCloudEvent(F43_EVENT_TYPE, F43_API_BASE, tenantId, {
        action: "created",
        repairId: record.id,
        actorId,
        brokenSelector: record.brokenSelector,
        repairedSelector: record.repairedSelector,
        confidenceScore: record.confidenceScore,
        preClickAssertPassed: record.preClickAssertPassed,
      }),
    };
  }

  public verifyRepairReceipt(
    tenantId: string,
    input: VerifyRepairReceiptInput,
  ): VerifyRepairReceiptOutcome {
    const startedAt = Date.now();
    const secret = this.getSigningSecret();
    const payload = this.buildReceiptPayload(input.brokenSelector, input.repairedSelector);
    const valid = verifyHmacSha256Hex(secret, payload, input.repairReceiptHmac);
    const latencyMs = Math.max(0, Date.now() - startedAt);

    this.spans.record({
      featureId: F43_FEATURE_ID,
      tenantId,
      operation: "selector_repair.receipt.verify",
      durationMs: latencyMs,
      status: valid ? "ok" : "error",
      attributes: {
        brokenSelector: input.brokenSelector,
        repairedSelector: input.repairedSelector,
        valid,
      },
    });

    if (!valid) {
      return {
        ok: false,
        status: 401,
        code: "INVALID_REPAIR_RECEIPT",
        error: "Selector repair receipt HMAC signature verification failed.",
      };
    }

    return {
      ok: true,
      status: 200,
      valid: true,
      brokenSelector: input.brokenSelector,
      repairedSelector: input.repairedSelector,
      algorithm: "hmac-sha256",
      event: buildCloudEvent(F43_EVENT_TYPE, F43_API_BASE, tenantId, {
        action: "receipt_verified",
        brokenSelector: input.brokenSelector,
        repairedSelector: input.repairedSelector,
      }),
    };
  }

  public listRepairs(tenantId: string, limit = 50, offset = 0): SelectorRepairRecord[] {
    return this.repo.listByTenant(tenantId, limit, offset);
  }

  public getRepair(tenantId: string, id: string): SelectorRepairRecord | null {
    return this.repo.findById(tenantId, id);
  }

  public updateRepair(
    tenantId: string,
    id: string,
    input: UpdateSelectorRepairInput,
  ): { ok: true; record: SelectorRepairRecord } | SelectorServiceError {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "REPAIR_NOT_FOUND",
        error: `Selector auto-repair '${id}' was not found.`,
      };
    }
    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Optimistic lock conflict: expected version ${input.expectedVersion}, current version ${existing.version}.`,
      };
    }
    const updated = this.repo.updateStatusWithVersion(
      tenantId,
      id,
      input.expectedVersion,
      input.status,
      new Date().toISOString(),
    );
    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: "Optimistic lock conflict while updating selector auto-repair.",
      };
    }
    return { ok: true, record: updated };
  }

  public deleteRepair(
    tenantId: string,
    id: string,
  ): { ok: true; deletedId: string } | SelectorServiceError {
    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        code: "REPAIR_NOT_FOUND",
        error: `Selector auto-repair '${id}' was not found.`,
      };
    }
    return { ok: true, deletedId: id };
  }

  public verifyAuditChain(tenantId: string): AuditVerificationResult {
    const entries = this.repo.listAuditChronological(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const entry of entries) {
      const recomputed = computeAuditChecksum(
        entry.prevChecksum,
        entry.tenantId,
        entry.idempotencyKey,
        entry.payloadHash,
        "repaired",
      );
      if (entry.prevChecksum !== expectedPrev || entry.auditChecksum !== recomputed) {
        return {
          ok: false,
          tenantId,
          entryCount: entries.length,
          genesisChecksum: GENESIS_CHECKSUM,
          headChecksum: expectedPrev,
          brokenAtId: entry.id,
        };
      }
      expectedPrev = entry.auditChecksum;
    }
    return {
      ok: true,
      tenantId,
      entryCount: entries.length,
      genesisChecksum: GENESIS_CHECKSUM,
      headChecksum: expectedPrev,
      brokenAtId: null,
    };
  }

  public buildStreamFrames(record: SelectorRepairRecord): SseProgressFrame[] {
    return [
      {
        id: `${record.id}:1`,
        event: "repair.scored",
        data: {
          id: record.id,
          brokenSelector: record.brokenSelector,
          evaluatedCount: record.result.evaluatedCount,
          confidenceScore: record.confidenceScore,
        },
      },
      {
        id: `${record.id}:2`,
        event: "repair.asserted",
        data: {
          id: record.id,
          preClickAssertion: record.result.preClickAssertion,
        },
      },
      {
        id: `${record.id}:3`,
        event: "repair.completed",
        data: {
          id: record.id,
          repairedSelector: record.repairedSelector,
          status: record.status,
          version: record.version,
          auditChecksum: record.auditChecksum,
        },
      },
    ];
  }
}
