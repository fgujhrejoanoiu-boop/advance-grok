import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch7FeatureFlag,
  GENESIS_CHECKSUM,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch7-runtime.ts";
import { I18nComplianceRepository } from "./full_i18n_rtl_regional_compliance_pack_adapter.ts";
import {
  F33_API_BASE,
  F33_EVENT_TYPE,
  F33_FEATURE_ID,
  F33_MAX_GZIP_BYTES,
  type AuditVerificationResult,
  type BundleStatus,
  type CompliancePolicyPack,
  type ComplianceRegime,
  type CreateI18nBundleInput,
  type FormatIcuMessageInput,
  type FormatIcuMessageResult,
  type I18nBundleRecord,
  type I18nBundleResult,
  type I18nBundleRow,
  type TextDirection,
  type UpdateI18nBundleInput,
} from "./full_i18n_rtl_regional_compliance_pack_schema.ts";

const RTL_LANGUAGE_CODES = new Set<string>(["ar", "he", "fa", "ur"]);

const COMPLIANCE_POLICY_PACKS: Readonly<Record<ComplianceRegime, CompliancePolicyPack>> = {
  GDPR: {
    regime: "GDPR",
    consentBannerRequired: true,
    consentMode: "opt-in",
    retentionDays: 365,
    dataResidencyRegion: "eu-central-1",
    requiresDpoContact: true,
    rightToErasure: true,
    noticeSummary: "EU GDPR explicit opt-in consent, DPO contact, and 365-day retention policy.",
  },
  DPDP: {
    regime: "DPDP",
    consentBannerRequired: true,
    consentMode: "opt-in",
    retentionDays: 365,
    dataResidencyRegion: "ap-south-1",
    requiresDpoContact: true,
    rightToErasure: true,
    noticeSummary: "India DPDP Act verifiable consent, grievance officer, and regional residency.",
  },
  CCPA: {
    regime: "CCPA",
    consentBannerRequired: true,
    consentMode: "opt-out",
    retentionDays: 730,
    dataResidencyRegion: "us-west-2",
    requiresDpoContact: false,
    rightToErasure: true,
    noticeSummary: "California CCPA/CPRA opt-out of sale/sharing and consumer deletion rights.",
  },
  LGPD: {
    regime: "LGPD",
    consentBannerRequired: true,
    consentMode: "opt-in",
    retentionDays: 365,
    dataResidencyRegion: "sa-east-1",
    requiresDpoContact: true,
    rightToErasure: true,
    noticeSummary: "Brazil LGPD lawful basis notice, DPO (Encarregado), and data subject rights.",
  },
  GLOBAL: {
    regime: "GLOBAL",
    consentBannerRequired: false,
    consentMode: "notice-only",
    retentionDays: 365,
    dataResidencyRegion: "global-edge",
    requiresDpoContact: false,
    rightToErasure: true,
    noticeSummary: "Baseline global privacy notice with standard data subject deletion support.",
  },
};

export function resolveLocaleDirection(locale: string): TextDirection {
  const baseLang = locale.split("-")[0]?.toLowerCase() ?? "en";
  return RTL_LANGUAGE_CODES.has(baseLang) ? "rtl" : "ltr";
}

export function resolveCompliancePolicyPack(regime: ComplianceRegime): CompliancePolicyPack {
  return COMPLIANCE_POLICY_PACKS[regime];
}

export function measureMessagesGzipBytes(messages: Record<string, string>): number {
  const serialized = canonicalJson(messages);
  return gzipSync(Buffer.from(serialized, "utf8")).byteLength;
}

function findMatchingBrace(input: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function parsePluralBranches(body: string): Map<string, string> {
  const branches = new Map<string, string>();
  let idx = 0;
  while (idx < body.length) {
    while (idx < body.length && /\s/.test(body[idx] ?? "")) {
      idx += 1;
    }
    if (idx >= body.length) break;
    let keyStart = idx;
    while (idx < body.length && !/[\s{]/.test(body[idx] ?? "")) {
      idx += 1;
    }
    const key = body.slice(keyStart, idx).trim();
    while (idx < body.length && /\s/.test(body[idx] ?? "")) {
      idx += 1;
    }
    if (body[idx] !== "{") break;
    const closeIdx = findMatchingBrace(body, idx);
    if (closeIdx === -1) break;
    const branchText = body.slice(idx + 1, closeIdx);
    if (key.length > 0) {
      branches.set(key, branchText);
    }
    idx = closeIdx + 1;
  }
  return branches;
}

export function extractIcuPlaceholders(template: string): string[] {
  const found = new Set<string>();
  let idx = 0;
  while (idx < template.length) {
    const openIdx = template.indexOf("{", idx);
    if (openIdx === -1) break;
    const closeIdx = findMatchingBrace(template, openIdx);
    if (closeIdx === -1) break;
    const inner = template.slice(openIdx + 1, closeIdx).trim();
    const commaIdx = inner.indexOf(",");
    const varName = (commaIdx === -1 ? inner : inner.slice(0, commaIdx)).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName)) {
      found.add(varName);
    }
    idx = closeIdx + 1;
  }
  return [...found];
}

