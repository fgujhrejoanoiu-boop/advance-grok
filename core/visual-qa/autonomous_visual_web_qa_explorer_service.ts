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
} from "../../server/prod/batch10-runtime.ts";
import { VisualQaRunRepository } from "./autonomous_visual_web_qa_explorer_adapter.ts";
import {
  F49_CONTRACT,
  F49_EVENT_TYPE,
  F49_FEATURE_ID,
  type CreateVisualQaRunInput,
  type QaBugSeverity,
  type TriagedBug,
  type VisualQaRunRecord,
} from "./autonomous_visual_web_qa_explorer_schema.ts";

function normalizeOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function isAllowedStagingOrigin(
  rawOrigin: string,
  allowlistedStagingHosts: readonly string[] = [],
): boolean {
  let hostname: string;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    hostname = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }

  const normalizedAllowlist = new Set(
    allowlistedStagingHosts.map((host) => host.trim().toLowerCase()).filter(Boolean),
  );
  if (normalizedAllowlist.has(hostname)) {
    return true;
  }

  if (hostname === "localhost" || hostname === "127.0.0.1") return true;
  if (hostname.endsWith(".local") || hostname.endsWith(".test")) return true;
  if (hostname.startsWith("staging.") || hostname.includes(".staging.")) return true;
  if (hostname.includes("-staging")) return true;
  if (hostname.startsWith("preview.") || hostname.includes(".preview.")) return true;

  return false;
}

function classifyConsoleSeverity(message: string): QaBugSeverity {
  const lower = message.toLowerCase();
  if (
    lower.includes("uncaught") ||
    lower.includes("typeerror") ||
    lower.includes("referenceerror") ||
    lower.includes("fatal") ||
    lower.includes("crash")
  ) {
    return "critical";
  }
  if (lower.includes("error") || lower.includes("failed") || lower.includes("exception")) {
    return "high";
  }
  if (lower.includes("deprecated") || lower.includes("warn")) {
    return "low";
  }
  return "medium";
}

function classifyNetworkSeverity(statusCode: number): QaBugSeverity {
  if (statusCode >= 500) return "critical";
  if (statusCode === 401 || statusCode === 403 || statusCode === 404) return "high";
  if (statusCode >= 400) return "medium";
  return "low";
}

function classifySsimSeverity(ssimScore: number, threshold: number): QaBugSeverity {
  if (ssimScore < F49_CONTRACT.ssimCriticalThreshold) return "critical";
  if (ssimScore < F49_CONTRACT.ssimHighThreshold) return "high";
  if (ssimScore < threshold) return "medium";
  return "low";
}

export class VisualQaExplorerService {
  private readonly db: DatabaseSync;
  private readonly repo: VisualQaRunRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new VisualQaRunRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signQaReceipt(
    tenantId: string,
    runId: string,
    stagingOrigin: string,
    pagesVisited: number,
    bugsFound: number,
    dedupDomHashes: number,
  ): string {
    const message = `${tenantId}:${runId}:${stagingOrigin}:${pagesVisited}:${bugsFound}:${dedupDomHashes}:visual_qa`;
    return hmacSha256Hex(this.getSigningSecret(), message);
  }

  verifyQaReceipt(
    tenantId: string,
    runId: string,
    stagingOrigin: string,
    pagesVisited: number,
    bugsFound: number,
    dedupDomHashes: number,
    receiptHmac: string,
  ): boolean {
    const normalized = normalizeOrigin(stagingOrigin) ?? stagingOrigin.toLowerCase();
    const message = `${tenantId}:${runId}:${normalized}:${pagesVisited}:${bugsFound}:${dedupDomHashes}:visual_qa`;
    return verifyHmacSha256Hex(this.getSigningSecret(), message, receiptHmac);
  }

