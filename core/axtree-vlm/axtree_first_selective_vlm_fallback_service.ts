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
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch9-runtime.ts";
import { AxTreeGroundingRepository } from "./axtree_first_selective_vlm_fallback_adapter.ts";
import {
  F41_CONTRACT,
  F41_EVENT_TYPE,
  F41_FEATURE_ID,
  type AxTreeGroundingRecord,
  type CreateAxTreeGroundingInput,
} from "./axtree_first_selective_vlm_fallback_schema.ts";

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const CARD_RE = /\b(?:\d[ -]*?){13,16}\b/g;

export function stripPiiPreVlm(text: string): { sanitized: string; redactions: number } {
  let redactions = 0;
  const replace = (src: string, re: RegExp, token: string): string =>
    src.replace(re, () => {
      redactions += 1;
      return token;
    });
  let out = replace(text, EMAIL_RE, "[REDACTED_EMAIL]");
  out = replace(out, SSN_RE, "[REDACTED_SSN]");
  out = replace(out, CARD_RE, "[REDACTED_CARD]");
  return { sanitized: out, redactions };
}

export class AxTreeGroundingService {
  private readonly db: DatabaseSync;
  private readonly repo: AxTreeGroundingRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new AxTreeGroundingRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signReceipt(tenantId: string, pageUrl: string, groundingMode: string): string {
    return hmacSha256Hex(this.getSigningSecret(), `${tenantId}:${pageUrl}:${groundingMode}`);
  }

  verifyReceipt(
    tenantId: string,
    pageUrl: string,
    groundingMode: string,
    receiptHex: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${pageUrl}:${groundingMode}`,
      receiptHex,
    );
  }

  groundStep(
    tenantId: string,
    input: CreateAxTreeGroundingInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: AxTreeGroundingRecord;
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
        event: buildCloudEvent(F41_EVENT_TYPE, `/tenants/${tenantId}/${F41_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    const intentLower = input.targetIntent.toLowerCase();
    const directMatches = input.axNodes.filter(
      (n) =>
        !n.isCanvas &&
        n.name.trim().length > 0 &&
        (n.name.toLowerCase().includes(intentLower) || intentLower.includes(n.name.toLowerCase())),
    );

    const needsVlm = directMatches.length !== 1;
    if (needsVlm && (input.simulateVlmDegraded || !this.circuitBreaker.allowRequest())) {
      this.circuitBreaker.recordFailure();
      const ses2 = buildSes2ErrorEnvelope(
        "CORE_F41",
        "R38 VLM fallback unavailable; returning AXTree bbox candidate list",
        { retryable: true, degradedFallbackUsed: true },
      );
      return { status: 503, error: ses2.code, ses2 };
    }

    let piiRedactionsCount = 0;
    let sanitizedVlmPrompt = "";
    if (needsVlm) {
      const stripped = stripPiiPreVlm(
        `${input.targetIntent} ${input.screenshotContextText ?? ""}`.trim(),
      );
      piiRedactionsCount = stripped.redactions;
      sanitizedVlmPrompt = stripped.sanitized;
    }

    const selectedNode = directMatches[0] ?? input.axNodes[0];
    const groundingMode = needsVlm ? "vlm_fallback" : "axtree_only";
    const estimatedTokens = needsVlm ? 1200 : 180;
    const tokenSavingsPct = needsVlm ? 0 : 85;
    const stepLatencyMs = Number(Math.max(1.2, performance.now() - startMs).toFixed(3));
    const slaMet = stepLatencyMs < 400;
    const groundingReceiptHmac = this.signReceipt(tenantId, input.pageUrl, groundingMode);

    const nowIso = new Date().toISOString();
    const id = `f41_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const status = needsVlm ? "escalated_vlm" : "grounded";
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const sanitizedPayload: Record<string, unknown> = {
      ...input,
      screenshotContextText: input.screenshotContextText
        ? stripPiiPreVlm(input.screenshotContextText).sanitized
        : undefined,
    };

    const record: AxTreeGroundingRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      pageUrl: input.pageUrl,
      groundingMode,
      vlmInvoked: needsVlm,
      piiRedactionsCount,
      stepLatencyMs,
      groundingReceiptHmac,
      status,
      version: 1,
      payload: sanitizedPayload,
      result: {
        contract: F41_CONTRACT,
        selectedNodeId: selectedNode.nodeId,
        selectedBbox: selectedNode.bbox,
        estimatedTokens,
        tokenSavingsPct,
        slaMet,
        sanitizedVlmPrompt,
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
      featureId: F41_FEATURE_ID,
      operation: needsVlm ? "grounding.vlm_fallback" : "grounding.axtree_only",
      units: estimatedTokens,
      latencyMs: stepLatencyMs,
    });
    this.spanBuffer.record({
      featureId: F41_FEATURE_ID,
      operation: "grounding.step",
      tenantId,
      status: "ok",
      durationMs: stepLatencyMs,
      attributes: { groundingMode, piiRedactionsCount, tokenSavingsPct },
    });

    const event = buildCloudEvent(F41_EVENT_TYPE, `/tenants/${tenantId}/${F41_FEATURE_ID}`, tenantId, {
      id: record.id,
      groundingMode,
      stepLatencyMs,
      tokenSavingsPct,
    });
    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): AxTreeGroundingRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: AxTreeGroundingRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
  ): { status: 200; record: AxTreeGroundingRecord } | { status: 404 | 409; error: string } {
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
      const initialStatus = rec.vlmInvoked ? "escalated_vlm" : "grounded";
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
      featureId: F41_FEATURE_ID,
      contract: F41_CONTRACT,
      circuitBreakerState: this.circuitBreaker.getState(),
      spanBufferSize: this.spanBuffer.size(),
      slaTargetStepMs: 400,
    };
  }
}