export function formatIcuMessage(
  template: string,
  params: Record<string, string | number>,
  locale = "en-US",
): string {
  const pluralRules = new Intl.PluralRules(locale);
  let output = "";
  let idx = 0;

  while (idx < template.length) {
    const openIdx = template.indexOf("{", idx);
    if (openIdx === -1) {
      output += template.slice(idx);
      break;
    }
    output += template.slice(idx, openIdx);
    const closeIdx = findMatchingBrace(template, openIdx);
    if (closeIdx === -1) {
      output += template.slice(openIdx);
      break;
    }

    const inner = template.slice(openIdx + 1, closeIdx);
    const firstComma = inner.indexOf(",");
    if (firstComma === -1) {
      const key = inner.trim();
      const val = params[key];
      output += val !== undefined ? String(val) : `{${inner}}`;
    } else {
      const varName = inner.slice(0, firstComma).trim();
      const secondComma = inner.indexOf(",", firstComma + 1);
      if (secondComma === -1) {
        const val = params[varName];
        output += val !== undefined ? String(val) : `{${inner}}`;
      } else {
        const kind = inner.slice(firstComma + 1, secondComma).trim();
        const body = inner.slice(secondComma + 1);
        if (kind === "plural") {
          const rawVal = params[varName];
          const numVal = typeof rawVal === "number" ? rawVal : Number(rawVal);
          if (Number.isFinite(numVal)) {
            const branches = parsePluralBranches(body);
            const exactKey = `=${numVal}`;
            const ruleKey = pluralRules.select(numVal);
            const selected =
              branches.get(exactKey) ??
              branches.get(ruleKey) ??
              branches.get("other") ??
              "";
            const withNumber = selected.replaceAll("#", String(numVal));
            output += formatIcuMessage(withNumber, params, locale);
          } else {
            output += `{${inner}}`;
          }
        } else {
          const val = params[varName];
          output += val !== undefined ? String(val) : `{${inner}}`;
        }
      }
    }
    idx = closeIdx + 1;
  }

  return output;
}

function mapRowToRecord(row: I18nBundleRow): I18nBundleRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    locale: row.locale,
    direction: row.direction,
    complianceRegime: row.compliance_regime,
    gzipBytes: row.gzip_bytes,
    status: row.status,
    version: row.version,
    payload: JSON.parse(row.payload_json) as CreateI18nBundleInput,
    result: JSON.parse(row.result_json) as I18nBundleResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type ServiceOutcome<T> =
  | { ok: true; status: number; data: T }
  | {
      ok: false;
      status: number;
      code: string;
      error: string;
      retryAfterSec?: number;
      ses2?: Ses2ErrorEnvelope;
    };

export interface PublishBundleResponse {
  record: I18nBundleRecord;
  replayed: boolean;
  event: CloudEventEnvelope<{
    id: string;
    locale: string;
    direction: TextDirection;
    complianceRegime: ComplianceRegime;
    gzipBytes: number;
    auditChecksum: string;
    signature: string;
  }>;
  ses2Warning?: Ses2ErrorEnvelope;
}

export class I18nComplianceService {
  private readonly db: DatabaseSync;
  private readonly repo: I18nComplianceRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;
  private cachedSigningSecret: string | null = null;

  constructor(options: {
    db: DatabaseSync;
    env?: Record<string, string | undefined>;
    rateLimitCapacity?: number;
  }) {
    this.db = options.db;
    this.repo = new I18nComplianceRepository(options.db);
    this.breaker = new SlidingWindowCircuitBreaker(3, 30_000, 10_000);
    this.limiter = new TenantTokenBucketLimiter(options.rateLimitCapacity ?? 30, 1);
    this.spans = new OtelSpanRingBuffer(1_000);
    this.env = options.env ?? process.env;
  }

