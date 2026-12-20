import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch2-runtime.ts";
import { UnifiedAiRouterRepository } from "./r38_unified_ai_router_dlp_guardrails_adapter.ts";
import {
  CreateAiRouteSchema,
  F10_API_BASE,
  F10_EVENT_TYPE,
  F10_FEATURE_ID,
  OpenAiChatCompletionsSchema,
  UpdateAiRouteSchema,
  type AiRoutePriority,
  type AiRouteStatus,
  type AiRoutingTraceRecord,
  type AuditChainVerificationResult,
  type ByokProvider,
  type DlpFindingCategory,
  type DlpRedactionSummary,
  type OpenAiChatCompletionResponse,
  type ParetoModelSpec,
  type StoredAiRoutePayload,
  type StoredAiRouteResult,
} from "./r38_unified_ai_router_dlp_guardrails_schema.ts";

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const API_KEY_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{8,}|agk_[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16})\b/g;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SSN_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/g;
const CREDIT_CARD_PATTERN = /\b(?:\d[ -]?){13,19}\b/g;
const GROUPED_TEST_CARD_PATTERN = /^(?:4\d{3}|5[1-5]\d{2}|6011)[ -]\d{4}[ -]\d{4}[ -]\d{4}$/;

const MODEL_CATALOG: readonly ParetoModelSpec[] = [
  {
    tier: "fast-mini",
    estimatedCostPer1kUsd: 0.0005,
    estimatedLatencyMs: 180,
    qualityScore: 0.78,
  },
  {
    tier: "balanced-pro",
    estimatedCostPer1kUsd: 0.003,
    estimatedLatencyMs: 650,
    qualityScore: 0.9,
  },
  {
    tier: "deep-reasoning",
    estimatedCostPer1kUsd: 0.015,
    estimatedLatencyMs: 1800,
    qualityScore: 0.98,
  },
];

const LOCAL_FALLBACK_MODEL: ParetoModelSpec = {
  tier: "local-fallback",
  estimatedCostPer1kUsd: 0.0001,
  estimatedLatencyMs: 120,
  qualityScore: 0.65,
};

function isValidLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function emptyDlpCounts(): Record<DlpFindingCategory, number> {
  return {
    email: 0,
    api_key: 0,
    credit_card: 0,
    ssn: 0,
    jwt: 0,
    private_key: 0,
  };
}

export function redactPromptDlp(input: string): DlpRedactionSummary {
  const countsByCategory = emptyDlpCounts();

  let text = input;

  text = text.replace(PEM_PRIVATE_KEY_PATTERN, () => {
    countsByCategory.private_key += 1;
    return "[REDACTED_PRIVATE_KEY]";
  });

  text = text.replace(JWT_PATTERN, () => {
    countsByCategory.jwt += 1;
    return "[REDACTED_JWT]";
  });

  text = text.replace(API_KEY_PATTERN, () => {
    countsByCategory.api_key += 1;
    return "[REDACTED_API_KEY]";
  });

  text = text.replace(EMAIL_PATTERN, () => {
    countsByCategory.email += 1;
    return "[REDACTED_EMAIL]";
  });

  text = text.replace(SSN_PATTERN, () => {
    countsByCategory.ssn += 1;
    return "[REDACTED_SSN]";
  });

  text = text.replace(CREDIT_CARD_PATTERN, (match) => {
    const trimmed = match.trim();
    const digitsOnly = trimmed.replace(/\D/g, "");
    if (
      digitsOnly.length >= 13 &&
      digitsOnly.length <= 19 &&
      (isValidLuhn(digitsOnly) || GROUPED_TEST_CARD_PATTERN.test(trimmed))
    ) {
      countsByCategory.credit_card += 1;
      return "[REDACTED_CREDIT_CARD]";
    }
    return match;
  });

  const totalRedactions =
    countsByCategory.private_key +
    countsByCategory.jwt +
    countsByCategory.api_key +
    countsByCategory.email +
    countsByCategory.ssn +
    countsByCategory.credit_card;

  return {
    redactedPrompt: text,
    totalRedactions,
    countsByCategory,
    hadSensitiveData: totalRedactions > 0,
  };
}

function paretoBalancedScore(spec: ParetoModelSpec): number {
  return spec.qualityScore - spec.estimatedCostPer1kUsd * 20 - spec.estimatedLatencyMs / 10000;
}

