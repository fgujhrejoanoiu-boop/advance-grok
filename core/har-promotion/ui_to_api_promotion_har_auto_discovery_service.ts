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
import { HarApiPromotionRepository } from "./ui_to_api_promotion_har_auto_discovery_adapter.ts";
import {
  F50_CONTRACT,
  F50_EVENT_TYPE,
  F50_FEATURE_ID,
  F50_SECRET_PLACEHOLDER,
  F50_SENSITIVE_HEADER_NAMES,
  type CreateHarApiPromotionInput,
  type DiscoveredEndpointSummary,
  type HarApiPromotionRecord,
  type HarEntryInput,
} from "./ui_to_api_promotion_har_auto_discovery_schema.ts";

const SENSITIVE_HEADERS_SET = new Set<string>(F50_SENSITIVE_HEADER_NAMES);
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID_SEGMENT_RE = /^[0-9a-f]{24}$/i;
const NUMERIC_SEGMENT_RE = /^\d+$/;

export function normalizePathTemplate(pathname: string): string {
  const cleaned = pathname.trim() || "/";
  const segments = cleaned.split("/").map((segment) => {
    if (!segment) return segment;
    if (
      UUID_SEGMENT_RE.test(segment) ||
      HEX_ID_SEGMENT_RE.test(segment) ||
      NUMERIC_SEGMENT_RE.test(segment)
    ) {
      return "{id}";
    }
    return segment;
  });
  return segments.join("/") || "/";
}

function sanitizeEntrySecrets(entry: HarEntryInput): {
  sanitizedHeaders: Record<string, string>;
  sanitizedCookies: Array<{ name: string; value: string }>;
  strippedCount: number;
} {
  const sanitizedHeaders: Record<string, string> = {};
  let strippedCount = 0;

  for (const header of entry.headers) {
    const lowerName = header.name.trim().toLowerCase();
    if (SENSITIVE_HEADERS_SET.has(lowerName)) {
      sanitizedHeaders[header.name] = F50_SECRET_PLACEHOLDER;
      strippedCount += 1;
    } else {
      sanitizedHeaders[header.name] = header.value;
    }
  }

  const sanitizedCookies: Array<{ name: string; value: string }> = [];
  for (const cookie of entry.cookies) {
    sanitizedCookies.push({ name: cookie.name, value: F50_SECRET_PLACEHOLDER });
    strippedCount += 1;
  }

  return { sanitizedHeaders, sanitizedCookies, strippedCount };
}

interface AggregatedEndpoint {
  method: string;
  template: string;
  isRead: boolean;
  hitCount: number;
  statuses: Set<number>;
  sanitizedHeaders: Record<string, string>;
}