  private getSigningSecret(): string {
    if (this.cachedSigningSecret === null) {
      this.cachedSigningSecret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    }
    return this.cachedSigningSecret;
  }

  public getHealth(): {
    status: "ok" | "degraded";
    featureId: string;
    circuitState: string;
    flagEnabled: boolean;
    spanBufferSize: number;
    maxGzipBytes: number;
  } {
    const circuitState = this.breaker.getState();
    return {
      status: circuitState === "open" ? "degraded" : "ok",
      featureId: F33_FEATURE_ID,
      circuitState,
      flagEnabled: evaluateBatch7FeatureFlag("r15.f33.icu_rtl_compliance"),
      spanBufferSize: this.spans.size(),
      maxGzipBytes: F33_MAX_GZIP_BYTES,
    };
  }

  public formatMessage(tenantId: string, input: FormatIcuMessageInput): ServiceOutcome<FormatIcuMessageResult> {
    const startMs = Date.now();
    const rate = this.limiter.consume(tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Rate limit exceeded for i18n formatting.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const direction = resolveLocaleDirection(input.locale);
    const placeholders = extractIcuPlaceholders(input.template);
    const formatted = formatIcuMessage(input.template, input.params, input.locale);

    this.spans.record({
      featureId: F33_FEATURE_ID,
      operation: "format_icu_message",
      tenantId,
      status: "ok",
      durationMs: Math.max(0, Date.now() - startMs),
      attributes: {
        locale: input.locale,
        direction,
        placeholderCount: placeholders.length,
      },
    });

    return {
      ok: true,
      status: 200,
      data: {
        locale: input.locale,
        direction,
        formatted,
        placeholders,
      },
    };
  }

  public publishBundle(
    tenantId: string,
    input: CreateI18nBundleInput,
  ): ServiceOutcome<PublishBundleResponse> {
    const startMs = Date.now();
    const rate = this.limiter.consume(tenantId);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Tenant rate limit exceeded for i18n bundle publish.",
        retryAfterSec: rate.retryAfterSec,
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existingRow = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existingRow) {
      if (existingRow.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_KEY_CONFLICT",
          error: `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        };
      }
      const record = mapRowToRecord(existingRow);
      const event = buildCloudEvent(F33_EVENT_TYPE, F33_API_BASE, tenantId, {
        id: record.id,
        locale: record.locale,
        direction: record.direction,
        complianceRegime: record.complianceRegime,
        gzipBytes: record.gzipBytes,
        auditChecksum: record.auditChecksum,
        signature: hmacSha256Hex(this.getSigningSecret(), record.auditChecksum),
      });
      return {
        ok: true,
        status: 200,
        data: { record, replayed: true, event },
      };
    }

    const gzipBytes = measureMessagesGzipBytes(input.messages);
    if (gzipBytes > F33_MAX_GZIP_BYTES) {
      this.spans.record({
        featureId: F33_FEATURE_ID,
        operation: "publish_bundle",
        tenantId,
        status: "error",
        durationMs: Math.max(0, Date.now() - startMs),
        attributes: {
          locale: input.locale,
          gzipBytes,
          limitBytes: F33_MAX_GZIP_BYTES,
        },
      });
      return {
        ok: false,
        status: 400,
        code: "BUNDLE_EXCEEDS_15KB_GZIP_LIMIT",
        error: `Compressed bundle size (${gzipBytes} bytes) exceeds the ${F33_MAX_GZIP_BYTES} byte (15KB) gzipped SLA limit.`,
      };
    }

    const direction = resolveLocaleDirection(input.locale);
    const compliancePolicy = resolveCompliancePolicyPack(input.complianceRegime);
    const extractedPlaceholders: Record<string, string[]> = {};
    for (const [key, template] of Object.entries(input.messages)) {
      extractedPlaceholders[key] = extractIcuPlaceholders(template);
    }

    const flagEnabled = evaluateBatch7FeatureFlag("r15.f33.icu_rtl_compliance");
    const forceDegraded = input.simulateI18nDegraded === true;
    const circuitBlocked = !this.breaker.allowRequest();
    const degradedFallbackUsed = forceDegraded || circuitBlocked;
    let ses2Warning: Ses2ErrorEnvelope | undefined;

    if (degradedFallbackUsed) {
      this.breaker.recordFailure();
      ses2Warning = buildSes2ErrorEnvelope(
        "CORE_F33",
        forceDegraded
          ? "Simulated i18n translation backend degradation; served deterministic fallback metadata."
          : "i18n circuit breaker is open; served deterministic fallback metadata.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.breaker.recordSuccess();
    }

    const status: BundleStatus = degradedFallbackUsed ? "draft" : "published";
    const result: I18nBundleResult = {
      messageCount: Object.keys(input.messages).length,
      extractedPlaceholders,
      gzipBytes,
      maxGzipBytes: F33_MAX_GZIP_BYTES,
      slaMet: gzipBytes <= F33_MAX_GZIP_BYTES,
      direction,
      compliancePolicy,
      featureFlagEnabled: flagEnabled,
      degradedFallbackUsed,
      ...(degradedFallbackUsed ? { fallbackLocale: "en-US" } : {}),
    };

    const id = `i18n_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );
    const nowIso = new Date().toISOString();

    const row = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      locale: input.locale,
      direction,
      complianceRegime: input.complianceRegime,
      gzipBytes,
      status,
      payloadJson: canonicalJson(input),
      resultJson: canonicalJson(result),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const durationMs = Math.max(0, Date.now() - startMs);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F33_FEATURE_ID,
      operation: "publish_bundle",
      units: Math.max(1, result.messageCount),
      latencyMs: durationMs,
    });