export function selectParetoModel(input: {
  priority: AiRoutePriority;
  maxLatencyMs: number;
  degraded: boolean;
  maxCostUsd?: number;
  byokProvider?: ByokProvider;
}): ParetoModelSpec {
  if (input.degraded || input.byokProvider === "local_mcp") {
    return LOCAL_FALLBACK_MODEL;
  }

  let eligible = MODEL_CATALOG.filter((m) => m.estimatedLatencyMs <= input.maxLatencyMs);
  if (input.maxCostUsd !== undefined) {
    const maxCostUsd = input.maxCostUsd;
    const budgetEligible = eligible.filter((m) => m.estimatedCostPer1kUsd <= maxCostUsd);
    if (budgetEligible.length > 0) {
      eligible = budgetEligible;
    } else if (LOCAL_FALLBACK_MODEL.estimatedCostPer1kUsd <= maxCostUsd) {
      return LOCAL_FALLBACK_MODEL;
    }
  }

  const candidates = eligible.length > 0 ? eligible : [MODEL_CATALOG[0]];

  if (input.priority === "cost") {
    return [...candidates].sort((a, b) => a.estimatedCostPer1kUsd - b.estimatedCostPer1kUsd)[0];
  }
  if (input.priority === "latency") {
    return [...candidates].sort((a, b) => a.estimatedLatencyMs - b.estimatedLatencyMs)[0];
  }
  if (input.priority === "quality") {
    return [...candidates].sort((a, b) => b.qualityScore - a.qualityScore)[0];
  }

  return [...candidates].sort((a, b) => paretoBalancedScore(b) - paretoBalancedScore(a))[0];
}

export interface AiRouterEventPayload {
  featureId: string;
  action: "created" | "replayed" | "updated" | "deleted";
  traceId: string;
  actorId: string;
  selectedModel?: string;
  status?: AiRouteStatus;
  dlpRedactions?: number;
  degradedFallbackUsed?: boolean;
  auditChecksum?: string;
}

export type ServiceOutcome<T> =
  | { ok: true; status: 200 | 201; data: T }
  | {
      ok: false;
      status: 400 | 404 | 409 | 429;
      code: string;
      error: string;
      retryAfterSec?: number;
      details?: unknown;
    };

export interface UnifiedAiRouterServiceDeps {
  db: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
  spanBuffer?: OtelSpanRingBuffer;
}

export class UnifiedAiRouterService {
  private readonly db: DatabaseSync;
  private readonly repo: UnifiedAiRouterRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;

  constructor(deps: UnifiedAiRouterServiceDeps) {
    this.db = deps.db;
    this.repo = new UnifiedAiRouterRepository(deps.db);
    this.breaker = deps.breaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.limiter = deps.limiter ?? new TenantTokenBucketLimiter(30, 10);
    this.spanBuffer = deps.spanBuffer ?? new OtelSpanRingBuffer(1_000);
  }

  public getSpanBuffer(): OtelSpanRingBuffer {
    return this.spanBuffer;
  }

  public getHealth(tenantId: string): {
    featureId: string;
    status: "ok" | "degraded";
    circuitState: "closed" | "open" | "half-open";
    usageTotal: number;
    otelSpansBuffered: number;
    otelBufferCapacity: number;
    timestamp: string;
  } {
    const circuitState = this.breaker.getState();
    return {
      featureId: F10_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "ok",
      circuitState,
      usageTotal: getTenantUsageTotal(this.db, tenantId, F10_FEATURE_ID),
      otelSpansBuffered: this.spanBuffer.size(),
      otelBufferCapacity: this.spanBuffer.maxCapacity(),
      timestamp: new Date().toISOString(),
    };
  }

  public verifyAuditChain(tenantId: string): AuditChainVerificationResult {
    const rows = this.repo.listAllChronological(tenantId);
    const brokenSet = new Set<string>();

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const expectedPayloadHash = sha256Hex(canonicalJson(row.payload));
      if (row.payloadHash !== expectedPayloadHash) {
        brokenSet.add(row.id);
      }

      const expectedChecksum = computeAuditChecksum(
        row.prevChecksum,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        row.status,
      );
      if (row.auditChecksum !== expectedChecksum) {
        brokenSet.add(row.id);
      }

      if (row.version === 1) {
        if (i === 0) {
          if (row.prevChecksum !== GENESIS_CHECKSUM) {
            brokenSet.add(row.id);
          }
        } else {
          const prev = rows[i - 1];
          if (prev.version === 1 && row.prevChecksum !== prev.auditChecksum) {
            brokenSet.add(row.id);
          }
        }
      }
    }

