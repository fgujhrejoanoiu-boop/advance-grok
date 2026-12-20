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
} from "../../server/prod/batch11-runtime.ts";
import { ShadowDomBridgeRepository } from "./shadow_dom_iframe_canvas_pdf_bridge_adapter.ts";
import {
  F54_CONTRACT,
  F54_EVENT_TYPE,
  F54_FEATURE_ID,
  type CdpTraversalStep,
  type CreateShadowDomBridgeInput,
  type FrameTargetInput,
  type ShadowDomBridgeRecord,
} from "./shadow_dom_iframe_canvas_pdf_bridge_schema.ts";

function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin.toLowerCase();
  } catch {
    return origin.trim().toLowerCase();
  }
}

function isFrameTrusted(
  frame: FrameTargetInput,
  erpOriginNorm: string,
  trustedOriginSet: Set<string>,
): boolean {
  const frameOriginNorm = normalizeOrigin(frame.origin);
  if (frame.sandboxed) return false;
  if (!frame.trustedOrigin) return false;
  if (frameOriginNorm === erpOriginNorm) return true;
  return trustedOriginSet.has(frameOriginNorm);
}

export function buildCdpTraversalPlan(
  input: CreateShadowDomBridgeInput,
  erpOriginNorm: string,
  trustedOriginSet: Set<string>,
): {
  traversalPlan: CdpTraversalStep[];
  framesPierced: number;
  shadowRootsTraversed: number;
  crossOriginTargetsAttached: string[];
  blockedWriteFrames: string[];
  degradedClosedShadowRoots: number;
} {
  const traversalPlan: CdpTraversalStep[] = [];
  const crossOriginTargetsAttached: string[] = [];
  const blockedWriteFrames: string[] = [];
  let framesPierced = 0;
  let shadowRootsTraversed = 0;
  let degradedClosedShadowRoots = 0;
  let order = 1;

  for (const frame of input.frames) {
    if (frame.depth > input.pierceDepth) continue;
    const frameOriginNorm = normalizeOrigin(frame.origin);
    const isCrossOrigin = frame.crossOrigin || frameOriginNorm !== erpOriginNorm;
    const trusted = isFrameTrusted(frame, erpOriginNorm, trustedOriginSet);
    const wantsWrite = input.operationMode === "write" || frame.requestedMode === "write";

    if (wantsWrite && (frame.sandboxed || (isCrossOrigin && !trusted))) {
      blockedWriteFrames.push(frame.frameId);
    }

    if (isCrossOrigin) {
      crossOriginTargetsAttached.push(frame.frameId);
      traversalPlan.push({
        order: order++,
        method: F54_CONTRACT.cdpAttachTargetMethod,
        frameId: frame.frameId,
        origin: frameOriginNorm,
        depth: frame.depth,
        pierce: true,
        shadowRootsTraversed: 0,
        flattenTarget: true,
        readOnlyEnforced: !trusted || frame.sandboxed,
      });
    }

    const closedCount = frame.shadowModes.filter((m) => m === "closed").length;
    degradedClosedShadowRoots += closedCount;
    shadowRootsTraversed += frame.shadowRootCount;
    framesPierced += 1;

    traversalPlan.push({
      order: order++,
      method: F54_CONTRACT.cdpGetDocumentMethod,
      frameId: frame.frameId,
      origin: frameOriginNorm,
      depth: frame.depth,
      pierce: true,
      shadowRootsTraversed: frame.shadowRootCount,
      flattenTarget: isCrossOrigin,
      readOnlyEnforced: !trusted || frame.sandboxed,
    });
  }

  for (const region of input.canvasPdfRegions) {
    traversalPlan.push({
      order: order++,
      method: "Page.captureScreenshot",
      frameId: region.frameId,
      origin: erpOriginNorm,
      depth: 0,
      pierce: false,
      shadowRootsTraversed: 0,
      flattenTarget: false,
      readOnlyEnforced: true,
    });
  }

  return {
    traversalPlan,
    framesPierced,
    shadowRootsTraversed,
    crossOriginTargetsAttached,
    blockedWriteFrames,
    degradedClosedShadowRoots,
  };
}

export class ShadowDomBridgeService {
  private readonly db: DatabaseSync;
  private readonly repo: ShadowDomBridgeRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new ShadowDomBridgeRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signReceipt(
    tenantId: string,
    erpOrigin: string,
    framesPierced: number,
    canvasCropsCount: number,
    resolveSuccessRate: number,
  ): string {
    const payload = `${tenantId}:${normalizeOrigin(erpOrigin)}:${framesPierced}:${canvasCropsCount}:${resolveSuccessRate.toFixed(4)}`;
    return hmacSha256Hex(this.getSigningSecret(), payload);
  }

  verifyReceipt(
    tenantId: string,
    erpOrigin: string,
    framesPierced: number,
    canvasCropsCount: number,
    resolveSuccessRate: number,
    receiptHex: string,
  ): boolean {
    const payload = `${tenantId}:${normalizeOrigin(erpOrigin)}:${framesPierced}:${canvasCropsCount}:${resolveSuccessRate.toFixed(4)}`;
    return verifyHmacSha256Hex(this.getSigningSecret(), payload, receiptHex);
  }

