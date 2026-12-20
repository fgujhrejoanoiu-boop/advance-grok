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
} from "../../server/prod/batch6-runtime.ts";
import {
  mapRowToRecord,
  NeuralOcrRepository,
} from "./r34_neural_ocr_r43_attachment_ingestion_adapter.ts";
import {
  F30_CONTRACT,
  F30_CPU_FAST_PATH_SLA_MS,
  F30_EVENT_TYPE,
  F30_FEATURE_ID,
  type CreateOcrJobInput,
  type NormalizedBbox,
  type OcrEngineName,
  type OcrJobRecord,
  type OcrJobResult,
  type OcrJobRow,
  type OcrPageInput,
  type OcrPageResult,
  type OcrWordBox,
  type UpdateOcrJobInput,
} from "./r34_neural_ocr_r43_attachment_ingestion_schema.ts";

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return Number(value.toFixed(4));
}

/**
 * Confidence-routed OCR cascade engine selector:
 * - tesseract: CPU fast-path when qualityScore >= 0.85 and !hasTables
 * - surya:     layout/table-aware neural OCR when qualityScore >= 0.70 (or hasTables with qualityScore >= 0.50)
 * - paddle:    medium-quality fallback when qualityScore >= 0.50
 * - minicpm_v: low-quality VLM fallback when qualityScore < 0.50
 */
export function selectOcrEngine(qualityScore: number, hasTables: boolean): OcrEngineName {
  if (qualityScore >= 0.85 && !hasTables) {
    return "tesseract";
  }
  if (qualityScore >= 0.7) {
    return "surya";
  }
  if (qualityScore >= 0.5) {
    return hasTables ? "surya" : "paddle";
  }
  return "minicpm_v";
}

function splitTableCells(line: string): string[] {
  if (line.includes("|")) {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    return trimmed.split("|").map((cell) => cell.trim());
  }
  return line.split("\t").map((cell) => cell.trim());
}

function isDelimiterRow(line: string): boolean {
  const cells = splitTableCells(line);
  return cells.length >= 2 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

/** Extracts Markdown tables from pipe (`|`) or tab (`\t`) delimited blocks. */
export function extractMarkdownTables(rawText: string): string[] {
  const lines = rawText.split(/\r?\n/);
  const tables: string[] = [];
  let block: string[] = [];

  const flushBlock = (): void => {
    const meaningful = block.filter((line) => line.trim().length > 0);
    block = [];
    if (meaningful.length < 2) {
      return;
    }
    const headerCells = splitTableCells(meaningful[0] ?? "");
    if (headerCells.length < 2) {
      return;
    }
    const width = headerCells.length;
    const padRow = (cells: string[]): string => {
      const normalized: string[] = [];
      for (let i = 0; i < width; i += 1) {
        normalized.push(cells[i] ?? "");
      }
      return `| ${normalized.join(" | ")} |`;
    };
    const separator = `| ${headerCells.map(() => "---").join(" | ")} |`;
    const bodyStart = meaningful[1] && isDelimiterRow(meaningful[1]) ? 2 : 1;
    const bodyRows = meaningful
      .slice(bodyStart)
      .filter((line) => !isDelimiterRow(line))
      .map((line) => padRow(splitTableCells(line)));
    if (bodyRows.length === 0) {
      return;
    }
    tables.push([padRow(headerCells), separator, ...bodyRows].join("\n"));
  };

  for (const line of lines) {
    const isTabular = line.includes("|") || line.includes("\t");
    if (isTabular) {
      block.push(line);
    } else if (block.length > 0) {
      flushBlock();
    }
  }
  if (block.length > 0) {
    flushBlock();
  }

  return tables;
}

/** Emits word bounding boxes with every coordinate strictly normalized in [0, 1]. */
export function extractWordBoxes(rawText: string, pageConfidence: number): OcrWordBox[] {
  const lines = rawText.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return [];
  }

  const totalLines = lines.length;
  const lineHeight = 1 / Math.max(1, totalLines);
  const h = clamp01(lineHeight * 0.8);
  const words: OcrWordBox[] = [];

  for (let rowIdx = 0; rowIdx < totalLines; rowIdx += 1) {
    const line = lines[rowIdx] ?? "";
    const tokens = line.split(/\s+/).filter((token) => token.length > 0 && token !== "|");
    if (tokens.length === 0) {
      continue;
    }
    const y = clamp01(rowIdx * lineHeight);
    const totalChars = Math.max(
      1,
      tokens.reduce((sum, token) => sum + token.length + 1, 0),
    );
    let cursorX = 0;

    for (const token of tokens) {
      const rawW = token.length / totalChars;
      const x = clamp01(Math.min(cursorX, 1));
      const maxW = Math.max(0, 1 - x);
      const w = clamp01(Math.min(rawW, maxW));
      const lengthPenalty = token.length > 16 ? 0.015 : 0;
      const confidence = clamp01(pageConfidence - lengthPenalty);
      const bbox: NormalizedBbox = [x, y, w, clamp01(Math.min(h, 1 - y))];
      words.push({ text: token, bbox, confidence });
      cursorX += (token.length + 1) / totalChars;
    }
  }

  return words;
}

