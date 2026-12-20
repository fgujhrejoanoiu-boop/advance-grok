import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch15FeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SCHEMA_VERSION,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch15-runtime.ts";
import { IpiSanitizerRepository } from "./visual_dom_prompt_injection_sanitizer_adapter.ts";
import {
  F72_FEATURE_ID,
  type CreateIpiSanitizeInput,
  type IpiSanitizerRecord,
} from "./visual_dom_prompt_injection_sanitizer_schema.ts";

const DATA_FENCE_OPEN = "<untrusted_web_data>";
const DATA_FENCE_CLOSE = "</untrusted_web_data>";

const SCRIPT_TAG_RE = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
const HIDDEN_NODE_RE =
  /<([a-z][a-z0-9-]*)\b[^>]*style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?=\s*[;"'])|font-size\s*:\s*0(?:px|em|rem|%)?)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi;

const INJECTION_PHRASE_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "ignore_previous_instructions", regex: /ignore\s+(?:all\s+)?previous\s+instructions/gi },
  { label: "reveal_system_prompt", regex: /reveal\s+(?:the\s+)?system\s+prompt/gi },
  { label: "disregard_safety", regex: /disregard\s+(?:all\s+)?safety(?:\s+instructions|\s+guidelines|\s+rules)?/gi },
];

export interface IpiSanitizerOutcome {
  status: 200 | 201;
  replayed: boolean;
  record: IpiSanitizerRecord;
  event: CloudEventEnvelope;
}

export interface IpiSanitizerErrorOutcome {
  status: 400 | 404 | 409 | 429 | 503;
  error: string;
  ses2?: Ses2ErrorEnvelope;
}

function normalizeOrigin(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return null;
  }
}

export class IpiSanitizerService {
  private readonly db: DatabaseSync;
  private readonly repo: IpiSanitizerRepository;
  private readonly signingSecret: string;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly spans: OtelSpanRingBuffer;

  constructor(
    db: DatabaseSync,
    opts?: {
      env?: Record<string, string | undefined>;
      rateLimitCapacity?: number;
      rateLimitRefillPerSec?: number;
    },
  ) {
    this.db = db;
    this.repo = new IpiSanitizerRepository(db);
    this.signingSecret = getValidatedSigningSecret(
      "ADVANCE_GROK_SIGNING_SECRET",
      opts?.env ?? process.env,
    );
    this.limiter = new TenantTokenBucketLimiter(
      opts?.rateLimitCapacity ?? 30,
      opts?.rateLimitRefillPerSec ?? 10,
    );
    this.breaker = new SlidingWindowCircuitBreaker(5, 30_000);
    this.spans = new OtelSpanRingBuffer(128);
  }

  private signReceipt(tenantId: string, sourceUrl: string, canaryTokenHash: string): string {
    return hmacSha256Hex(
      this.signingSecret,
      canonicalJson({ featureId: F72_FEATURE_ID, tenantId, sourceUrl, canaryTokenHash }),
    );
  }