  runExploration(
    tenantId: string,
    input: CreateVisualQaRunInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: VisualQaRunRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 403 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    const stagingOrigin = normalizeOrigin(input.stagingOrigin);
    if (!stagingOrigin) {
      return { status: 400, error: "INVALID_STAGING_ORIGIN" };
    }

    if (!isAllowedStagingOrigin(stagingOrigin, input.allowlistedStagingHosts)) {
      return { status: 403, error: "NON_STAGING_ORIGIN_BLOCKED" };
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
        event: buildCloudEvent(F49_EVENT_TYPE, `/tenants/${tenantId}/${F49_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "VISUAL_QA_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope("CIRCUIT_OPEN", "Visual QA explorer circuit breaker is open", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "VISUAL_QA_EXPLORATION_FAILED",
        ses2: buildSes2ErrorEnvelope("UPSTREAM_ERROR", "Simulated headless browser visual QA failure", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    this.circuitBreaker.recordSuccess();

    const visitedStateKeys = new Set<string>();
    const visitedDomHashes = new Set<string>();
    const visitedUrls: string[] = [];
    const bugs: TriagedBug[] = [];
    const detectedSeededBugs = new Set<string>();
    const severityCounts: Record<QaBugSeverity, number> = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
    };

    let duplicatesSkipped = 0;
    let degradedFallbackUsed = false;

    for (const snap of input.snapshots) {
      const snapOrigin = normalizeOrigin(snap.url);
      if (snapOrigin && snapOrigin !== stagingOrigin) {
        degradedFallbackUsed = true;
        continue;
      }

      const normalizedStateKey = `${snap.url.toLowerCase()}#${snap.domHash.toLowerCase()}`;
      if (visitedStateKeys.has(normalizedStateKey)) {
        duplicatesSkipped += 1;
        continue;
      }

      if (visitedStateKeys.size >= input.maxPages) {
        degradedFallbackUsed = true;
        break;
      }

      visitedStateKeys.add(normalizedStateKey);
      visitedDomHashes.add(snap.domHash.toLowerCase());
      visitedUrls.push(snap.url);

      let pageHasBug = false;

      for (const message of snap.consoleErrors) {
        const severity = classifyConsoleSeverity(message);
        severityCounts[severity] += 1;
        pageHasBug = true;
        bugs.push({
          id: `bug-console-${sha256Hex(`${snap.url}:${snap.domHash}:${message}`).slice(0, 10)}`,
          category: "console_error",
          severity,
          url: snap.url,
          domHash: snap.domHash,
          summary: `Console error: ${message.slice(0, 160)}`,
          detail: { message },
        });
      }

      for (const netErr of snap.networkErrors) {
        const severity = classifyNetworkSeverity(netErr.statusCode);
        severityCounts[severity] += 1;
        pageHasBug = true;
        bugs.push({
          id: `bug-net-${sha256Hex(`${snap.url}:${netErr.method}:${netErr.url}:${netErr.statusCode}`).slice(0, 10)}`,
          category: "network_error",
          severity,
          url: snap.url,
          domHash: snap.domHash,
          summary: `Network ${netErr.statusCode} on ${netErr.method} ${netErr.url}`,
          detail: {
            requestUrl: netErr.url,
            method: netErr.method,
            statusCode: netErr.statusCode,
          },
        });
      }

      if (snap.ssimScore < input.ssimThreshold) {
        const severity = classifySsimSeverity(snap.ssimScore, input.ssimThreshold);
        severityCounts[severity] += 1;
        pageHasBug = true;
        bugs.push({
          id: `bug-ssim-${sha256Hex(`${snap.url}:${snap.domHash}:${snap.ssimScore}`).slice(0, 10)}`,
          category: "visual_regression",
          severity,
          url: snap.url,
          domHash: snap.domHash,
          summary: `SSIM visual regression (${snap.ssimScore.toFixed(3)} < ${input.ssimThreshold.toFixed(3)})`,
          detail: {
            ssimScore: snap.ssimScore,
            ssimThreshold: input.ssimThreshold,
            delta: Number((input.ssimThreshold - snap.ssimScore).toFixed(4)),
          },
        });
      }

      if (pageHasBug) {
        for (const seededId of snap.seededBugIds) {
          detectedSeededBugs.add(seededId);
        }
      }
    }

    const severityOrder: Record<QaBugSeverity, number> = {
      critical: 0,
      high: 1,
      medium: 2,
      low: 3,
    };
    bugs.sort((a, b) => {
      const diff = severityOrder[a.severity] - severityOrder[b.severity];
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });

    const pagesVisited = visitedStateKeys.size;
    const bugsFound = bugs.length;
    const dedupDomHashes = visitedDomHashes.size;
    const seededBugDetectionRate =
      input.totalSeededBugs > 0
        ? Number(Math.min(1, detectedSeededBugs.size / input.totalSeededBugs).toFixed(4))
        : 1;

    const id = `f49-${randomUUID()}`;
    const status = "completed";
    const qaReceiptHmac = this.signQaReceipt(
      tenantId,
      id,
      stagingOrigin,
      pagesVisited,
      bugsFound,
      dedupDomHashes,
    );
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;

    const result: Record<string, unknown> = {
      stagingOrigin,
      pagesVisited,
      dedupDomHashes,
      duplicatesSkipped,
      spaLoopPrevented: duplicatesSkipped > 0,
      visitedUrls,
      bugsFound,
      severityCounts,
      bugs,
      ssimThreshold: input.ssimThreshold,
      totalSeededBugs: input.totalSeededBugs,
      detectedSeededBugIds: Array.from(detectedSeededBugs).sort(),
      seededBugDetectionRate,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, tenantId, input.idempotencyKey, payloadHash, status);

    const record: VisualQaRunRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      stagingOrigin,
      pagesVisited,
      bugsFound,
      dedupDomHashes,
      qaReceiptHmac,
      status,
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
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F49_FEATURE_ID,
      operation: "r15.f49.visual_qa.explore",
      units: 1,
      latencyMs: Math.max(0.1, Number((performance.now() - startMs).toFixed(2))),
    });

    const durationMs = Number((performance.now() - startMs).toFixed(2));
    this.spanBuffer.record({
      featureId: F49_FEATURE_ID,
      operation: "r15.f49.visual_qa.explore",
      tenantId,
      status: "ok",
      durationMs: durationMs,
      attributes: { stagingOrigin: input.stagingOrigin, bugsFound },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F49_EVENT_TYPE, `/tenants/${tenantId}/${F49_FEATURE_ID}`, tenantId, {
        id,
        stagingOrigin,
        pagesVisited,
        bugsFound,
        dedupDomHashes,
        seededBugDetectionRate,
      }),
    };
  }

  getById(tenantId: string, id: string): VisualQaRunRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: VisualQaRunRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    triageNotes?: string,
  ): { record: VisualQaRunRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = {
      ...existing.result,
      ...(triageNotes !== undefined ? { triageNotes } : {}),
    };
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
      const recomputed = computeAuditChecksum(expectedPrev, row.tenantId, row.idempotencyKey, row.payloadHash, row.status);
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length, brokenAtId: null };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F49_FEATURE_ID,
      status: "ok",
      ssimRegressionThreshold: F49_CONTRACT.ssimRegressionThreshold,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