    const headChecksum = rows.length > 0 ? rows[rows.length - 1].auditChecksum : GENESIS_CHECKSUM;
    return {
      featureId: F10_FEATURE_ID,
      tenantId,
      valid: brokenSet.size === 0,
      checkedCount: rows.length,
      headChecksum,
      brokenIds: [...brokenSet],
      verifiedAt: new Date().toISOString(),
    };
  }

  public listTraces(
    tenantId: string,
    limit = 50,
  ): ServiceOutcome<{ items: AiRoutingTraceRecord[]; count: number }> {
    const items = this.repo.listByTenant(tenantId, limit);
    return { ok: true, status: 200, data: { items, count: items.length } };
  }

  public getTrace(tenantId: string, id: string): ServiceOutcome<{ trace: AiRoutingTraceRecord }> {
    const trace = this.repo.findById(tenantId, id);
    if (!trace) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `AI routing trace '${id}' was not found.`,
      };
    }
    return { ok: true, status: 200, data: { trace } };
  }

  public createRoute(
    tenantId: string,
    actorId: string,
    rawInput: unknown,
  ): ServiceOutcome<{
    replayed: boolean;
    trace: AiRoutingTraceRecord;
    event: CloudEventEnvelope<AiRouterEventPayload>;
  }> {
    const startedMs = Date.now();
    const startedHrMs = performance.now();
    const rateCheck = this.limiter.consume(tenantId, 1);
    if (!rateCheck.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Tenant rate limit exceeded for AI router.",
        retryAfterSec: rateCheck.retryAfterSec,
      };
    }

    const parsed = CreateAiRouteSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid AI routing request payload.",
        details: parsed.error.issues,
      };
    }

    const input = parsed.data;
    const dlp = redactPromptDlp(input.prompt);

    const storedPayload: StoredAiRoutePayload = {
      schemaVersion: input.schemaVersion,
      redactedPrompt: dlp.redactedPrompt,
      priority: input.priority,
      maxLatencyMs: input.maxLatencyMs,
      ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
      ...(input.byokProvider !== undefined ? { byokProvider: input.byokProvider } : {}),
      dlpRedact: input.dlpRedact,
      simulatePoolDegraded: input.simulatePoolDegraded === true,
    };

    const payloadHash = sha256Hex(canonicalJson(storedPayload));

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash === payloadHash) {
        const event = buildCloudEvent<AiRouterEventPayload>(
          F10_EVENT_TYPE,
          F10_API_BASE,
          tenantId,
          {
            featureId: F10_FEATURE_ID,
            action: "replayed",
            traceId: existing.id,
            actorId,
            selectedModel: existing.selectedModel,
            status: existing.status,
            dlpRedactions: existing.dlpRedactions,
            degradedFallbackUsed: existing.degradedFallbackUsed,
            auditChecksum: existing.auditChecksum,
          },
        );
        return { ok: true, status: 200, data: { replayed: true, trace: existing, event } };
      }
      return {
        ok: false,
        status: 409,
        code: "IDEMPOTENCY_CONFLICT",
        error: `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
      };
    }

    let degradedFallbackUsed = false;
    if (input.simulatePoolDegraded === true) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
    } else if (!this.breaker.allowRequest()) {
      degradedFallbackUsed = true;
    } else {
      this.breaker.recordSuccess();
    }

    const circuitState = this.breaker.getState();
    const dlpBlocked = !input.dlpRedact && dlp.hadSensitiveData;
    const modelSpec = selectParetoModel({
      priority: input.priority,
      maxLatencyMs: input.maxLatencyMs,
      degraded: degradedFallbackUsed,
      maxCostUsd: input.maxCostUsd,
      byokProvider: input.byokProvider,
    });

    const status: AiRouteStatus = dlpBlocked
      ? "blocked_dlp"
      : degradedFallbackUsed
        ? "degraded_fallback"
        : "routed";

    const providerError: Ses2ErrorEnvelope | undefined = degradedFallbackUsed
      ? buildSes2ErrorEnvelope(
          "OWN04_PROVIDER_UNAVAILABLE",
          "Upstream AI provider pool unavailable; routed to local-fallback.",
          { retryable: true, degradedFallbackUsed: true },
        )
      : undefined;

    const routerOverheadMs = Number((performance.now() - startedHrMs).toFixed(3));

    const storedResult: StoredAiRouteResult = {
      selectedModel: modelSpec.tier,
      estimatedCostPer1kUsd: modelSpec.estimatedCostPer1kUsd,
      estimatedLatencyMs: modelSpec.estimatedLatencyMs,
      qualityScore: modelSpec.qualityScore,
      dlpRedactions: dlp.totalRedactions,
      dlpCategories: dlp.countsByCategory,
      dlpBlocked,
      degradedFallbackUsed,
      circuitState,
      routerOverheadMs,
      ...(providerError !== undefined ? { providerError } : {}),
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const nowIso = new Date().toISOString();
    const trace = this.repo.insert({
      id: `rt_${randomUUID()}`,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      selectedModel: modelSpec.tier,
      dlpRedactions: dlp.totalRedactions,
      status,
      payload: storedPayload,
      result: storedResult,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F10_FEATURE_ID,
      operation: "route_create",
      units: Math.max(1, Math.ceil(dlp.redactedPrompt.length / 100)),
      latencyMs: Math.max(0, Date.now() - startedMs),
    });

    this.spanBuffer.record({
      featureId: F10_FEATURE_ID,
      tenantId,
      operation: "route_create",
      durationMs: routerOverheadMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        selectedModel: modelSpec.tier,
        dlpRedactions: dlp.totalRedactions,
        degradedFallbackUsed,
        schemaVersion: input.schemaVersion,
      },
    });

    const event = buildCloudEvent<AiRouterEventPayload>(
      F10_EVENT_TYPE,
      F10_API_BASE,
      tenantId,
      {
        featureId: F10_FEATURE_ID,
        action: "created",
        traceId: trace.id,
        actorId,
        selectedModel: trace.selectedModel,
        status: trace.status,
        dlpRedactions: trace.dlpRedactions,
        degradedFallbackUsed: trace.degradedFallbackUsed,
        auditChecksum: trace.auditChecksum,
      },
    );

    return { ok: true, status: 201, data: { replayed: false, trace, event } };
  }

  public createChatCompletion(
    tenantId: string,
    actorId: string,
    rawBody: unknown,
  ): ServiceOutcome<OpenAiChatCompletionResponse> {
    const startedMs = Date.now();
    const startedHrMs = performance.now();
    const rateCheck = this.limiter.consume(tenantId, 1);
    if (!rateCheck.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Tenant rate limit exceeded for AI router.",
        retryAfterSec: rateCheck.retryAfterSec,
      };
    }

    const parsed = OpenAiChatCompletionsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid OpenAI chat completions payload.",
        details: parsed.error.issues,
      };
    }

    const input = parsed.data;
    const aggregatedCounts = emptyDlpCounts();
    let totalRedactions = 0;

    const redactedTurns = input.messages.map((msg) => {
      const scan = redactPromptDlp(msg.content);
      totalRedactions += scan.totalRedactions;
      aggregatedCounts.email += scan.countsByCategory.email;
      aggregatedCounts.api_key += scan.countsByCategory.api_key;
      aggregatedCounts.credit_card += scan.countsByCategory.credit_card;
      aggregatedCounts.ssn += scan.countsByCategory.ssn;
      aggregatedCounts.jwt += scan.countsByCategory.jwt;
      aggregatedCounts.private_key += scan.countsByCategory.private_key;
      return { role: msg.role, content: scan.redactedPrompt };
    });

    const combinedRedactedPrompt = redactedTurns
      .map((turn) => `[${turn.role}] ${turn.content}`)
      .join("\n");

    const idempotencyKey = input.idempotency_key ?? `chat_${randomUUID()}`;
    const storedPayload: StoredAiRoutePayload = {
      schemaVersion: "contracts.ai.router.openai.v1",
      redactedPrompt: combinedRedactedPrompt,
      priority: input.priority,
      maxLatencyMs: input.max_latency_ms,
      ...(input.max_cost_usd !== undefined ? { maxCostUsd: input.max_cost_usd } : {}),
      ...(input.byok_provider !== undefined ? { byokProvider: input.byok_provider } : {}),
      dlpRedact: input.dlp_redact,
      simulatePoolDegraded: input.simulate_pool_degraded === true,
    };

    const payloadHash = sha256Hex(canonicalJson(storedPayload));
    const existing = this.repo.findByIdempotencyKey(tenantId, idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: `Idempotency key '${idempotencyKey}' was already used with a different payload.`,
        };
      }
      const replayedContent = existing.result.dlpBlocked
        ? "Request blocked by R38 DLP guardrail policy: sensitive data detected with dlp_redact=false."
        : `[${existing.selectedModel}] Replayed safe completion for ${redactedTurns.length} sanitized turn(s).`;
      const promptTokens = Math.max(1, Math.ceil(existing.payload.redactedPrompt.length / 4));
      const completionTokens = Math.max(1, Math.ceil(replayedContent.length / 4));
      return {
        ok: true,
        status: 200,
        data: {
          id: `chatcmpl-${existing.id}`,
          object: "chat.completion",
          created: Math.floor(Date.parse(existing.createdAt) / 1000),
          model: existing.selectedModel,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: replayedContent },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
          x_r38: {
            traceId: existing.id,
            dlpRedactions: existing.dlpRedactions,
            routerOverheadMs: existing.result.routerOverheadMs ?? 0,
            degradedFallbackUsed: existing.degradedFallbackUsed,
            auditChecksum: existing.auditChecksum,
            ...(existing.result.providerError !== undefined
              ? { providerError: existing.result.providerError }
              : {}),
          },
        },
      };
    }

    let degradedFallbackUsed = false;
    if (input.simulate_pool_degraded === true) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
    } else if (!this.breaker.allowRequest()) {
      degradedFallbackUsed = true;
    } else {
      this.breaker.recordSuccess();
    }

    const circuitState = this.breaker.getState();
    const hadSensitiveData = totalRedactions > 0;
    const dlpBlocked = !input.dlp_redact && hadSensitiveData;

    const modelSpec = selectParetoModel({
      priority: input.priority,
      maxLatencyMs: input.max_latency_ms,
      degraded: degradedFallbackUsed,
      maxCostUsd: input.max_cost_usd,
      byokProvider: input.byok_provider,
    });

    const status: AiRouteStatus = dlpBlocked
      ? "blocked_dlp"
      : degradedFallbackUsed
        ? "degraded_fallback"
        : "routed";

    const providerError: Ses2ErrorEnvelope | undefined = degradedFallbackUsed
      ? buildSes2ErrorEnvelope(
          "OWN04_PROVIDER_UNAVAILABLE",
          "Upstream AI provider pool unavailable; routed to local-fallback.",
          { retryable: true, degradedFallbackUsed: true },
        )
      : undefined;

    const routerOverheadMs = Number((performance.now() - startedHrMs).toFixed(3));

    const storedResult: StoredAiRouteResult = {
      selectedModel: modelSpec.tier,
      estimatedCostPer1kUsd: modelSpec.estimatedCostPer1kUsd,
      estimatedLatencyMs: modelSpec.estimatedLatencyMs,
      qualityScore: modelSpec.qualityScore,
      dlpRedactions: totalRedactions,
      dlpCategories: aggregatedCounts,
      dlpBlocked,
      degradedFallbackUsed,
      circuitState,
      routerOverheadMs,
      ...(providerError !== undefined ? { providerError } : {}),
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      idempotencyKey,
      payloadHash,
      status,
    );

    const nowIso = new Date().toISOString();
    const trace = this.repo.insert({
      id: `rt_${randomUUID()}`,
      tenantId,
      idempotencyKey,
      payloadHash,
      selectedModel: modelSpec.tier,
      dlpRedactions: totalRedactions,
      status,
      payload: storedPayload,
      result: storedResult,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const assistantContent = dlpBlocked
      ? "Request blocked by R38 DLP guardrail policy: sensitive data detected with dlp_redact=false."
      : `[${modelSpec.tier}] Completed ${redactedTurns.length} sanitized turn(s) for actor ${actorId}.`;

    const promptTokens = Math.max(1, Math.ceil(combinedRedactedPrompt.length / 4));
    const completionTokens = Math.max(1, Math.ceil(assistantContent.length / 4));
    const totalTokens = promptTokens + completionTokens;

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F10_FEATURE_ID,
      operation: "chat_completion",
      units: Math.max(1, Math.ceil(totalTokens / 25)),
      latencyMs: Math.max(0, Date.now() - startedMs),
    });

    this.spanBuffer.record({
      featureId: F10_FEATURE_ID,
      tenantId,
      operation: "llm.chat.completions",
      durationMs: routerOverheadMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        requestedModel: input.model,
        selectedModel: modelSpec.tier,
        messageCount: redactedTurns.length,
        dlpRedactions: totalRedactions,
        degradedFallbackUsed,
        promptTokens,
        completionTokens,
      },
    });

    return {
      ok: true,
      status: 200,
      data: {
        id: `chatcmpl-${trace.id}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: modelSpec.tier,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: assistantContent,
            },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: totalTokens,
        },
        x_r38: {
          traceId: trace.id,
          dlpRedactions: totalRedactions,
          routerOverheadMs,
          degradedFallbackUsed,
          auditChecksum: trace.auditChecksum,
          ...(providerError !== undefined ? { providerError } : {}),
        },
      },
    };
  }

  public updateRoute(
    tenantId: string,
    actorId: string,
    id: string,
    rawInput: unknown,
  ): ServiceOutcome<{
    trace: AiRoutingTraceRecord;
    event: CloudEventEnvelope<AiRouterEventPayload>;
  }> {
    const startedMs = Date.now();
    const rateCheck = this.limiter.consume(tenantId, 1);
    if (!rateCheck.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Tenant rate limit exceeded for AI router.",
        retryAfterSec: rateCheck.retryAfterSec,
      };
    }

    const parsed = UpdateAiRouteSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid AI routing update payload.",
        details: parsed.error.issues,
      };
    }

    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `AI routing trace '${id}' was not found.`,
      };
    }

    if (existing.version !== parsed.data.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Version conflict: expected ${parsed.data.expectedVersion}, current is ${existing.version}.`,
      };
    }

    const sanitizedNotes =
      parsed.data.notes !== undefined
        ? redactPromptDlp(parsed.data.notes).redactedPrompt
        : existing.result.notes;

    const nextResult: StoredAiRouteResult = {
      ...existing.result,
      ...(sanitizedNotes !== undefined ? { notes: sanitizedNotes } : {}),
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotencyKey,
      existing.payloadHash,
      parsed.data.status,
    );

    const outcome = this.repo.updateWithOptimisticLock({
      id,
      tenantId,
      expectedVersion: parsed.data.expectedVersion,
      status: parsed.data.status,
      result: nextResult,
      prevChecksum,
      auditChecksum,
      updatedAt: new Date().toISOString(),
    });

    if (!outcome.updated) {
      if (outcome.reason === "not_found") {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          error: `AI routing trace '${id}' was not found.`,
        };
      }
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Version conflict: expected ${parsed.data.expectedVersion}, current is ${outcome.currentVersion}.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F10_FEATURE_ID,
      operation: "route_update",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedMs),
    });

    const event = buildCloudEvent<AiRouterEventPayload>(
      F10_EVENT_TYPE,
      F10_API_BASE,
      tenantId,
      {
        featureId: F10_FEATURE_ID,
        action: "updated",
        traceId: outcome.record.id,
        actorId,
        selectedModel: outcome.record.selectedModel,
        status: outcome.record.status,
        dlpRedactions: outcome.record.dlpRedactions,
        degradedFallbackUsed: outcome.record.degradedFallbackUsed,
        auditChecksum: outcome.record.auditChecksum,
      },
    );

    return { ok: true, status: 200, data: { trace: outcome.record, event } };
  }

  public deleteRoute(
    tenantId: string,
    actorId: string,
    id: string,
  ): ServiceOutcome<{
    deleted: true;
    id: string;
    event: CloudEventEnvelope<AiRouterEventPayload>;
  }> {
    const startedMs = Date.now();
    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `AI routing trace '${id}' was not found.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F10_FEATURE_ID,
      operation: "route_delete",
      units: 1,
      latencyMs: Math.max(0, Date.now() - startedMs),
    });

    const event = buildCloudEvent<AiRouterEventPayload>(
      F10_EVENT_TYPE,
      F10_API_BASE,
      tenantId,
      {
        featureId: F10_FEATURE_ID,
        action: "deleted",
        traceId: id,
        actorId,
      },
    );

    return { ok: true, status: 200, data: { deleted: true, id, event } };
  }
}
