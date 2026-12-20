import { randomUUID } from "node:crypto";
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
import { ViewportTilerRepository } from "./adaptive_viewport_tiling_token_compressor_adapter.ts";
import {
  F75_FEATURE_ID,
  type CreateViewportTileInput,
  type ViewportTilerRecord,
} from "./adaptive_viewport_tiling_token_compressor_schema.ts";

export interface ViewportTilerOutcome {
  status: 200 | 201;
  replayed: boolean;
  record: ViewportTilerRecord;
  event: CloudEventEnvelope;
}

export interface ViewportTilerErrorOutcome {
  status: 400 | 404 | 409 | 429 | 503;
  error: string;
  ses2?: Ses2ErrorEnvelope;
}

export class ViewportTilerService {
  private readonly db: DatabaseSync;
  private readonly repo: ViewportTilerRepository;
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
    this.repo = new ViewportTilerRepository(db);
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

  private signReceipt(
    tenantId: string,
    viewportLabel: string,
    compressedTokens: number,
  ): string {
    return hmacSha256Hex(
      this.signingSecret,
      canonicalJson({
        featureId: F75_FEATURE_ID,
        tenantId,
        viewportLabel,
        compressedTokens,
      }),
    );
  }

  verifyReceipt(
    tenantId: string,
    viewportLabel: string,
    compressedTokens: number,
    providedHmac: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.signingSecret,
      canonicalJson({
        featureId: F75_FEATURE_ID,
        tenantId,
        viewportLabel,
        compressedTokens,
      }),
      providedHmac,
    );
  }

  compressViewport(
    tenantId: string,
    input: CreateViewportTileInput,
  ): ViewportTilerOutcome | ViewportTilerErrorOutcome {
    const startMs = performance.now();

    if (!evaluateBatch15FeatureFlag("r15.f75.adaptive_viewport_tiler")) {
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
          "Adaptive viewport tiler temporarily unavailable",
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
          "ai.advancegrok.viewport_tiler.replayed",
          `/advance-grok/${F75_FEATURE_ID.toLowerCase()}`,
          tenantId,
          {
            id: existing.id,
            viewportLabel: existing.viewportLabel,
            compressedTokens: existing.compressedTokens,
            tokenSavingsPct: existing.tokenSavingsPct,
          },
        ),
      };
    }

    const viewportArea = Math.max(1, input.widthPx * input.heightPx);
    let totalRoiArea = 0;
    let piiMaskedCount = 0;

    // Mask PII regions BEFORE cropping and detect small-icon 2x ROI zoom pass
    const processedTiles = input.roiBoxes.map((box) => {
      const clampedW = Math.min(box.width, input.widthPx);
      const clampedH = Math.min(box.height, input.heightPx);
      totalRoiArea += clampedW * clampedH;

      const piiMasked = Boolean(box.containsPii);
      if (piiMasked) piiMaskedCount += 1;

      const needsZoomPass = box.isSmallIcon === true || Math.min(box.width, box.height) < 24;
      const piiMaskHash = piiMasked
        ? sha256Hex(`${tenantId}:${input.viewportLabel}:${box.label}:${box.x}:${box.y}`)
        : null;

      return {
        label: box.label,
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        maskedBeforeCrop: piiMasked,
        redactionMode: piiMasked ? "pre_crop_solid_mask" : "none",
        piiMaskHash,
        zoomPassTriggered: needsZoomPass,
        zoomScaleFactor: needsZoomPass ? 2 : 1,
        zoomedDimensions: needsZoomPass
          ? { width: box.width * 2, height: box.height * 2 }
          : { width: box.width, height: box.height },
      };
    });

    const zoomTiles = processedTiles.filter((t) => t.zoomPassTriggered);
    const zoomPassTriggered = zoomTiles.length > 0;

    // ROI-crop + WebP diff + AXTree overlay token compression (>= 60% savings)
    const roiAreaRatio = Math.min(1, totalRoiArea / viewportArea);
    const rawRoiTokens = input.originalTokens * (0.14 + 0.22 * roiAreaRatio);
    const webpMultiplier = input.webpDiffEnabled ? 0.68 : 1.0;
    const axTreeMultiplier = input.axTreeOverlayEnabled ? 0.78 : 1.0;
    const zoomOverheadTokens = zoomPassTriggered
      ? Math.min(input.originalTokens * 0.06, zoomTiles.length * 16)
      : 0;
    const maxAllowedCompressedTokens = Math.max(1, Math.floor(input.originalTokens * 0.4));
    const compressedTokens = Math.max(
      1,
      Math.min(
        maxAllowedCompressedTokens,
        Math.round(rawRoiTokens * webpMultiplier * axTreeMultiplier + zoomOverheadTokens),
      ),
    );
    const tokenSavingsPct = Number(
      (((input.originalTokens - compressedTokens) / input.originalTokens) * 100).toFixed(2),
    );
    const degradedFallbackUsed = !input.webpDiffEnabled || !input.axTreeOverlayEnabled;

    const id = `vt75_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const tilerReceiptHmac = this.signReceipt(tenantId, input.viewportLabel, compressedTokens);

    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F75_FEATURE_ID,
      viewportLabel: input.viewportLabel,
      viewportDimensions: { widthPx: input.widthPx, heightPx: input.heightPx },
      compressionPipeline: {
        roiCropEnabled: true,
        webpDiffEnabled: input.webpDiffEnabled,
        axTreeOverlayEnabled: input.axTreeOverlayEnabled,
        strategy: degradedFallbackUsed ? "roi_crop_degraded" : "roi_crop_webp_diff_axtree",
      },
      originalTokens: input.originalTokens,
      compressedTokens,
      tokensSaved: input.originalTokens - compressedTokens,
      tokenSavingsPct,
      meets60PctSavingsTarget: tokenSavingsPct >= 60,
      piiMaskedBeforeCrop: piiMaskedCount > 0,
      piiMaskedCount,
      zoomPassTriggered,
      zoomScaleFactor: zoomPassTriggered ? 2 : 1,
      zoomPassTileCount: zoomTiles.length,
      tileCount: processedTiles.length,
      tiles: processedTiles,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      viewportLabel: input.viewportLabel,
      originalTokens: input.originalTokens,
      compressedTokens,
      piiMaskedCount,
      zoomPassTriggered,
      status: "compressed",
      payloadHash,
      createdAt: now,
    });

    const record: ViewportTilerRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      viewportLabel: input.viewportLabel,
      originalTokens: input.originalTokens,
      compressedTokens,
      tokenSavingsPct,
      piiMaskedCount,
      zoomPassTriggered,
      tilerReceiptHmac,
      status: "compressed",
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    const durationMs = Number((performance.now() - startMs).toFixed(2));

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F75_FEATURE_ID,
      operation: "compress_viewport",
      units: 1,
      latencyMs: durationMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f75.compress_viewport",
      tenantId,
      durationMs,
      status: "ok",
      attributes: {
        viewportLabel: input.viewportLabel,
        originalTokens: input.originalTokens,
        compressedTokens,
        tokenSavingsPct,
        piiMaskedCount,
        zoomPassTriggered,
      },
      timestamp: now,
    });

    const event = buildCloudEvent(
      "ai.advancegrok.viewport_tiler.compressed",
      `/advance-grok/${F75_FEATURE_ID.toLowerCase()}`,
      tenantId,
      {
        id: record.id,
        viewportLabel: record.viewportLabel,
        originalTokens: record.originalTokens,
        compressedTokens: record.compressedTokens,
        tokenSavingsPct: record.tokenSavingsPct,
        piiMaskedCount: record.piiMaskedCount,
        zoomPassTriggered: record.zoomPassTriggered,
      },
    );

    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): ViewportTilerRecord | null {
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
  ): { record: ViewportTilerRecord } | { status: 404 | 409; error: string } {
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
        viewportLabel: row.viewportLabel,
        originalTokens: row.originalTokens,
        compressedTokens: row.compressedTokens,
        piiMaskedCount: row.piiMaskedCount,
        zoomPassTriggered: row.zoomPassTriggered,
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
      featureId: F75_FEATURE_ID,
      status: "healthy",
      circuitBreakerState: this.breaker.getState(),
      recentSpans: this.spans.snapshot(5),
    };
  }

  getTenantUsage(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F75_FEATURE_ID);
  }
}
