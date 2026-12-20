import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  getTenantUsageTotal,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CircuitState,
  type CloudEventEnvelope,
} from "../../server/prod/batch1-runtime.ts";
import { DomVisionGroundingRepository } from "./dom_vision_hybrid_grounding_adapter.ts";
import {
  F02_API_BASE,
  F02_EVENT_TYPE,
  F02_FEATURE_ID,
  type BoundingBox,
  type CreateGroundingRequest,
  type DomNodeInput,
  type GroundedCandidate,
  type GroundingMode,
  type GroundingRecord,
  type GroundingResult,
  type UpdateGroundingRequest,
  type VisionBoxInput,
} from "./dom_vision_hybrid_grounding_schema.ts";

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function round3(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function tokenize(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9]+/g);
  return matches ? [...new Set(matches)] : [];
}

export function computeBoundingBoxIoU(a: BoundingBox, b: BoundingBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const interArea = interW * interH;
  if (interArea <= 0) {
    return 0;
  }
  const unionArea = a.w * a.h + b.w * b.h - interArea;
  if (unionArea <= 0) {
    return 0;
  }
  return round6(interArea / unionArea);
}

export function computeLexicalScore(query: string, label: string, role: string): number {
  const normalizedQuery = query.trim().toLowerCase();
  const normalizedLabel = label.trim().toLowerCase();
  const normalizedRole = role.trim().toLowerCase();

  const queryTokens = tokenize(normalizedQuery);
  if (queryTokens.length === 0) {
    return 0;
  }

  const labelTokens = new Set(tokenize(normalizedLabel));
  const roleTokens = new Set(tokenize(normalizedRole));
  const combinedTokens = new Set([...labelTokens, ...roleTokens]);

  let matched = 0;
  for (const token of queryTokens) {
    if (combinedTokens.has(token)) {
      matched += 1;
    }
  }

  const recall = matched / queryTokens.length;
  const unionSize = new Set([...queryTokens, ...combinedTokens]).size;
  const jaccard = unionSize > 0 ? matched / unionSize : 0;

  let bonus = 0;
  if (normalizedLabel.length > 0 && normalizedLabel === normalizedQuery) {
    bonus = 0.25;
  } else if (
    normalizedLabel.length > 0 &&
    (normalizedLabel.includes(normalizedQuery) || normalizedQuery.includes(normalizedLabel))
  ) {
    bonus = 0.12;
  }

  const raw = 0.6 * recall + 0.25 * jaccard + bonus;
  return round6(Math.max(0, Math.min(1, raw)));
}

export function scoreGroundingCandidates(
  domNodes: readonly DomNodeInput[],
  visionBoxes: readonly VisionBoxInput[],
  query: string,
  domOnlyFallback: boolean,
): GroundedCandidate[] {
  const mode: GroundingMode = domOnlyFallback ? "dom-only-fallback" : "hybrid";

  const scored: GroundedCandidate[] = domNodes.map((node) => {
    const lexicalScore = computeLexicalScore(query, node.label, node.role);

    let bestBoxId: string | null = null;
    let bestIoU = 0;
    let bestConfidence = 0;
    let bestVisionScore = 0;

    if (!domOnlyFallback && visionBoxes.length > 0) {
      for (const box of visionBoxes) {
        const iou = computeBoundingBoxIoU(node.bbox, box.bbox);
        const weighted = round6(iou * box.confidence);
        const isBetter =
          weighted > bestVisionScore ||
          (weighted === bestVisionScore && iou > bestIoU) ||
          (weighted === bestVisionScore && iou === bestIoU && box.confidence > bestConfidence) ||
          (weighted === bestVisionScore &&
            iou === bestIoU &&
            box.confidence === bestConfidence &&
            bestBoxId !== null &&
            box.boxId < bestBoxId);

        if (iou > 0 && isBetter) {
          bestBoxId = box.boxId;
          bestIoU = iou;
          bestConfidence = box.confidence;
          bestVisionScore = weighted;
        }
      }
    }

    const fusionScore = domOnlyFallback
      ? lexicalScore
      : round6(0.55 * lexicalScore + 0.45 * bestVisionScore);

    return {
      nodeId: node.nodeId,
      role: node.role,
      label: node.label,
      bbox: node.bbox,
      matchedVisionBoxId: bestBoxId,
      iou: bestIoU,
      visionConfidence: bestConfidence,
      lexicalScore,
      fusionScore,
      mode,
    };
  });

  scored.sort((a, b) => {
    if (b.fusionScore !== a.fusionScore) return b.fusionScore - a.fusionScore;
    if (b.lexicalScore !== a.lexicalScore) return b.lexicalScore - a.lexicalScore;
    if (b.iou !== a.iou) return b.iou - a.iou;
    return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
  });

  return scored;
}

