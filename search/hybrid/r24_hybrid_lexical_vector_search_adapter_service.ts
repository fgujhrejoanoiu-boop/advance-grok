import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
} from "../../server/prod/batch3-runtime.ts";
import { HybridSearchRepository } from "./r24_hybrid_lexical_vector_search_adapter_adapter.ts";
import {
  CreateHybridSearchSchema,
  F14_API_BASE,
  F14_ALIAS_BASE,
  F14_EVENT_TYPE,
  F14_FEATURE_ID,
  UpdateHybridSearchSchema,
  type CreateHybridSearchInput,
  type HybridSearchHit,
  type HybridSearchRecord,
  type HybridSearchResult,
  type HybridSearchStatus,
  type SearchDocInput,
} from "./r24_hybrid_lexical_vector_search_adapter_schema.ts";

export {
  buildCloudEvent,
  computeAuditChecksum,
  recordImmutableUsage,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
};

const RRF_K = 60;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

function roundScore(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function tokenizeText(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

export interface LexicalScoreEntry {
  score: number;
  matchedTerms: string[];
}

export function computeBm25LexicalScores(
  queryText: string,
  documents: readonly SearchDocInput[],
): Map<string, LexicalScoreEntry> {
  const queryTerms = Array.from(new Set(tokenizeText(queryText)));
  const results = new Map<string, LexicalScoreEntry>();

  if (documents.length === 0) {
    return results;
  }

  const docTokenLists = documents.map((doc) => ({
    docId: doc.docId,
    tokens: tokenizeText(doc.text),
  }));

  const totalTokens = docTokenLists.reduce((sum, item) => sum + item.tokens.length, 0);
  const avgDocLength = Math.max(1, totalTokens / docTokenLists.length);
  const corpusSize = docTokenLists.length;

  const docFreq = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const item of docTokenLists) {
      if (item.tokens.includes(term)) {
        df += 1;
      }
    }
    docFreq.set(term, df);
  }

  for (const item of docTokenLists) {
    const termCounts = new Map<string, number>();
    for (const token of item.tokens) {
      termCounts.set(token, (termCounts.get(token) ?? 0) + 1);
    }

    let score = 0;
    const matchedTerms: string[] = [];
    const docLength = item.tokens.length;

    for (const term of queryTerms) {
      const tf = termCounts.get(term) ?? 0;
      if (tf <= 0) continue;
      matchedTerms.push(term);
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (corpusSize - df + 0.5) / (df + 0.5));
      const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLength / avgDocLength));
      score += idf * ((tf * (BM25_K1 + 1)) / denom);
    }

    results.set(item.docId, {
      score: roundScore(score),
      matchedTerms,
    });
  }

  return results;
}

export function computeCosineSimilarity(
  a: readonly number[],
  b: readonly number[],
): number | null {
  if (a.length < 2 || a.length !== b.length) {
    return null;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i];
    const bv = b[i];
    if (av === undefined || bv === undefined || !Number.isFinite(av) || !Number.isFinite(bv)) {
      return null;
    }
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }

  if (normA <= 0 || normB <= 0) {
    return null;
  }

  return roundScore(dot / (Math.sqrt(normA) * Math.sqrt(normB)));
}

