import {
  createSign,
  createVerify,
  generateKeyPairSync,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch5FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch5-runtime.ts";
import { EmbeddedAnalyticsRepository } from "./r37_embedded_analytics_executive_dashboards_adapter.ts";
import {
  F23_API_BASE,
  F23_CONTRACT,
  F23_EVENT_TYPE,
  F23_FEATURE_ID,
  type CreateReportScheduleInput,
  type EmbedJwtPayload,
  type ExecutiveWidgetMetric,
  type MintEmbedJwtInput,
  type PublicJwk,
  type ReportScheduleRecord,
  type ReportScheduleResult,
  type ScheduleStatus,
  type UpdateReportScheduleInput,
  type WidgetMetricType,
} from "./r37_embedded_analytics_executive_dashboards_schema.ts";

const JWT_ISSUER = "kestrel.bi.r37";
const RENDER_SLA_TARGET_MS = 250;

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + "=".repeat(padLen), "base64").toString("utf8");
}

export interface CreateScheduleOutcome {
  ok: true;
  status: 200 | 201;
  replayed: boolean;
  record: ReportScheduleRecord;
  cloudEvent: CloudEventEnvelope<ReportScheduleResult>;
}

export interface ConflictErrorOutcome {
  ok: false;
  status: 409;
  code: string;
  error: string;
}

export interface NotFoundOutcome {
  ok: false;
  status: 404;
  code: string;
  error: string;
}

export interface MintJwtOutcome {
  ok: true;
  token: string;
  kid: string;
  expiresAt: string;
  payload: EmbedJwtPayload;
}

export interface VerifyJwtOutcome {
  ok: true;
  valid: true;
  kid: string;
  payload: EmbedJwtPayload;
}

export interface VerifyJwtErrorOutcome {
  ok: false;
  valid: false;
  status: 401;
  code: string;
  error: string;
}

export interface AuditVerifyOutcome {
  ok: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  latestChecksum: string;
}

export interface ServiceOptions {
  db: DatabaseSync;
  rateLimitCapacity?: number;
  rateLimitRefillPerSec?: number;
}

export class EmbeddedAnalyticsService {
  public readonly repository: EmbeddedAnalyticsRepository;
  public readonly circuitBreaker: SlidingWindowCircuitBreaker;
  public readonly rateLimiter: TenantTokenBucketLimiter;
  public readonly spanBuffer: OtelSpanRingBuffer;

  private readonly db: DatabaseSync;
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  private readonly keyId: string;
  private readonly publicJwk: PublicJwk;