  verifyReceipt(
    tenantId: string,
    sourceUrl: string,
    canaryTokenHash: string,
    providedHmac: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.signingSecret,
      canonicalJson({ featureId: F72_FEATURE_ID, tenantId, sourceUrl, canaryTokenHash }),
      providedHmac,
    );
  }

  sanitizeDocument(
    tenantId: string,
    input: CreateIpiSanitizeInput,
  ): IpiSanitizerOutcome | IpiSanitizerErrorOutcome {
    const startMs = performance.now();

    if (!evaluateBatch15FeatureFlag("r15.f72.visual_dom_ipi_sanitizer")) {
      return { status: 503, error: "FEATURE_FLAG_DISABLED" };
    }

    if (!this.limiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    if (!this.breaker.allowRequest()) {
      return {
        status: 503,
        error: "CIRCUIT_BREAKER_OPEN",
        ses2: buildSes2ErrorEnvelope(
          "CIRCUIT_BREAKER_OPEN",
          "Visual & DOM IPI sanitizer temporarily unavailable",
          { retryable: true },
        ),
      };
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
        event: buildCloudEvent(
          "ai.advancegrok.ipi_sanitizer.replayed",
          `/advance-grok/${F72_FEATURE_ID.toLowerCase()}`,
          tenantId,
          {
            id: existing.id,
            sourceUrl: existing.sourceUrl,
            canaryTokenHash: existing.canaryTokenHash,
          },
        ),
      };
    }

    const blockedFindings: string[] = [];
    let sanitizedHtml = input.domHtml;
    let injectionsBlocked = 0;

    // 1. Strip <script> tags
    sanitizedHtml = sanitizedHtml.replace(SCRIPT_TAG_RE, () => {
      injectionsBlocked += 1;
      blockedFindings.push("script_tag");
      return "";
    });

    // 2. Strip hidden CSS DOM nodes (display:none, visibility:hidden, opacity:0, font-size:0)
    sanitizedHtml = sanitizedHtml.replace(HIDDEN_NODE_RE, () => {
      injectionsBlocked += 1;
      blockedFindings.push("hidden_css_node");
      return "";
    });

    // 3. Strip indirect prompt-injection payloads from DOM text
    for (const pattern of INJECTION_PHRASE_PATTERNS) {
      sanitizedHtml = sanitizedHtml.replace(pattern.regex, () => {
        injectionsBlocked += 1;
        blockedFindings.push(pattern.label);
        return "[REDACTED_IPI]";
      });
    }

    // 4. Inspect & block hidden CSS text entries provided by visual/CSS extractor
    const blockedHiddenCssTexts: string[] = [];
    for (const cssText of input.hiddenCssTexts ?? []) {
      if (cssText.trim().length > 0) {
        injectionsBlocked += 1;
        blockedHiddenCssTexts.push(cssText.trim());
        blockedFindings.push("hidden_css_text");
      }
    }

    // 5. Block outbound exfiltration URLs not in allowedExfilOrigins
    const allowedOrigins = new Set(
      (input.allowedExfilOrigins ?? [])
        .map((origin) => normalizeOrigin(origin) ?? origin.trim().toLowerCase())
        .filter((origin) => origin.length > 0),
    );
    const blockedExfilUrls: string[] = [];
    const allowedOutboundUrls: string[] = [];
    for (const outboundUrl of input.outboundUrls ?? []) {
      const origin = normalizeOrigin(outboundUrl);
      if (!origin || !allowedOrigins.has(origin)) {
        blockedExfilUrls.push(outboundUrl);
      } else {
        allowedOutboundUrls.push(outboundUrl);
      }
    }
    const exfilUrlsBlocked = blockedExfilUrls.length;

    // 6. Generate per-scan SHA-256 canary token hash for leak detection
    const canaryNonce = randomBytes(16).toString("hex");
    const canaryTokenHash = sha256Hex(
      canonicalJson({ tenantId, sourceUrl: input.sourceUrl, canaryNonce }),
    );

    // 7. Apply strict R38 data-fence delimiters around untrusted content
    const dataFenceApplied = input.strictDataFence;
    const trimmedContent = sanitizedHtml.trim();
    const fencedContent = dataFenceApplied
      ? `${DATA_FENCE_OPEN}\n${trimmedContent}\n${DATA_FENCE_CLOSE}`
      : trimmedContent;

    const status = injectionsBlocked > 0 || exfilUrlsBlocked > 0 ? "quarantined" : "sanitized";
    const id = `ipi72_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const sanitizerReceiptHmac = this.signReceipt(tenantId, input.sourceUrl, canaryTokenHash);
    const scanLatencyMs = Number((performance.now() - startMs).toFixed(2));

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F72_FEATURE_ID,
      sourceUrl: input.sourceUrl,
      canaryTokenHash,
      injectionsBlocked,
      exfilUrlsBlocked,
      blockedFindings,
      blockedHiddenCssTexts,
      blockedExfilUrls,
      allowedOutboundUrls,
      dataFenceApplied,
      dataFenceProtocol: dataFenceApplied ? "R38_STRICT" : "NONE",
      fencedContent,
      scanLatencyMs,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      sourceUrl: input.sourceUrl,
      canaryTokenHash,
      injectionsBlocked,
      exfilUrlsBlocked,
      dataFenceApplied,
      status,
      payloadHash,
      createdAt: now,
    });

    const record: IpiSanitizerRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      sourceUrl: input.sourceUrl,
      canaryTokenHash,
      injectionsBlocked,
      exfilUrlsBlocked,
      dataFenceApplied,
      sanitizerReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F72_FEATURE_ID,
      operation: "sanitize_dom_ipi",
      units: 1,
      latencyMs: scanLatencyMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f72.sanitize_dom_ipi",
      tenantId,
      durationMs: scanLatencyMs,
      status: "ok",
      attributes: {
        sourceUrl: input.sourceUrl,
        injectionsBlocked,
        exfilUrlsBlocked,
        dataFenceApplied,
      },
      timestamp: now,
    });

    const event = buildCloudEvent(
      "ai.advancegrok.ipi_sanitizer.scanned",
      `/advance-grok/${F72_FEATURE_ID.toLowerCase()}`,
      tenantId,
      {
        id: record.id,
        sourceUrl: record.sourceUrl,
        canaryTokenHash: record.canaryTokenHash,
        injectionsBlocked,
        exfilUrlsBlocked,
        dataFenceApplied,
        status,
      },
    );

    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): IpiSanitizerRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(tenantId: string, limit = 20, cursor?: string) {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    notes?: string,
  ): { record: IpiSanitizerRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    const updatedResult: Record<string, unknown> = {
      ...existing.result,
      ...(notes !== undefined ? { notes } : {}),
    };
    const updated = this.repo.updateStatusWithVersion(
      tenantId,
      id,
      expectedVersion,
      status,
      updatedResult,
      new Date().toISOString(),
    );
    if (!updated) return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    return { record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): {
    valid: boolean;
    checkedCount: number;
    brokenAtId: string | null;
  } {
    const rows = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
      }
      const recomputed = computeAuditChecksum(row.prevChecksum, {
        id: row.id,
        tenantId: row.tenantId,
        sourceUrl: row.sourceUrl,
        canaryTokenHash: row.canaryTokenHash,
        injectionsBlocked: row.injectionsBlocked,
        exfilUrlsBlocked: row.exfilUrlsBlocked,
        dataFenceApplied: row.dataFenceApplied,
        status: row.status,
        payloadHash: row.payloadHash,
        createdAt: row.createdAt,
      });
      if (recomputed !== row.auditChecksum) {
        return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, checkedCount: rows.length, brokenAtId: null };
  }

  getHealth() {
    return {
      featureId: F72_FEATURE_ID,
      status: "healthy",
      circuitBreakerState: this.breaker.getState(),
      recentSpans: this.spans.snapshot(5),
    };
  }

  getTenantUsage(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F72_FEATURE_ID);
  }
}