  createBridge(
    tenantId: string,
    input: CreateShadowDomBridgeInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: ShadowDomBridgeRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 403 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope; blockedFrames?: string[] } {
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
        event: buildCloudEvent(F54_EVENT_TYPE, `/tenants/${tenantId}/${F54_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "SHADOW_BRIDGE_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope(
          "CIRCUIT_OPEN",
          "Shadow-DOM bridge circuit breaker is open",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "SHADOW_BRIDGE_CDP_FAILURE",
        ses2: buildSes2ErrorEnvelope(
          "UPSTREAM_ERROR",
          "Simulated CDP DOM.getDocument pierce failure",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    const erpOriginNorm = normalizeOrigin(input.erpOrigin);
    const trustedOriginSet = new Set(input.trustedOrigins.map(normalizeOrigin));
    const plan = buildCdpTraversalPlan(input, erpOriginNorm, trustedOriginSet);

    if (plan.blockedWriteFrames.length > 0) {
      return {
        status: 403,
        error: "SANDBOXED_FRAME_READ_ONLY",
        blockedFrames: plan.blockedWriteFrames,
        ses2: buildSes2ErrorEnvelope(
          "FORBIDDEN",
          `Write mode rejected on sandboxed or untrusted cross-origin frames: ${plan.blockedWriteFrames.join(", ")}`,
          { retryable: false, degradedFallbackUsed: false },
        ),
      };
    }

    this.circuitBreaker.recordSuccess();

    const canvasCropsCount = input.canvasPdfRegions.length;
    const resolvedCrops = input.canvasPdfRegions.filter((r) => r.resolved).length;
    const inferredTotal = plan.framesPierced + canvasCropsCount;
    const totalElements =
      input.totalElements !== undefined ? input.totalElements : Math.max(1, inferredTotal);
    const resolvedElements =
      input.resolvedElements !== undefined
        ? Math.min(input.resolvedElements, totalElements)
        : Math.min(plan.framesPierced + resolvedCrops, totalElements);
    const resolveSuccessRate = Number((resolvedElements / totalElements).toFixed(4));
    const degradedFallbackUsed =
      plan.degradedClosedShadowRoots > 0 || resolveSuccessRate < F54_CONTRACT.targetResolveSuccessRate;
    const status =
      resolveSuccessRate >= F54_CONTRACT.targetResolveSuccessRate && !degradedFallbackUsed
        ? "resolved"
        : "degraded";

    const durationMs = Math.max(0.1, Number((performance.now() - startMs).toFixed(2)));
    const bridgeReceiptHmac = this.signReceipt(
      tenantId,
      erpOriginNorm,
      plan.framesPierced,
      canvasCropsCount,
      resolveSuccessRate,
    );
    const now = new Date().toISOString();
    const id = `f54-${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: ShadowDomBridgeRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      erpOrigin: erpOriginNorm,
      framesPierced: plan.framesPierced,
      canvasCropsCount,
      resolveSuccessRate,
      bridgeReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        cdpMethod: F54_CONTRACT.cdpGetDocumentMethod,
        pierceDepth: input.pierceDepth,
        framesPierced: plan.framesPierced,
        shadowRootsTraversed: plan.shadowRootsTraversed,
        crossOriginTargetsAttached: plan.crossOriginTargetsAttached,
        canvasCropsCount,
        resolvedCrops,
        resolveSuccessRate,
        targetResolveSuccessRate: F54_CONTRACT.targetResolveSuccessRate,
        meetsTargetSla: resolveSuccessRate >= F54_CONTRACT.targetResolveSuccessRate,
        degradedClosedShadowRoots: plan.degradedClosedShadowRoots,
        traversalPlan: plan.traversalPlan,
        initialStatus: status,
      },
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F54_FEATURE_ID,
      operation: "r15.f54.shadow_dom_bridge.create",
      units: 1,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F54_FEATURE_ID,
      operation: "r15.f54.shadow_dom_bridge.create",
      tenantId,
      status: "ok",
      durationMs,
      attributes: {
        erpOrigin: erpOriginNorm,
        framesPierced: plan.framesPierced,
        canvasCropsCount,
        resolveSuccessRate,
      },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F54_EVENT_TYPE, `/tenants/${tenantId}/${F54_FEATURE_ID}`, tenantId, {
        id,
        erpOrigin: erpOriginNorm,
        framesPierced: plan.framesPierced,
        canvasCropsCount,
        resolveSuccessRate,
        status,
      }),
    };
  }

  getById(tenantId: string, id: string): ShadowDomBridgeRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: ShadowDomBridgeRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    bridgeNotes?: string,
  ): { record: ShadowDomBridgeRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = { ...existing.result };
    if (bridgeNotes !== undefined) {
      nextResult.bridgeNotes = bridgeNotes;
    }
    const updated = this.repo.updateStatusWithVersion(
      tenantId,
      id,
      expectedVersion,
      status,
      nextResult,
      new Date().toISOString(),
    );
    if (!updated) return { status: 409, error: "VERSION_CONFLICT" };
    return { record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenAtId: string | null } {
    const rows = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      const initialStatus =
        typeof row.result.initialStatus === "string" ? row.result.initialStatus : row.status;
      const recomputed = computeAuditChecksum(
        expectedPrev,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        initialStatus,
      );
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length, brokenAtId: null };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F54_FEATURE_ID,
      status: "ok",
      targetResolveSuccessRate: F54_CONTRACT.targetResolveSuccessRate,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