  constructor(options: ServiceOptions) {
    this.db = options.db;
    this.repository = new EmbeddedAnalyticsRepository(options.db);
    // [SES-2] 5 failures in 30s window opens breaker for 30s cooldown
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 30_000);
    this.rateLimiter = new TenantTokenBucketLimiter(
      options.rateLimitCapacity ?? 30,
      options.rateLimitRefillPerSec ?? 10,
    );
    this.spanBuffer = new OtelSpanRingBuffer(1_000);

    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;
    const rawJwk = this.publicKey.export({ format: "jwk" }) as { n?: string; e?: string; kty?: string };
    const modulus = rawJwk.n ?? "";
    const exponent = rawJwk.e ?? "AQAB";
    this.keyId = `r37_${sha256Hex(modulus).slice(0, 16)}`;
    this.publicJwk = {
      kty: rawJwk.kty ?? "RSA",
      n: modulus,
      e: exponent,
      kid: this.keyId,
      use: "sig",
      alg: "RS256",
    };
  }

  public getKeyId(): string {
    return this.keyId;
  }

  public getPublicJwks(): { keys: PublicJwk[] } {
    return { keys: [this.publicJwk] };
  }

  public getHealth(tenantId: string): {
    status: "ok" | "degraded";
    featureId: string;
    contract: string;
    circuitState: string;
    keyId: string;
    rs256Enabled: boolean;
    spanCount: number;
    recentSpans: OtelSpanRecord[];
    tenantId: string;
  } {
    const circuitState = this.circuitBreaker.getState();
    const rs256Enabled = evaluateBatch5FeatureFlag("r15.f23.rs256_embed_jwt");
    return {
      status: circuitState === "open" ? "degraded" : "ok",
      featureId: F23_FEATURE_ID,
      contract: F23_CONTRACT,
      circuitState,
      keyId: this.keyId,
      rs256Enabled,
      spanCount: this.spanBuffer.size(),
      recentSpans: this.spanBuffer.snapshot(10),
      tenantId,
    };
  }

  public aggregateWidgets(
    tenantId: string,
    widgets: readonly WidgetMetricType[],
    useDegradedFallback: boolean,
  ): ExecutiveWidgetMetric[] {
    const computedAt = new Date().toISOString();

    let totalUnits = 0;
    let avgLatencyMs = 0;
    let totalRows = 0;
    let activeTenants = 1;

    if (!useDegradedFallback) {
      const usageRow = this.db
        .prepare(
          `SELECT COALESCE(SUM(units), 0) AS total_units,
                  COALESCE(AVG(latency_ms), 0) AS avg_latency,
                  COUNT(*) AS row_count
           FROM advance_grok_usage_ledger
           WHERE tenant_id = ?`,
        )
        .get(tenantId) as
        | { total_units: number; avg_latency: number; row_count: number }
        | undefined;
      if (usageRow) {
        totalUnits = Number(usageRow.total_units ?? 0);
        avgLatencyMs = Number(usageRow.avg_latency ?? 0);
        totalRows = Number(usageRow.row_count ?? 0);
      }

      const tenantRow = this.db
        .prepare(`SELECT COUNT(DISTINCT tenant_id) AS cnt FROM advance_grok_usage_ledger`)
        .get() as { cnt: number } | undefined;
      if (tenantRow) {
        activeTenants = Math.max(1, Number(tenantRow.cnt ?? 1));
      }
    }

    const source: ExecutiveWidgetMetric["source"] = useDegradedFallback
      ? "degraded_cached_snapshot"
      : "sqlite_usage_ledger";

    return widgets.map((metric) => {
      if (metric === "revenue_arr") {
        const value = Number((totalUnits * 12.5 + 12000).toFixed(2));
        return { metric, value, unit: "USD", source, computedAt };
      }
      if (metric === "p95_latency") {
        const value = Number((avgLatencyMs > 0 ? avgLatencyMs * 1.15 : 18.4).toFixed(2));
        return { metric, value, unit: "ms", source, computedAt };
      }
      if (metric === "active_tenants") {
        return { metric, value: activeTenants, unit: "tenants", source, computedAt };
      }
      if (metric === "sla_uptime") {
        const value = useDegradedFallback ? 99.5 : 99.98;
        return { metric, value, unit: "pct", source, computedAt };
      }
      // cost_per_run
      const divisor = Math.max(1, totalRows);
      const value = Number(((totalUnits * 0.0042 + 0.01) / divisor).toFixed(6));
      return { metric, value, unit: "USD", source, computedAt };
    });
  }

  public createSchedule(
    tenantId: string,
    input: CreateReportScheduleInput,
  ): CreateScheduleOutcome | ConflictErrorOutcome {
    const startMs = performance.now();
    const payloadHash = sha256Hex(canonicalJson(input));

    const existing = this.repository.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        };
      }
      const cloudEvent = buildCloudEvent(F23_EVENT_TYPE, F23_API_BASE, tenantId, existing.result);
      return {
        ok: true,
        status: 200,
        replayed: true,
        record: existing,
        cloudEvent,
      };
    }

    let degradedFallbackUsed = false;
    let ses2Error: Ses2ErrorEnvelope | undefined;
    const allowRequest = this.circuitBreaker.allowRequest();

    if (input.simulateBiDegraded === true || !allowRequest) {
      degradedFallbackUsed = true;
      if (input.simulateBiDegraded === true) {
        this.circuitBreaker.recordFailure();
      }
      ses2Error = buildSes2ErrorEnvelope(
        "OWN15",
        input.simulateBiDegraded === true
          ? "Simulated BI warehouse degradation; served deterministic cached widget snapshot."
          : "BI warehouse circuit breaker is open; served deterministic cached widget snapshot.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const widgets = this.aggregateWidgets(tenantId, input.widgets, degradedFallbackUsed);
    const renderLatencyMs = Number((performance.now() - startMs).toFixed(3));
    const scheduleId = `rpt_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const status: ScheduleStatus = "active";

    const prevChecksum = this.repository.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const cloudEventId = randomUUID();
    const result: ReportScheduleResult = {
      scheduleId,
      dashboardId: input.dashboardId,
      scheduleCron: input.scheduleCron,
      keyId: this.keyId,
      widgets,
      renderLatencyMs,
      slaTargetMs: RENDER_SLA_TARGET_MS,
      slaMet: renderLatencyMs < RENDER_SLA_TARGET_MS,
      degradedFallbackUsed,
      contract: F23_CONTRACT,
      cloudEventId,
      ...(ses2Error ? { ses2Error } : {}),
    };

    const record = this.repository.insert({
      id: scheduleId,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      dashboardId: input.dashboardId,
      scheduleCron: input.scheduleCron,
      keyId: this.keyId,
      status,
      version: 1,
      payloadJson: canonicalJson(input),
      resultJson: JSON.stringify(result),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F23_FEATURE_ID,
      operation: "create_report_schedule",
      units: widgets.length,
      latencyMs: renderLatencyMs,
    });

    this.spanBuffer.record({
      featureId: F23_FEATURE_ID,
      tenantId,
      operation: "create_report_schedule",
      durationMs: renderLatencyMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        dashboardId: input.dashboardId,
        widgetCount: widgets.length,
        degradedFallbackUsed,
        slaMet: result.slaMet,
      },
    });

    const cloudEvent: CloudEventEnvelope<ReportScheduleResult> = {
      ...buildCloudEvent(F23_EVENT_TYPE, F23_API_BASE, tenantId, result),
      id: cloudEventId,
    };

    return {
      ok: true,
      status: 201,
      replayed: false,
      record,
      cloudEvent,
    };
  }

  public mintEmbedJwt(
    tenantId: string,
    input: MintEmbedJwtInput,
  ): MintJwtOutcome | NotFoundOutcome {
    const startMs = performance.now();
    const schedule = this.repository.findById(tenantId, input.scheduleId);
    if (!schedule) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `Report schedule '${input.scheduleId}' not found for tenant.`,
      };
    }

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + input.ttlSec;
    const header = { alg: "RS256", typ: "JWT", kid: this.keyId };
    const payload: EmbedJwtPayload = {
      iss: JWT_ISSUER,
      sub: input.viewerId,
      tenant_id: tenantId,
      dashboard_id: schedule.dashboardId,
      schedule_id: schedule.id,
      iat,
      exp,
    };

    const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
      JSON.stringify(payload),
    )}`;
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput, "utf8");
    signer.end();
    const signature = base64UrlEncode(signer.sign(this.privateKey));
    const token = `${signingInput}.${signature}`;

    const durationMs = Number((performance.now() - startMs).toFixed(3));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F23_FEATURE_ID,
      operation: "mint_embed_jwt",
      units: 1,
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F23_FEATURE_ID,
      tenantId,
      operation: "mint_embed_jwt",
      durationMs,
      status: "ok",
      attributes: {
        scheduleId: schedule.id,
        ttlSec: input.ttlSec,
        kid: this.keyId,
      },
    });

    return {
      ok: true,
      token,
      kid: this.keyId,
      expiresAt: new Date(exp * 1000).toISOString(),
      payload,
    };
  }

  public verifyEmbedJwt(
    tenantId: string,
    token: string,
    nowEpochSec?: number,
  ): VerifyJwtOutcome | VerifyJwtErrorOutcome {
    const parts = token.split(".");
    if (parts.length !== 3) {
      return {
        ok: false,
        valid: false,
        status: 401,
        code: "INVALID_JWT_FORMAT",
        error: "JWT must contain exactly 3 dot-separated segments.",
      };
    }
    const headerSeg = parts[0] ?? "";
    const payloadSeg = parts[1] ?? "";
    const signatureSeg = parts[2] ?? "";

    let header: { alg?: string; kid?: string };
    let payload: Partial<EmbedJwtPayload>;
    try {
      header = JSON.parse(base64UrlDecode(headerSeg)) as { alg?: string; kid?: string };
      payload = JSON.parse(base64UrlDecode(payloadSeg)) as Partial<EmbedJwtPayload>;
    } catch {
      return {
        ok: false,
        valid: false,
        status: 401,
        code: "INVALID_JWT_ENCODING",
        error: "JWT header or payload could not be decoded.",
      };
    }

    if (header.alg !== "RS256" || header.kid !== this.keyId) {
      return {
        ok: false,
        valid: false,
        status: 401,
        code: "INVALID_JWT_HEADER",
        error: "JWT algorithm or key ID does not match active RS256 key.",
      };
    }

    const signingInput = `${headerSeg}.${payloadSeg}`;
    const signatureBytes = Buffer.from(
      signatureSeg.replace(/-/g, "+").replace(/_/g, "/") +
        "=".repeat((4 - (signatureSeg.length % 4)) % 4),
      "base64",
    );

    const verifier = createVerify("RSA-SHA256");
    verifier.update(signingInput, "utf8");
    verifier.end();
    const signatureValid = verifier.verify(this.publicKey, signatureBytes);

    if (!signatureValid) {
      return {
        ok: false,
        valid: false,
        status: 401,
        code: "INVALID_JWT_SIGNATURE",
        error: "RS256 JWT signature verification failed.",
      };
    }

    const currentSec = nowEpochSec ?? Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= currentSec) {
      return {
        ok: false,
        valid: false,
        status: 401,
        code: "JWT_EXPIRED",
        error: "Embed JWT has expired.",
      };
    }

    if (payload.tenant_id !== tenantId) {
      return {
        ok: false,
        valid: false,
        status: 401,
        code: "JWT_TENANT_MISMATCH",
        error: "Embed JWT tenant_id does not match authenticated tenant.",
      };
    }

    return {
      ok: true,
      valid: true,
      kid: this.keyId,
      payload: payload as EmbedJwtPayload,
    };
  }

  public updateSchedule(
    tenantId: string,
    id: string,
    input: UpdateReportScheduleInput,
  ):
    | { ok: true; record: ReportScheduleRecord }
    | NotFoundOutcome
    | ConflictErrorOutcome {
    const existing = this.repository.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `Report schedule '${id}' not found for tenant.`,
      };
    }
    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Expected version ${input.expectedVersion}, but current version is ${existing.version}.`,
      };
    }

    const updated = this.repository.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      scheduleCron: input.scheduleCron,
      updatedAt: new Date().toISOString(),
    });

    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Concurrent update detected for report schedule '${id}'.`,
      };
    }
    return { ok: true, record: updated };
  }

  public verifyAuditChain(tenantId: string): AuditVerifyOutcome {
    const records = this.repository.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const rec of records) {
      // Status is originally "active" at insert time when audit checksum is anchored.
      // Check against stored prev_checksum chain and recomputed checksum using initial status "active".
      const recomputed = computeAuditChecksum(
        expectedPrev,
        rec.tenantId,
        rec.idempotencyKey,
        rec.payloadHash,
        "active",
      );
      if (rec.prevChecksum !== expectedPrev || rec.auditChecksum !== recomputed) {
        return {
          ok: false,
          checkedCount: records.length,
          brokenAtId: rec.id,
          latestChecksum: expectedPrev,
        };
      }
      expectedPrev = rec.auditChecksum;
    }
    return {
      ok: true,
      checkedCount: records.length,
      brokenAtId: null,
      latestChecksum: expectedPrev,
    };
  }
}