function estimatePageConfidence(engine: OcrEngineName, qualityScore: number, degraded: boolean): number {
  const baseBonus: Record<OcrEngineName, number> = {
    tesseract: 0.04,
    surya: 0.06,
    paddle: 0.08,
    minicpm_v: 0.12,
  };
  const penalty = degraded ? 0.22 : 0;
  return clamp01(Math.min(0.99, Math.max(0.35, qualityScore + baseBonus[engine] - penalty)));
}

function renderPageMarkdown(page: OcrPageInput, tables: string[]): string {
  const header = `## Page ${page.pageNumber}`;
  const cleanedLines = page.rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.includes("|") && !line.includes("\t"));
  const sections: string[] = [header];
  if (cleanedLines.length > 0) {
    sections.push(cleanedLines.join("\n"));
  }
  for (const table of tables) {
    sections.push(table);
  }
  return sections.join("\n\n");
}

function pickPrimaryEngine(engines: readonly OcrEngineName[]): OcrEngineName {
  if (engines.includes("minicpm_v")) return "minicpm_v";
  if (engines.includes("paddle")) return "paddle";
  if (engines.includes("surya")) return "surya";
  return "tesseract";
}

export interface RunOcrOptions {
  circuitBreaker?: SlidingWindowCircuitBreaker;
  featureFlagOverrides?: Record<string, boolean>;
}

/** Runs the confidence-routed OCR cascade with [SES-2] degradation fallback. */
export function runConfidenceRoutedOcr(
  input: CreateOcrJobInput,
  options?: RunOcrOptions,
): OcrJobResult {
  const cascadeEnabled = evaluateBatch6FeatureFlag(
    "r15.f30.confidence_routed_ocr",
    options?.featureFlagOverrides,
  );
  const breaker = options?.circuitBreaker;
  const breakerOpen = breaker ? !breaker.allowRequest() : false;
  const degraded = Boolean(input.simulateOcrDegraded) || breakerOpen;

  if (degraded && breaker) {
    breaker.recordFailure();
  } else if (!degraded && breaker) {
    breaker.recordSuccess();
  }

  const totalStart = performance.now();
  const pageResults: OcrPageResult[] = [];
  const allTables: string[] = [];
  const enginesUsedSet = new Set<OcrEngineName>();

  for (const page of input.pages) {
    const pageStart = performance.now();
    const engine: OcrEngineName = degraded || !cascadeEnabled
      ? "tesseract"
      : selectOcrEngine(page.qualityScore, page.hasTables);
    enginesUsedSet.add(engine);

    const confidence = estimatePageConfidence(engine, page.qualityScore, degraded);
    const tables = page.hasTables || page.rawText.includes("|") || page.rawText.includes("\t")
      ? extractMarkdownTables(page.rawText)
      : [];
    const words = extractWordBoxes(page.rawText, confidence);
    const markdown = renderPageMarkdown(page, tables);
    const latencyMs = Number(Math.max(0.01, performance.now() - pageStart).toFixed(3));

    for (const table of tables) {
      allTables.push(table);
    }

    pageResults.push({
      pageNumber: page.pageNumber,
      engine,
      confidence,
      latencyMs,
      markdown,
      words,
      tables,
      degradedFallbackUsed: degraded,
    });
  }

  const totalLatencyMs = Number(Math.max(0.01, performance.now() - totalStart).toFixed(3));
  const latencyPerPageMs = Number((totalLatencyMs / Math.max(1, pageResults.length)).toFixed(3));
  const avgConfidence = clamp01(
    pageResults.reduce((sum, page) => sum + page.confidence, 0) / Math.max(1, pageResults.length),
  );
  const enginesUsed = [...enginesUsedSet];
  const engineSelected = pickPrimaryEngine(enginesUsed);
  const markdown = pageResults.map((page) => page.markdown).join("\n\n---\n\n");

  const result: OcrJobResult = {
    engineSelected,
    enginesUsed,
    confidence: avgConfidence,
    latencyPerPageMs,
    totalLatencyMs,
    fastPathSlaMet: latencyPerPageMs < F30_CPU_FAST_PATH_SLA_MS,
    pageCount: pageResults.length,
    markdown,
    tables: allTables,
    pages: pageResults,
    degradedFallbackUsed: degraded,
    cloudEventType: F30_EVENT_TYPE,
    contract: F30_CONTRACT,
  };

  if (degraded) {
    result.errorEnvelope = buildSes2ErrorEnvelope(
      "OWN02",
      breakerOpen
        ? "OCR neural provider circuit breaker is open; serving degraded CPU fast-path fallback."
        : "OCR neural provider degraded; serving degraded CPU fast-path fallback.",
      {
        retryable: true,
        degradedFallbackUsed: true,
      },
    );
  }

  return result;
}