    this.spans.record({
      featureId: F33_FEATURE_ID,
      operation: "publish_bundle",
      tenantId,
      status: degradedFallbackUsed ? "degraded" : "ok",
      durationMs,
      attributes: {
        locale: input.locale,
        direction,
        complianceRegime: input.complianceRegime,
        gzipBytes,
        degradedFallbackUsed,
      },
    });

    const record = mapRowToRecord(row);
    const event = buildCloudEvent(F33_EVENT_TYPE, F33_API_BASE, tenantId, {
      id: record.id,
      locale: record.locale,
      direction: record.direction,
      complianceRegime: record.complianceRegime,
      gzipBytes: record.gzipBytes,
      auditChecksum: record.auditChecksum,
      signature: hmacSha256Hex(this.getSigningSecret(), record.auditChecksum),
    });

    return {
      ok: true,
      status: 201,
      data: {
        record,
        replayed: false,
        event,
        ...(ses2Warning ? { ses2Warning } : {}),
      },
    };
  }

  public listBundles(tenantId: string, limit = 50, locale?: string): I18nBundleRecord[] {
    return this.repo.listByTenant(tenantId, limit, locale).map(mapRowToRecord);
  }

  public getBundle(tenantId: string, id: string): ServiceOutcome<I18nBundleRecord> {
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `i18n bundle '${id}' not found.`,
      };
    }
    return { ok: true, status: 200, data: mapRowToRecord(row) };
  }

  public updateBundle(
    tenantId: string,
    id: string,
    input: UpdateI18nBundleInput,
  ): ServiceOutcome<I18nBundleRecord> {
    const outcome = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      updatedAt: new Date().toISOString(),
    });
    if (!outcome.ok) {
      if (outcome.reason === "not_found") {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          error: `i18n bundle '${id}' not found.`,
        };
      }
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Version conflict updating i18n bundle '${id}'. Expected version ${input.expectedVersion}.`,
      };
    }
    return { ok: true, status: 200, data: mapRowToRecord(outcome.row) };
  }

  public deleteBundle(tenantId: string, id: string): ServiceOutcome<{ deleted: true; id: string }> {
    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `i18n bundle '${id}' not found.`,
      };
    }
    return { ok: true, status: 200, data: { deleted: true, id } };
  }

  public verifyAuditChain(tenantId?: string): AuditVerificationResult {
    const rows = this.repo.listAllForAudit(tenantId);
    const lastChecksumByTenant = new Map<string, string>();

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;
      const expectedPrev = lastChecksumByTenant.get(row.tenant_id) ?? GENESIS_CHECKSUM;
      if (row.prev_checksum !== expectedPrev) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtId: row.id,
          reason: `prev_checksum mismatch for row '${row.id}'.`,
        };
      }
      const expectedAudit = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (row.audit_checksum !== expectedAudit) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtId: row.id,
          reason: `audit_checksum mismatch for row '${row.id}'.`,
        };
      }
      lastChecksumByTenant.set(row.tenant_id, row.audit_checksum);
    }

    return {
      valid: true,
      checkedCount: rows.length,
      brokenAtId: null,
      reason: null,
    };
  }
}