export interface GroundingEventData {
  recordId: string;
  actorId: string;
  status: string;
  cacheHit: boolean;
  degradedFallbackUsed: boolean;
  topMatchNodeId: string | null;
  latencyMs: number;
  auditChecksum: string;
}

export type ExecuteGroundingOutcome =
  | { kind: "rate_limited"; retryAfterSec: number }
  | { kind: "idempotency_conflict"; existingId: string }
  | { kind: "replayed"; record: GroundingRecord; event: CloudEventEnvelope<GroundingEventData> }
  | {
      kind: "created";
      record: GroundingRecord;
      event: CloudEventEnvelope<GroundingEventData>;
      usageLedgerId: string;
      totalUsageUnits: number;
    };

export type UpdateGroundingOutcome =
  | { kind: "not_found" }
  | { kind: "conflict"; currentVersion: number }
  | { kind: "updated"; record: GroundingRecord };

export interface GroundingHealthSnapshot {
  featureId: string;
  status: "ok" | "degraded";
  circuitState: CircuitState;
  totalUsageUnits: number;
  checkedAt: string;
}

export interface DomVisionHybridGroundingServiceOptions {
  db: DatabaseSync;
  circuitBreaker?: SlidingWindowCircuitBreaker;
  rateLimiter?: TenantTokenBucketLimiter;
}

export class DomVisionHybridGroundingService {
  private readonly db: DatabaseSync;
  private readonly repo: DomVisionGroundingRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;

  constructor(options: DomVisionHybridGroundingServiceOptions) {
    this.db = options.db;
    this.repo = new DomVisionGroundingRepository(options.db);
    this.circuitBreaker = options.circuitBreaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.rateLimiter = options.rateLimiter ?? new TenantTokenBucketLimiter(30, 10);
  }

  public getHealth(tenantId: string): GroundingHealthSnapshot {
    const circuitState = this.circuitBreaker.getState();
    return {
      featureId: F02_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "ok",
      circuitState,
      totalUsageUnits: getTenantUsageTotal(this.db, tenantId, F02_FEATURE_ID),
      checkedAt: new Date().toISOString(),
    };
  }

  public list(
    tenantId: string,
    limit = 50,
  ): { items: GroundingRecord[]; count: number; totalUsageUnits: number } {
    const items = this.repo.listByTenant(tenantId, limit);
    return {
      items,
      count: items.length,
      totalUsageUnits: getTenantUsageTotal(this.db, tenantId, F02_FEATURE_ID),
    };
  }

  public getById(tenantId: string, id: string): GroundingRecord | null {
    return this.repo.findById(tenantId, id);
  }