export interface CreateJobOutcome {
  ok: true;
  status: 200 | 201;
  replayed: boolean;
  record: OcrJobRecord;
  event: CloudEventEnvelope<OcrJobRecord>;
}

export interface CreateJobErrorOutcome {
  ok: false;
  status: 409 | 429;
  code: string;
  error: string;
  retryAfterSec?: number;
}

export interface UpdateJobOutcome {
  ok: true;
  record: OcrJobRecord;
  event: CloudEventEnvelope<OcrJobRecord>;
}

export interface UpdateJobErrorOutcome {
  ok: false;
  status: 404 | 409;
  code: string;
  error: string;
}

export interface AuditVerifyResult {
  valid: boolean;
  checkedCount: number;
  headChecksum: string;
  brokenId?: string;
  reason?: string;
}

export interface NeuralOcrServiceOptions {
  db: DatabaseSync;
  rateLimitCapacity?: number;
  rateLimitRefillPerSec?: number;
  featureFlagOverrides?: Record<string, boolean>;
}

export class NeuralOcrService {
  private readonly db: DatabaseSync;
  private readonly repo: NeuralOcrRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly featureFlagOverrides?: Record<string, boolean>;

  constructor(options: NeuralOcrServiceOptions) {
    this.db = options.db;
    this.repo = new NeuralOcrRepository(options.db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.spanBuffer = new OtelSpanRingBuffer(1_000);
    this.rateLimiter = new TenantTokenBucketLimiter(
      options.rateLimitCapacity ?? 30,
      options.rateLimitRefillPerSec ?? 10,
    );
    this.featureFlagOverrides = options.featureFlagOverrides;
  }

  public getHealth(tenantId: string): Record<string, unknown> {
    return {
      status: this.circuitBreaker.getState() === "open" ? "degraded" : "ok",
      featureId: F30_FEATURE_ID,
      contract: F30_CONTRACT,
      tenantId,
      circuitBreakerState: this.circuitBreaker.getState(),
      spanBufferSize: this.spanBuffer.size(),
      spanBufferCapacity: this.spanBuffer.maxCapacity(),
      cpuFastPathSlaMs: F30_CPU_FAST_PATH_SLA_MS,
      featureFlagEnabled: evaluateBatch6FeatureFlag(
        "r15.f30.confidence_routed_ocr",
        this.featureFlagOverrides,
      ),
    };
  }

  public createJob(
    tenantId: string,
    input: CreateOcrJobInput,
  ): CreateJobOutcome | CreateJobErrorOutcome {
    const rate = this.rateLimiter.consume(tenantId, 1);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: `Tenant rate limit exceeded; retry after ${rate.retryAfterSec}s.`,
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const payloadJson = canonicalJson(input);
    const payloadHash = sha256Hex(payloadJson);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        };
      }
      const record = mapRowToRecord(existing);
      const event = buildCloudEvent(F30_EVENT_TYPE, F30_FEATURE_ID, tenantId, record);
      return { ok: true, status: 200, replayed: true, record, event };
    }

    const result = runConfidenceRoutedOcr(input, {
      circuitBreaker: this.circuitBreaker,
      featureFlagOverrides: this.featureFlagOverrides,
    });

    const now = new Date().toISOString();
    const status = "completed";
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const row: OcrJobRow = {
      id: `ocr_${randomUUID()}`,
      tenant_id: tenantId,
      idempotency_key: input.idempotencyKey,
      payload_hash: payloadHash,
      filename: input.filename,
      mime_type: input.mimeType,
      engine_selected: result.engineSelected,
      confidence: result.confidence,
      latency_per_page_ms: result.latencyPerPageMs,
      page_count: result.pageCount,
      status,
      version: 1,
      payload_json: payloadJson,
      result_json: JSON.stringify(result),
      prev_checksum: prevChecksum,
      audit_checksum: auditChecksum,
      degraded_fallback_used: result.degradedFallbackUsed ? 1 : 0,
      created_at: now,
      updated_at: now,
    };

    this.repo.insert(row);

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F30_FEATURE_ID,
      operation: "ocr_extract",
      units: result.pageCount,
      latencyMs: result.totalLatencyMs,
    });

    this.spanBuffer.record({
      featureId: F30_FEATURE_ID,
      tenantId,
      operation: "ocr.extract",
      durationMs: result.totalLatencyMs,
      status: result.degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        engineSelected: result.engineSelected,
        pageCount: result.pageCount,
        latencyPerPageMs: result.latencyPerPageMs,
        fastPathSlaMet: result.fastPathSlaMet,
      },
    });

    const record = mapRowToRecord(row);
    const event = buildCloudEvent(F30_EVENT_TYPE, F30_FEATURE_ID, tenantId, record);
    return { ok: true, status: 201, replayed: false, record, event };
  }

  public getJob(tenantId: string, id: string): OcrJobRecord | null {
    const row = this.repo.findById(tenantId, id);
    return row ? mapRowToRecord(row) : null;
  }

  public listJobs(
    tenantId: string,
    limit = 20,
    cursor?: string,
  ): { items: OcrJobRecord[]; nextCursor: string | null } {
    const page = this.repo.listByTenant(tenantId, limit, cursor);
    return {
      items: page.items.map((row) => mapRowToRecord(row)),
      nextCursor: page.nextCursor,
    };
  }

  public updateJobStatus(
    tenantId: string,
    id: string,
    input: UpdateOcrJobInput,
  ): UpdateJobOutcome | UpdateJobErrorOutcome {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `OCR job '${id}' not found for tenant.`,
      };
    }
    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Expected version ${input.expectedVersion}, but current version is ${existing.version}.`,
      };
    }

    const updatedChecksum = computeAuditChecksum(
      existing.prev_checksum,
      tenantId,
      existing.idempotency_key,
      existing.payload_hash,
      input.status,
    );
    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      updatedAt: new Date().toISOString(),
      auditChecksum: updatedChecksum,
    });
    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Concurrent modification conflict on OCR job '${id}'.`,
      };
    }

    const record = mapRowToRecord(updated);
    const event = buildCloudEvent(F30_EVENT_TYPE, F30_FEATURE_ID, tenantId, record);
    return { ok: true, record, event };
  }

  public deleteJob(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  public verifyAuditChain(tenantId: string): AuditVerifyResult {
    const rows = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    let checkedCount = 0;

    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          valid: false,
          checkedCount,
          headChecksum: expectedPrev,
          brokenId: row.id,
          reason: "prev_checksum_mismatch",
        };
      }
      const expectedChecksum = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (row.audit_checksum !== expectedChecksum) {
        return {
          valid: false,
          checkedCount,
          headChecksum: expectedPrev,
          brokenId: row.id,
          reason: "audit_checksum_mismatch",
        };
      }
      expectedPrev = row.audit_checksum;
      checkedCount += 1;
    }

    return {
      valid: true,
      checkedCount,
      headChecksum: expectedPrev,
    };
  }
}
