import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch6FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch6-runtime.ts";
import {
  LightRagGraphRepository,
  type ListEntitiesResult,
  type OptimisticUpdateOutcome,
} from "./r42_lightrag_multi_hop_context_enrichment_adapter.ts";
import {
  F28_CONTRACT,
  F28_EVENT_TYPE,
  F28_FEATURE_ID,
  F28_FLAG_TWO_HOP,
  type CreateGraphEntityInput,
  type EnrichedContextMatch,
  type EnrichedHopStep,
  type GraphEntityRecord,
  type GraphQueryInput,
  type MultiHopQueryResult,
  type UpdateGraphEntityInput,
} from "./r42_lightrag_multi_hop_context_enrichment_schema.ts";

const HOP_DECAY_FACTOR = 0.65;

function tokenize(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
  return new Set(tokens);
}

function lexicalOverlapScore(queryTokens: Set<string>, entity: GraphEntityRecord): number {
  if (queryTokens.size === 0) return 0;
  const nameTokens = tokenize(entity.entityName);
  const summaryTokens = tokenize(entity.summary);
  let matched = 0;
  let bonus = 0;
  for (const token of queryTokens) {
    if (nameTokens.has(token)) {
      matched += 1;
      bonus += 0.5;
    } else if (summaryTokens.has(token)) {
      matched += 1;
    }
  }
  if (matched === 0) return 0;
  return Number((matched / queryTokens.size + bonus).toFixed(6));
}

export interface IngestEntityOutcome {
  ok: true;
  replayed: boolean;
  record: GraphEntityRecord;
  event: CloudEventEnvelope<Record<string, unknown>>;
  fallbackEnvelope?: Ses2ErrorEnvelope;
}

export interface IngestConflictOutcome {
  ok: false;
  code: "IDEMPOTENCY_CONFLICT";
  error: string;
}

export interface AuditVerifyResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  latestChecksum: string;
}

interface AdjacencyNeighbor {
  targetName: string;
  relationType: string;
  weight: number;
  direction: "outbound" | "inbound";
}

interface BfsState {
  entityName: string;
  hop: number;
  score: number;
  path: string[];
  hops: EnrichedHopStep[];
}

export class LightRagMultiHopService {
  private readonly db: DatabaseSync;
  private readonly repo: LightRagGraphRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly flagOverrides: Record<string, boolean> | undefined;