export function executeHybridRrfSearch(
  input: CreateHybridSearchInput,
  degradedOptions: { degraded: boolean; reason: string | null },
): HybridSearchResult {
  const lexicalMap = computeBm25LexicalScores(input.queryText, input.documents);

  const lexicalOrder = [...input.documents].sort((a, b) => {
    const sa = lexicalMap.get(a.docId)?.score ?? 0;
    const sb = lexicalMap.get(b.docId)?.score ?? 0;
    if (sb !== sa) return sb - sa;
    return a.docId.localeCompare(b.docId);
  });

  const lexicalRankMap = new Map<string, number>();
  lexicalOrder.forEach((doc, idx) => {
    lexicalRankMap.set(doc.docId, idx + 1);
  });

  const vectorScoreMap = new Map<string, number | null>();
  const vectorCandidates: Array<{ docId: string; score: number }> = [];

  if (!degradedOptions.degraded && input.queryEmbedding) {
    for (const doc of input.documents) {
      if (doc.embedding) {
        const sim = computeCosineSimilarity(input.queryEmbedding, doc.embedding);
        vectorScoreMap.set(doc.docId, sim);
        if (sim !== null) {
          vectorCandidates.push({ docId: doc.docId, score: sim });
        }
      } else {
        vectorScoreMap.set(doc.docId, null);
      }
    }
  } else {
    for (const doc of input.documents) {
      vectorScoreMap.set(doc.docId, null);
    }
  }

  vectorCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.docId.localeCompare(b.docId);
  });

  const vectorRankMap = new Map<string, number>();
  vectorCandidates.forEach((entry, idx) => {
    vectorRankMap.set(entry.docId, idx + 1);
  });

  const useVector = !degradedOptions.degraded && vectorCandidates.length > 0;
  const effectiveLexicalWeight = useVector ? roundScore(input.lexicalWeight) : 1;
  const effectiveVectorWeight = useVector ? roundScore(1 - input.lexicalWeight) : 0;

  const scoredHits: HybridSearchHit[] = input.documents.map((doc) => {
    const lexicalEntry = lexicalMap.get(doc.docId) ?? { score: 0, matchedTerms: [] };
    const lexicalRank = lexicalRankMap.get(doc.docId) ?? input.documents.length;
    const vectorScore = useVector ? (vectorScoreMap.get(doc.docId) ?? null) : null;
    const vectorRank = useVector ? (vectorRankMap.get(doc.docId) ?? null) : null;

    const lexicalRrf = effectiveLexicalWeight * (1 / (RRF_K + lexicalRank));
    const vectorRrf =
      useVector && vectorRank !== null ? effectiveVectorWeight * (1 / (RRF_K + vectorRank)) : 0;

    return {
      docId: doc.docId,
      rank: 0,
      fusedScore: roundScore(lexicalRrf + vectorRrf),
      lexicalScore: lexicalEntry.score,
      vectorScore,
      lexicalRank,
      vectorRank,
      matchedTerms: lexicalEntry.matchedTerms,
    };
  });

  scoredHits.sort((a, b) => {
    if (b.fusedScore !== a.fusedScore) return b.fusedScore - a.fusedScore;
    if (b.lexicalScore !== a.lexicalScore) return b.lexicalScore - a.lexicalScore;
    return a.docId.localeCompare(b.docId);
  });

  const topHits = scoredHits.slice(0, input.topK).map((hit, idx) => ({
    ...hit,
    rank: idx + 1,
  }));

  return {
    indexName: input.indexName,
    mode: degradedOptions.degraded ? "lexical_only_fallback" : "hybrid_rrf",
    degradedFallbackUsed: degradedOptions.degraded,
    fallbackReason: degradedOptions.degraded ? degradedOptions.reason : null,
    lexicalWeight: effectiveLexicalWeight,
    vectorWeight: effectiveVectorWeight,
    totalCandidates: input.documents.length,
    returnedCount: topHits.length,
    hits: topHits,
  };
}

export interface HybridSearchCloudEventData {
  recordId: string;
  indexName: string;
  status: HybridSearchStatus;
  degradedFallbackUsed: boolean;
  returnedCount: number;
  auditChecksum: string;
}

export type ServiceErrorOutcome = {
  ok: false;
  status: 400 | 404 | 409 | 429;
  code: string;
  error: string;
  retryAfterSec?: number;
  currentVersion?: number;
  details?: unknown;
};

export type CreateSearchOutcome =
  | {
      ok: true;
      status: 200 | 201;
      replayed: boolean;
      record: HybridSearchRecord;
      event: CloudEventEnvelope<HybridSearchCloudEventData>;
    }
  | ServiceErrorOutcome;

export type ListSearchOutcome =
  | {
      ok: true;
      status: 200;
      items: HybridSearchRecord[];
    }
  | ServiceErrorOutcome;

export type GetSearchOutcome =
  | {
      ok: true;
      status: 200;
      record: HybridSearchRecord;
    }
  | ServiceErrorOutcome;

export type UpdateSearchOutcome =
  | {
      ok: true;
      status: 200;
      record: HybridSearchRecord;
      event: CloudEventEnvelope<HybridSearchCloudEventData>;
    }
  | ServiceErrorOutcome;

export type DeleteSearchOutcome =
  | {
      ok: true;
      status: 200;
      deleted: true;
      id: string;
    }
  | ServiceErrorOutcome;

export interface HybridSearchServiceDeps {
  db: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}

export class HybridSearchAdapterService {
  private readonly db: DatabaseSync;
  private readonly repo: HybridSearchRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;

  constructor(deps: HybridSearchServiceDeps) {
    this.db = deps.db;
    this.repo = new HybridSearchRepository(deps.db);
    this.breaker = deps.breaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.limiter = deps.limiter ?? new TenantTokenBucketLimiter(30, 10);
  }

  public health(): {
    featureId: string;
    status: "ok" | "degraded";
    circuitState: "closed" | "open" | "half-open";
    apiBase: string;
    aliasBase: string;
  } {
    const circuitState = this.breaker.getState();
    return {
      featureId: F14_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "ok",
      circuitState,
      apiBase: F14_API_BASE,
      aliasBase: F14_ALIAS_BASE,
    };
  }

