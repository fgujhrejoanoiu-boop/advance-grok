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
} from "../../server/prod/batch13-runtime.ts";
import { CdpCloudGridRepository } from "./drop_in_playwright_puppeteer_cdp_cloud_grid_adapter.ts";
import {
  F62_CONTRACT,
  F62_EVENT_TYPE,
  F62_FEATURE_ID,
  type CdpGridSessionRecord,
  type CreateCdpGridSessionInput,
} from "./drop_in_playwright_puppeteer_cdp_cloud_grid_schema.ts";

export class CdpCloudGridService {
  private readonly db: DatabaseSync;
  private readonly repo: CdpCloudGridRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new CdpCloudGridRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signReceipt(tenantId: string, wssEndpoint: string, mtlsFingerprintSha256: string): string {
    return hmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${wssEndpoint}:${mtlsFingerprintSha256}`,
    );
  }

  verifyReceipt(
    tenantId: string,
    wssEndpoint: string,
    mtlsFingerprintSha256: string,
    receiptHex: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${wssEndpoint}:${mtlsFingerprintSha256}`,
      receiptHex,
    );
  }

  provisionSession(
    tenantId: string,
    input: CreateCdpGridSessionInput,
    actorKeyHint?: string,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: CdpGridSessionRecord;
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
        event: buildCloudEvent(F62_EVENT_TYPE, `/tenants/${tenantId}/${F62_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    // Protocol compatibility check between client SDK and requested browser engine
    const supportedEngines = F62_CONTRACT.compatibilityMatrix[input.clientSdk] ?? [];
    if (!supportedEngines.includes(input.browserEngine)) {
      return {
        status: 400,
        error: "PROTOCOL_ENGINE_INCOMPATIBLE",
        ses2: buildSes2ErrorEnvelope(
          "VALIDATION_ERROR",
          `Client SDK '${input.clientSdk}' does not support browser engine '${input.browserEngine}'`,
          { retryable: false, degradedFallbackUsed: false },
        ),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "CDP_GRID_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope(
          "CIRCUIT_OPEN",
          "CDP cloud grid proxy circuit breaker is open",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    const sessionId = `f62-${randomUUID()}`;
    const wssEndpoint = `${F62_CONTRACT.wssOrigin}/cdp/${sessionId}?sdk=${input.clientSdk}`;

    // Compute SHA-256 mTLS client cert fingerprint or derive from API key identity when no PEM provided
    const authMode = input.mtlsCertPem ? "mtls_client_cert" : "api_key_derived";
    const mtlsFingerprintSha256 = input.mtlsCertPem
      ? sha256Hex(input.mtlsCertPem.trim())
      : sha256Hex(`api-key-mtls:${tenantId}:${actorKeyHint ?? "default"}`);

    // Transparent WebSocket drop recovery with session continuity token
    let reconnectCount = 0;
    let degradedFallbackUsed = false;
    let sessionContinuityToken: string | null = null;
    let status = "provisioned";

    if (input.simulateWsDrop) {
      if (input.reconnectPolicy.maxRetries >= 1) {
        reconnectCount = 1;
        sessionContinuityToken = sha256Hex(`continuity:${tenantId}:${sessionId}:${reconnectCount}`);
        status = "reconnected";
        this.circuitBreaker.recordSuccess();
      } else {
        this.circuitBreaker.recordFailure();
        degradedFallbackUsed = true;
        return {
          status: 503,
          error: "WS_DROP_UNRECOVERABLE",
          ses2: buildSes2ErrorEnvelope(
            "UPSTREAM_ERROR",
            "Simulated WebSocket drop could not recover with maxRetries=0",
            { retryable: true, degradedFallbackUsed: true },
          ),
        };
      }
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const protocolVersion =
      input.clientSdk === "selenium-bidi" ? "WebDriver-BiDi-1.0" : "CDP-1.3";
    const gridReceiptHmac = this.signReceipt(tenantId, wssEndpoint, mtlsFingerprintSha256);
    const durationMs = Math.max(0.1, Number((performance.now() - startMs).toFixed(2)));
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: CdpGridSessionRecord = {
      id: sessionId,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      clientSdk: input.clientSdk,
      wssEndpoint,
      mtlsFingerprintSha256,
      reconnectCount,
      gridReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        browserEngine: input.browserEngine,
        targetOrigin: input.targetOrigin,
        protocolVersion,
        authMode,
        reconnectPolicy: input.reconnectPolicy,
        wsDropRecovered: Boolean(input.simulateWsDrop && reconnectCount > 0),
        sessionContinuityToken,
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
      featureId: F62_FEATURE_ID,
      operation: "r15.f62.cdp_grid.provision",
      units: 1,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F62_FEATURE_ID,
      operation: "r15.f62.cdp_grid.provision",
      tenantId,
      status: "ok",
      durationMs,
      attributes: {
        clientSdk: input.clientSdk,
        browserEngine: input.browserEngine,
        reconnectCount,
      },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F62_EVENT_TYPE, `/tenants/${tenantId}/${F62_FEATURE_ID}`, tenantId, {
        id: sessionId,
        clientSdk: input.clientSdk,
        wssEndpoint,
        reconnectCount,
        status,
      }),
    };
  }

  getById(tenantId: string, id: string): CdpGridSessionRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: CdpGridSessionRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    notes?: string,
  ): { record: CdpGridSessionRecord } | { status: 404 | 409; error: string } {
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
      featureId: F62_FEATURE_ID,
      status: "ok",
      wssOrigin: F62_CONTRACT.wssOrigin,
      supportedSdks: F62_CONTRACT.supportedSdks,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