  constructor(options: {
    db: DatabaseSync;
    rateLimitCapacity?: number;
    flagOverrides?: Record<string, boolean>;
  }) {
    this.db = options.db;
    this.repo = new LightRagGraphRepository(options.db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.spanBuffer = new OtelSpanRingBuffer(1_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options.rateLimitCapacity ?? 60, 20);
    this.flagOverrides = options.flagOverrides;
  }

  public consumeRateLimit(tenantId: string): { allowed: boolean; retryAfterSec: number } {
    return this.rateLimiter.consume(tenantId, 1);
  }

  public getHealth(tenantId: string): Record<string, unknown> {
    const twoHopEnabled = evaluateBatch6FeatureFlag(F28_FLAG_TWO_HOP, this.flagOverrides);
    return {
      featureId: F28_FEATURE_ID,
      contract: F28_CONTRACT,
      status: this.circuitBreaker.getState() === "open" ? "degraded" : "ok",
      circuitState: this.circuitBreaker.getState(),
      tenantId,
      flags: {
        [F28_FLAG_TWO_HOP]: twoHopEnabled,
      },
      otelRingSize: this.spanBuffer.size(),
      otelRingCapacity: this.spanBuffer.maxCapacity(),
      slaP95Ms: 200,
    };
  }

  public ingestEntity(
    tenantId: string,
    input: CreateGraphEntityInput,
  ): IngestEntityOutcome | IngestConflictOutcome {
    const startMs = performance.now();
    const payloadHash = sha256Hex(canonicalJson(input));

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency key was already used with a different payload.",
        };
      }
      const event = buildCloudEvent(F28_EVENT_TYPE, `r15-f28/${tenantId}`, tenantId, {
        entityId: existing.id,
        entityName: existing.entityName,
        namespace: existing.namespace,
        replayed: true,
      });
      return { ok: true, replayed: true, record: existing, event };
    }

    let degradedFallbackUsed = false;
    let fallbackEnvelope: Ses2ErrorEnvelope | undefined;

    if (input.simulateGraphDegraded || !this.circuitBreaker.allowRequest()) {
      degradedFallbackUsed = true;
      if (input.simulateGraphDegraded) {
        this.circuitBreaker.recordFailure();
      }
      fallbackEnvelope = buildSes2ErrorEnvelope(
        "OWN08",
        "External graph enrichment provider unavailable; persisted entity locally in SQLite degraded mode.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const id = `ent_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const status = degradedFallbackUsed ? "stale" : "indexed";
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const resultSummary = {
      entityId: id,
      entityName: input.entityName,
      namespace: input.namespace,
      edgeCount: input.edges.length,
      degradedFallbackUsed,
    };

    const record = this.repo.insertWithEdges({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      namespace: input.namespace,
      entityName: input.entityName,
      entityType: input.entityType,
      summary: input.summary,
      status,
      payloadJson: canonicalJson(input),
      resultJson: JSON.stringify(resultSummary),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      edges: input.edges,
      nowIso,
    });

    const latencyMs = Math.max(0, Number((performance.now() - startMs).toFixed(3)));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F28_FEATURE_ID,
      operation: "entity_ingest",
      units: 1 + input.edges.length,
      latencyMs,
    });

    this.spanBuffer.record({
      featureId: F28_FEATURE_ID,
      tenantId,
      operation: "ingestEntity",
      durationMs: latencyMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        namespace: input.namespace,
        edgeCount: input.edges.length,
        degradedFallbackUsed,
      },
    });

    const event = buildCloudEvent(F28_EVENT_TYPE, `r15-f28/${tenantId}`, tenantId, {
      entityId: record.id,
      entityName: record.entityName,
      namespace: record.namespace,
      edgeCount: record.edges.length,
      degradedFallbackUsed,
      auditChecksum: record.auditChecksum,
    });

    return {
      ok: true,
      replayed: false,
      record,
      event,
      fallbackEnvelope,
    };
  }

  public queryMultiHopContext(tenantId: string, input: GraphQueryInput): MultiHopQueryResult {
    const startMs = performance.now();
    const twoHopEnabled = evaluateBatch6FeatureFlag(F28_FLAG_TWO_HOP, this.flagOverrides);
    const effectiveMaxHops = twoHopEnabled ? input.maxHops : 1;

    const entities = this.repo.listByNamespace(tenantId, input.namespace);
    const entityByName = new Map<string, GraphEntityRecord>();
    const entityById = new Map<string, GraphEntityRecord>();

    for (const entity of entities) {
      entityByName.set(entity.entityName, entity);
      entityById.set(entity.id, entity);
    }

    const adjacency = new Map<string, AdjacencyNeighbor[]>();
    const addAdj = (fromName: string, neighbor: AdjacencyNeighbor): void => {
      const existing = adjacency.get(fromName);
      if (existing) {
        existing.push(neighbor);
      } else {
        adjacency.set(fromName, [neighbor]);
      }
    };

    const tenantEdges = this.repo.listEdgesByTenant(tenantId);
    for (const edge of tenantEdges) {
      const srcEntity = entityById.get(edge.sourceEntityId);
      if (!srcEntity) continue;
      if (srcEntity.namespace !== input.namespace) continue;

      addAdj(srcEntity.entityName, {
        targetName: edge.targetEntityName,
        relationType: edge.relationType,
        weight: edge.weight,
        direction: "outbound",
      });
      addAdj(edge.targetEntityName, {
        targetName: srcEntity.entityName,
        relationType: edge.relationType,
        weight: edge.weight,
        direction: "inbound",
      });
    }

    const queryTokens = tokenize(input.query);
    const seedScores = new Map<string, number>();
    for (const entity of entities) {
      const score = lexicalOverlapScore(queryTokens, entity);
      if (score > 0) {
        seedScores.set(entity.entityName, score);
      }
    }

    const seedEntityNames = Array.from(seedScores.entries())
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([name]) => name);

    const bestMatch = new Map<string, { score: number; minHop: number; path: string[]; hops: EnrichedHopStep[] }>();
    const queue: BfsState[] = [];

    for (const name of seedEntityNames) {
      const score = seedScores.get(name) ?? 0;
      bestMatch.set(name, { score, minHop: 0, path: [name], hops: [] });
      queue.push({
        entityName: name,
        hop: 0,
        score,
        path: [name],
        hops: [],
      });
    }

    let traversedEdgeCount = 0;

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) break;
      if (current.hop >= effectiveMaxHops) continue;

      const neighbors = adjacency.get(current.entityName) ?? [];
      for (const neighbor of neighbors) {
        if (current.path.includes(neighbor.targetName)) continue;
        traversedEdgeCount += 1;

        const nextHop = current.hop + 1;
        const decayedScore = Number(
          (current.score * neighbor.weight * Math.pow(HOP_DECAY_FACTOR, nextHop)).toFixed(6),
        );
        const nextPath = [...current.path, neighbor.targetName];
        const nextHops: EnrichedHopStep[] = [
          ...current.hops,
          {
            fromEntityName: current.entityName,
            toEntityName: neighbor.targetName,
            relationType: neighbor.relationType,
            direction: neighbor.direction,
            weight: neighbor.weight,
            hop: nextHop,
          },
        ];

        const existingBest = bestMatch.get(neighbor.targetName);
        if (
          !existingBest ||
          decayedScore > existingBest.score ||
          (decayedScore === existingBest.score && nextHop < existingBest.minHop)
        ) {
          bestMatch.set(neighbor.targetName, {
            score: decayedScore,
            minHop: nextHop,
            path: nextPath,
            hops: nextHops,
          });
          queue.push({
            entityName: neighbor.targetName,
            hop: nextHop,
            score: decayedScore,
            path: nextPath,
            hops: nextHops,
          });
        }
      }
    }

    const matches: EnrichedContextMatch[] = [];
    for (const [entityName, info] of bestMatch.entries()) {
      const entity = entityByName.get(entityName);
      if (!entity) continue;
      matches.push({
        entityId: entity.id,
        entityName: entity.entityName,
        entityType: entity.entityType,
        namespace: entity.namespace,
        summary: entity.summary,
        score: info.score,
        minHop: info.minHop,
        viaPath: info.path,
        hops: info.hops,
      });
    }

    matches.sort((a, b) => b.score - a.score || a.minHop - b.minHop || (a.entityName < b.entityName ? -1 : 1));
    const topMatches = matches.slice(0, input.topK);

    const latencyMs = Math.max(0, Number((performance.now() - startMs).toFixed(3)));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F28_FEATURE_ID,
      operation: "multi_hop_query",
      units: Math.max(1, topMatches.length),
      latencyMs,
    });

    this.spanBuffer.record({
      featureId: F28_FEATURE_ID,
      tenantId,
      operation: "queryMultiHopContext",
      durationMs: latencyMs,
      status: this.circuitBreaker.getState() === "open" ? "degraded" : "ok",
      attributes: {
        namespace: input.namespace,
        maxHops: effectiveMaxHops,
        seedCount: seedEntityNames.length,
        matchCount: topMatches.length,
        traversedEdgeCount,
      },
    });

    return {
      namespace: input.namespace,
      query: input.query,
      maxHops: effectiveMaxHops,
      topK: input.topK,
      seedEntityNames,
      matches: topMatches,
      traversedEdgeCount,
      latencyMs,
      twoHopEnabled,
      degradedFallbackUsed: this.circuitBreaker.getState() === "open",
    };
  }

  public getEntityById(tenantId: string, id: string): GraphEntityRecord | null {
    return this.repo.findById(tenantId, id);
  }

  public listEntities(
    tenantId: string,
    options?: { cursor?: string | null; limit?: number; namespace?: string | null },
  ): ListEntitiesResult {
    return this.repo.listByTenant(tenantId, options);
  }

  public updateEntity(
    tenantId: string,
    id: string,
    input: UpdateGraphEntityInput,
  ): OptimisticUpdateOutcome {
    const patch: { summary?: string; status?: "indexed" | "stale" | "archived" } = {};
    if (input.summary !== undefined) {
      patch.summary = input.summary;
    }
    if (input.status !== undefined) {
      patch.status = input.status;
    }
    return this.repo.updateWithOptimisticLock(
      tenantId,
      id,
      input.expectedVersion,
      patch,
      new Date().toISOString(),
    );
  }

  public deleteEntity(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  public verifyAuditChain(tenantId: string): AuditVerifyResult {
    const rows = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          latestChecksum: expectedPrev,
        };
      }
      const recomputed = computeAuditChecksum(
        row.prevChecksum,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        row.status,
      );
      if (recomputed !== row.auditChecksum) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          latestChecksum: expectedPrev,
        };
      }
      expectedPrev = row.auditChecksum;
    }
    return {
      valid: true,
      checkedCount: rows.length,
      brokenAtId: null,
      latestChecksum: expectedPrev,
    };
  }
}