export class HarApiPromotionService {
  private readonly db: DatabaseSync;
  private readonly repo: HarApiPromotionRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new HarApiPromotionRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signPromotionReceipt(
    tenantId: string,
    promotionId: string,
    appOrigin: string,
    discoveredEndpoints: number,
    secretsStrippedCount: number,
  ): string {
    return hmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${promotionId}:${appOrigin}:${discoveredEndpoints}:${secretsStrippedCount}:har_promotion_receipt`,
    );
  }

  verifyPromotionReceipt(
    tenantId: string,
    promotionId: string,
    appOrigin: string,
    discoveredEndpoints: number,
    secretsStrippedCount: number,
    receiptHex: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${promotionId}:${appOrigin}:${discoveredEndpoints}:${secretsStrippedCount}:har_promotion_receipt`,
      receiptHex,
    );
  }

  promoteFromHar(
    tenantId: string,
    input: CreateHarApiPromotionInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: HarApiPromotionRecord;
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
        event: buildCloudEvent(F50_EVENT_TYPE, `/tenants/${tenantId}/${F50_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "HAR_DISCOVERY_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope("CIRCUIT_OPEN", "HAR auto-discovery circuit breaker is open", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "HAR_DISCOVERY_FAILED",
        ses2: buildSes2ErrorEnvelope("UPSTREAM_ERROR", "Simulated HAR network parser failure", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    this.circuitBreaker.recordSuccess();

    const aggregated = new Map<string, AggregatedEndpoint>();
    let totalSecretsStripped = 0;
    const sanitizedEntries: Array<Record<string, unknown>> = [];

    for (const entry of input.entries) {
      let pathname = "/";
      try {
        pathname = new URL(entry.url).pathname;
      } catch {
        pathname = "/";
      }
      const template = normalizePathTemplate(pathname);
      const method = entry.method.toUpperCase();
      const isRead = method === "GET" || method === "HEAD";
      const key = `${method} ${template}`;
      const { sanitizedHeaders, sanitizedCookies, strippedCount } = sanitizeEntrySecrets(entry);
      totalSecretsStripped += strippedCount;

      sanitizedEntries.push({
        method,
        url: entry.url,
        template,
        status: entry.status,
        ...(entry.mimeType !== undefined ? { mimeType: entry.mimeType } : {}),
        headers: Object.entries(sanitizedHeaders).map(([name, value]) => ({ name, value })),
        cookies: sanitizedCookies,
      });

      const current = aggregated.get(key);
      if (current) {
        current.hitCount += 1;
        current.statuses.add(entry.status);
        for (const [hName, hVal] of Object.entries(sanitizedHeaders)) {
          current.sanitizedHeaders[hName] = hVal;
        }
      } else {
        aggregated.set(key, {
          method,
          template,
          isRead,
          hitCount: 1,
          statuses: new Set([entry.status]),
          sanitizedHeaders,
        });
      }
    }

    const endpoints: DiscoveredEndpointSummary[] = [...aggregated.values()]
      .sort((a, b) => a.template.localeCompare(b.template) || a.method.localeCompare(b.method))
      .map((ep) => ({
        method: ep.method,
        template: ep.template,
        isRead: ep.isRead,
        hitCount: ep.hitCount,
        statuses: [...ep.statuses].sort((a, b) => a - b),
        sanitizedHeaders: ep.sanitizedHeaders,
      }));

    const discoveredEndpoints = endpoints.length;
    const readEndpointsCount = endpoints.filter((ep) => ep.isRead).length;
    const writeEndpointsCount = discoveredEndpoints - readEndpointsCount;
    const promotedReadRatio =
      discoveredEndpoints > 0 ? Number((readEndpointsCount / discoveredEndpoints).toFixed(4)) : 0;
    const degradedFallbackUsed = promotedReadRatio < input.targetReadRatio;
    const status = degradedFallbackUsed ? "discovered" : "promoted";

    const openApiPaths: Record<string, Record<string, unknown>> = {};
    for (const ep of endpoints) {
      if (!openApiPaths[ep.template]) {
        openApiPaths[ep.template] = {};
      }
      openApiPaths[ep.template][ep.method.toLowerCase()] = {
        operationId: `${ep.method.toLowerCase()}_${ep.template.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, "") || "root"}`,
        responses: Object.fromEntries(
          ep.statuses.map((code) => [String(code), { description: `HTTP ${code}` }]),
        ),
        "x-r15-f50-read-only": ep.isRead,
        "x-r15-f50-auth-ref": F50_SECRET_PLACEHOLDER,
      };
    }

    const id = `f50-${randomUUID()}`;
    const promotionReceiptHmac = this.signPromotionReceipt(
      tenantId,
      id,
      input.appOrigin,
      discoveredEndpoints,
      totalSecretsStripped,
    );
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;

    const sanitizedPayload: Record<string, unknown> = {
      idempotencyKey: input.idempotencyKey,
      appOrigin: input.appOrigin,
      ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
      targetReadRatio: input.targetReadRatio,
      entryCount: input.entries.length,
      entries: sanitizedEntries,
    };

    const result: Record<string, unknown> = {
      discoveredEndpoints,
      readEndpointsCount,
      writeEndpointsCount,
      promotedReadRatio,
      targetReadRatio: input.targetReadRatio,
      readRatioTargetMet: !degradedFallbackUsed,
      secretsStrippedCount: totalSecretsStripped,
      secretPlaceholder: F50_SECRET_PLACEHOLDER,
      endpoints,
      openApiSummary: {
        openapi: F50_CONTRACT.openApiVersion,
        info: {
          title: `Promoted API for ${input.appOrigin}`,
          version: "1.0.0",
        },
        servers: [{ url: input.appOrigin }],
        paths: openApiPaths,
      },
      r03WorkflowNode: {
        nodeType: F50_CONTRACT.workflowNodeType,
        workflowId: input.workflowId ?? `wf-${id}`,
        endpointCount: discoveredEndpoints,
        readEndpoints: readEndpointsCount,
        writeEndpoints: writeEndpointsCount,
        authRef: F50_SECRET_PLACEHOLDER,
      },
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, tenantId, input.idempotencyKey, payloadHash, status);

    const record: HarApiPromotionRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      appOrigin: input.appOrigin,
      discoveredEndpoints,
      promotedReadRatio,
      secretsStrippedCount: totalSecretsStripped,
      promotionReceiptHmac,
      status,
      version: 1,
      payload: sanitizedPayload,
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
      featureId: F50_FEATURE_ID,
      operation: "r15.f50.har_promotion.discover",
      units: 1,
      latencyMs: Math.max(0.1, Number((performance.now() - startMs).toFixed(2))),
    });
    this.spanBuffer.record({
      featureId: F50_FEATURE_ID,
      operation: "r15.f50.har_promotion.discover",
      tenantId,
      status: "ok",
      durationMs: Math.max(0.1, Number((performance.now() - startMs).toFixed(2))),
      attributes: { appOrigin: input.appOrigin, discoveredEndpoints },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F50_EVENT_TYPE, `/tenants/${tenantId}/${F50_FEATURE_ID}`, tenantId, {
        id,
        appOrigin: input.appOrigin,
        discoveredEndpoints,
        promotedReadRatio,
        secretsStrippedCount: totalSecretsStripped,
        status,
      }),
    };
  }

  getById(tenantId: string, id: string): HarApiPromotionRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: HarApiPromotionRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    notes?: string,
  ): { record: HarApiPromotionRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = {
      ...existing.result,
      ...(notes !== undefined ? { notes } : {}),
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
      featureId: F50_FEATURE_ID,
      status: "ok",
      targetPromotedReadRatio: F50_CONTRACT.targetPromotedReadRatio,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