  public executeGrounding(
    tenantId: string,
    actorId: string,
    input: CreateGroundingRequest,
  ): ExecuteGroundingOutcome {
    const startedAtNs = process.hrtime.bigint();

    const rateCheck = this.rateLimiter.consume(tenantId, 1);
    if (!rateCheck.allowed) {
      return { kind: "rate_limited", retryAfterSec: rateCheck.retryAfterSec };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const inputHash = sha256Hex(
      canonicalJson({
        pageUrl: input.pageUrl,
        domNodes: input.domNodes,
        visionBoxes: input.visionBoxes,
        query: input.query,
      }),
    );

    const existingByKey = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existingByKey) {
      if (existingByKey.payloadHash !== payloadHash) {
        return { kind: "idempotency_conflict", existingId: existingByKey.id };
      }
      const replayEvent = buildCloudEvent<GroundingEventData>(F02_EVENT_TYPE, F02_API_BASE, tenantId, {
        recordId: existingByKey.id,
        actorId,
        status: existingByKey.status,
        cacheHit: existingByKey.result.cacheHit,
        degradedFallbackUsed: existingByKey.degradedFallbackUsed,
        topMatchNodeId: existingByKey.result.topMatch?.nodeId ?? null,
        latencyMs: existingByKey.result.latencyMs,
        auditChecksum: existingByKey.auditChecksum,
      });
      return { kind: "replayed", record: existingByKey, event: replayEvent };
    }

    let degradedFallbackUsed = false;
    if (input.simulatePoolDegraded === true) {
      this.circuitBreaker.recordFailure();
      degradedFallbackUsed = true;
    } else if (!this.circuitBreaker.allowRequest()) {
      degradedFallbackUsed = true;
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const cachedRecord = !degradedFallbackUsed ? this.repo.findByInputHash(tenantId, inputHash) : null;
    const cacheHit = cachedRecord !== null;

    const candidates = cacheHit
      ? cachedRecord.result.candidates
      : scoreGroundingCandidates(input.domNodes, input.visionBoxes, input.query, degradedFallbackUsed);

    const topMatch = candidates.length > 0 ? candidates[0] : null;
    const latencyMs = round3(Number(process.hrtime.bigint() - startedAtNs) / 1_000_000);

    const result: GroundingResult = {
      pageUrl: input.pageUrl,
      query: input.query,
      mode: degradedFallbackUsed ? "dom-only-fallback" : "hybrid",
      cacheHit,
      cachedFromId: cacheHit ? cachedRecord.id : null,
      topMatch,
      candidates,
      latencyMs,
    };

    const nowIso = new Date().toISOString();
    const recordId = `f02_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      "grounded",
    );

    const record = this.repo.insert({
      id: recordId,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      inputHash,
      status: "grounded",
      version: 1,
      payload: input,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const operation = cacheHit
      ? "ground.cache_hit"
      : degradedFallbackUsed
        ? "ground.dom_fallback"
        : "ground.hybrid";
    const units = cacheHit ? 1 : Math.max(1, input.domNodes.length);

    const usageLedgerId = recordImmutableUsage(this.db, {
      tenantId,
      featureId: F02_FEATURE_ID,
      operation,
      units,
      latencyMs,
    });
    const totalUsageUnits = getTenantUsageTotal(this.db, tenantId, F02_FEATURE_ID);

    const event = buildCloudEvent<GroundingEventData>(F02_EVENT_TYPE, F02_API_BASE, tenantId, {
      recordId: record.id,
      actorId,
      status: record.status,
      cacheHit,
      degradedFallbackUsed,
      topMatchNodeId: topMatch?.nodeId ?? null,
      latencyMs,
      auditChecksum,
    });

    return {
      kind: "created",
      record,
      event,
      usageLedgerId,
      totalUsageUnits,
    };
  }

  public update(tenantId: string, id: string, patch: UpdateGroundingRequest): UpdateGroundingOutcome {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { kind: "not_found" };
    }
    if (existing.version !== patch.expectedVersion) {
      return { kind: "conflict", currentVersion: existing.version };
    }

    const updatedResult: GroundingResult = {
      ...existing.result,
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotencyKey,
      existing.payloadHash,
      patch.status,
    );

    const outcome = this.repo.updateWithOptimisticLock(tenantId, id, patch.expectedVersion, {
      status: patch.status,
      result: updatedResult,
      prevChecksum,
      auditChecksum,
      updatedAt: new Date().toISOString(),
    });

    if (outcome === "not_found") {
      return { kind: "not_found" };
    }
    if (outcome === "conflict") {
      const latest = this.repo.findById(tenantId, id);
      return { kind: "conflict", currentVersion: latest?.version ?? existing.version };
    }
    return { kind: "updated", record: outcome };
  }

  public delete(tenantId: string, id: string): { deleted: boolean; totalUsageUnits: number } {
    const deleted = this.repo.deleteById(tenantId, id);
    return {
      deleted,
      totalUsageUnits: getTenantUsageTotal(this.db, tenantId, F02_FEATURE_ID),
    };
  }
}