  private checkRateLimit(tenantId: string): ServiceErrorOutcome | null {
    const verdict = this.limiter.consume(tenantId, 1);
    if (!verdict.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Tenant rate limit exceeded for hybrid lexical-vector search adapter.",
        retryAfterSec: verdict.retryAfterSec,
      };
    }
    return null;
  }

  public createSearch(tenantId: string, rawBody: unknown): CreateSearchOutcome {
    const startedAt = Date.now();
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const parsed = CreateHybridSearchSchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid hybrid search request payload.",
        details: parsed.error.issues,
      };
    }

    const input = parsed.data;
    const payloadHash = sha256Hex(canonicalJson(input));

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        };
      }
      const replayEvent = buildCloudEvent<HybridSearchCloudEventData>(
        F14_EVENT_TYPE,
        F14_API_BASE,
        tenantId,
        {
          recordId: existing.id,
          indexName: existing.indexName,
          status: existing.status,
          degradedFallbackUsed: existing.degradedFallbackUsed,
          returnedCount: existing.result.returnedCount,
          auditChecksum: existing.auditChecksum,
        },
      );
      return {
        ok: true,
        status: 200,
        replayed: true,
        record: existing,
        event: replayEvent,
      };
    }

    let degraded = false;
    let fallbackReason: string | null = null;

    if (input.simulatePoolDegraded) {
      this.breaker.recordFailure();
      degraded = true;
      fallbackReason = "Vector search pool degraded; fell back to lexical-only BM25 ranking.";
    } else if (!this.breaker.allowRequest()) {
      degraded = true;
      fallbackReason = "Vector search circuit breaker open; fell back to lexical-only BM25 ranking.";
    } else {
      this.breaker.recordSuccess();
    }

    const result = executeHybridRrfSearch(input, { degraded, reason: fallbackReason });
    const status: HybridSearchStatus = result.degradedFallbackUsed
      ? "degraded_fallback"
      : "completed";

    const queryHash = sha256Hex(
      canonicalJson({
        indexName: input.indexName,
        queryText: input.queryText,
        queryEmbedding: input.queryEmbedding ?? null,
        topK: input.topK,
        lexicalWeight: input.lexicalWeight,
      }),
    );

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const nowIso = new Date().toISOString();
    const record = this.repo.insert({
      id: `hsr_${randomUUID()}`,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      indexName: input.indexName,
      queryHash,
      topK: input.topK,
      status,
      payload: input,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: result.degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F14_FEATURE_ID,
      operation: result.degradedFallbackUsed
        ? "hybrid_search.execute_fallback"
        : "hybrid_search.execute",
      units: Math.max(1, input.documents.length),
      latencyMs: Date.now() - startedAt,
    });

    const event = buildCloudEvent<HybridSearchCloudEventData>(
      F14_EVENT_TYPE,
      F14_API_BASE,
      tenantId,
      {
        recordId: record.id,
        indexName: record.indexName,
        status: record.status,
        degradedFallbackUsed: record.degradedFallbackUsed,
        returnedCount: record.result.returnedCount,
        auditChecksum: record.auditChecksum,
      },
    );

    return {
      ok: true,
      status: 201,
      replayed: false,
      record,
      event,
    };
  }

  public listSearches(
    tenantId: string,
    limit = 50,
    indexName?: string,
  ): ListSearchOutcome {
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const items = this.repo.listByTenant(tenantId, limit, indexName);
    return {
      ok: true,
      status: 200,
      items,
    };
  }

  public getSearch(tenantId: string, id: string): GetSearchOutcome {
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const record = this.repo.findById(tenantId, id);
    if (!record) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `Hybrid search record '${id}' not found.`,
      };
    }

    return {
      ok: true,
      status: 200,
      record,
    };
  }

  public updateSearch(
    tenantId: string,
    id: string,
    rawBody: unknown,
  ): UpdateSearchOutcome {
    const startedAt = Date.now();
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const parsed = UpdateHybridSearchSchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid hybrid search update payload.",
        details: parsed.error.issues,
      };
    }

    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `Hybrid search record '${id}' not found.`,
      };
    }

    const updatedResult: HybridSearchResult =
      parsed.data.notes !== undefined
        ? { ...existing.result, notes: parsed.data.notes }
        : existing.result;

    const prevChecksum = existing.auditChecksum;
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
      result: updatedResult,
      prevChecksum,
      auditChecksum,
      updatedAt: new Date().toISOString(),
    });

    if (!outcome.ok) {
      if (outcome.reason === "version_conflict") {
        return {
          ok: false,
          status: 409,
          code: "OPTIMISTIC_LOCK_CONFLICT",
          error: `Version conflict updating '${id}': expected ${parsed.data.expectedVersion}, current is ${outcome.currentVersion}.`,
          currentVersion: outcome.currentVersion,
        };
      }
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `Hybrid search record '${id}' not found.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F14_FEATURE_ID,
      operation: "hybrid_search.update",
      units: 1,
      latencyMs: Date.now() - startedAt,
    });

    const event = buildCloudEvent<HybridSearchCloudEventData>(
      F14_EVENT_TYPE,
      F14_API_BASE,
      tenantId,
      {
        recordId: outcome.record.id,
        indexName: outcome.record.indexName,
        status: outcome.record.status,
        degradedFallbackUsed: outcome.record.degradedFallbackUsed,
        returnedCount: outcome.record.result.returnedCount,
        auditChecksum: outcome.record.auditChecksum,
      },
    );

    return {
      ok: true,
      status: 200,
      record: outcome.record,
      event,
    };
  }

  public deleteSearch(tenantId: string, id: string): DeleteSearchOutcome {
    const startedAt = Date.now();
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `Hybrid search record '${id}' not found.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F14_FEATURE_ID,
      operation: "hybrid_search.delete",
      units: 1,
      latencyMs: Date.now() - startedAt,
    });

    return {
      ok: true,
      status: 200,
      deleted: true,
      id,
    };
  }
}
