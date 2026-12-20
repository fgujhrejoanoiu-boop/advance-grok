import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateLocalFeatureFlag,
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
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
  type SseFrame,
} from "../../server/prod/batch2-runtime.ts";
import { PerSitePolicyRepository } from "./per_site_rebac_action_policy_engine_adapter.ts";
import {
  F07_API_BASE,
  F07_EVENT_TYPE,
  F07_FEATURE_ID,
  type AuditChainVerificationResult,
  type CreatePerSitePolicyInput,
  type CreateSiteRuleInput,
  type DispatchDeliveryResult,
  type DispatchPolicyWebhookInput,
  type PerSiteAction,
  type PerSiteDeliveryRecord,
  type PerSiteDeliveryRow,
  type PerSitePolicyEventData,
  type PerSitePolicyRecord,
  type PerSitePolicyResultPayload,
  type PerSitePolicyRow,
  type PerSiteRuleRecord,
  type PerSiteRuleRow,
  type PolicyEffect,
  type PolicyStatus,
  type PrincipalRole,
  type SiteRuleAction,
  type UpdatePerSitePolicyInput,
} from "./per_site_rebac_action_policy_engine_schema.ts";

export type ServiceResult<T> =
  | { ok: true; status: 200 | 201; data: T }
  | {
      ok: false;
      status: 400 | 404 | 409 | 429 | 500 | 503;
      code: string;
      error: string;
      retryAfterSec?: number;
      ses2Envelope?: Ses2ErrorEnvelope;
    };

export interface PerSitePolicyServiceDeps {
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
  spanBuffer?: OtelSpanRingBuffer;
  featureFlags?: Readonly<Record<string, boolean>>;
}

export interface RebacEvaluation {
  effect: PolicyEffect;
  reason: string;
  matchedRuleId?: string;
  matchedSitePattern?: string;
}

export function extractTargetOrigin(targetUrl: string): string {
  try {
    return new URL(targetUrl).origin.toLowerCase();
  } catch {
    return targetUrl.trim().toLowerCase();
  }
}

export function matchSitePattern(siteOrigin: string, sitePattern: string): boolean {
  const normalizedPattern = sitePattern.trim().toLowerCase();
  if (normalizedPattern === "*") {
    return true;
  }

  let parsedSite: URL;
  try {
    parsedSite = new URL(siteOrigin.trim());
  } catch {
    return false;
  }

  const normalizedOrigin = parsedSite.origin.toLowerCase();
  if (normalizedOrigin === normalizedPattern) {
    return true;
  }

  const wildcardMatch = /^(https?:\/\/)?\*\.([^/:]+)(?::(\d+))?$/.exec(normalizedPattern);
  if (!wildcardMatch) {
    return false;
  }

  const patternScheme = wildcardMatch[1];
  const baseDomain = wildcardMatch[2];
  const patternPort = wildcardMatch[3];

  if (patternScheme && `${parsedSite.protocol.toLowerCase()}//` !== patternScheme) {
    return false;
  }

  if (patternPort !== undefined && parsedSite.port !== patternPort) {
    return false;
  }

  const hostname = parsedSite.hostname.toLowerCase();
  return hostname.endsWith(`.${baseDomain}`) && hostname.length > baseDomain.length + 1;
}

function actionMatchesRule(policyAction: PerSiteAction, ruleAction: string): boolean {
  if (policyAction === ruleAction) return true;
  if (policyAction === "submit_form" && ruleAction === "submit") return true;
  if (policyAction === "submit" && ruleAction === "submit_form") return true;
  return false;
}

export function evaluateRebacActionPolicy(
  principalRole: PrincipalRole,
  action: PerSiteAction,
): RebacEvaluation {
  if (principalRole === "viewer") {
    if (action === "read") {
      return {
        effect: "allow",
        reason: "Viewer role is permitted read-only site inspection.",
      };
    }
    return {
      effect: "deny",
      reason: `Viewer role is denied mutating or privileged action '${action}'.`,
    };
  }

  if (principalRole === "operator") {
    if (action === "payment" || action === "delete") {
      return {
        effect: "require_hitl",
        reason: `Operator role requires human-in-the-loop approval for high-risk action '${action}'.`,
      };
    }
    return {
      effect: "allow",
      reason: `Operator role is permitted standard site action '${action}'.`,
    };
  }

  if (action === "payment") {
    return {
      effect: "require_hitl",
      reason: "Admin payment actions require explicit human-in-the-loop confirmation.",
    };
  }

  return {
    effect: "allow",
    reason: `Admin role is authorized for site action '${action}'.`,
  };
}

export function computeExponentialJitterBackoffMs(maxRetries: number, seedHex: string): number[] {
  const schedule: number[] = [];
  const safeRetries = Math.max(1, Math.min(5, Math.trunc(maxRetries)));
  for (let attempt = 1; attempt <= safeRetries; attempt += 1) {
    const baseMs = 250 * 2 ** (attempt - 1);
    const sliceStart = ((attempt - 1) * 4) % Math.max(4, seedHex.length - 4);
    const parsed = Number.parseInt(seedHex.slice(sliceStart, sliceStart + 4), 16);
    const jitterBound = Math.max(1, Math.floor(baseMs * 0.25));
    const jitterMs = Number.isFinite(parsed) ? parsed % jitterBound : 0;
    schedule.push(baseMs + jitterMs);
  }
  return schedule;
}

function mapDeliveryRow(row: PerSiteDeliveryRow): PerSiteDeliveryRecord {
  return {
    deliveryId: row.delivery_id,
    policyId: row.policy_id,
    tenantId: row.tenant_id,
    attemptNumber: row.attempt_number,
    targetUrl: row.target_url,
    signatureHex: row.signature_hex,
    deliveryStatus: row.delivery_status,
    createdAt: row.created_at,
  };
}

function mapSiteRuleRow(row: PerSiteRuleRow): PerSiteRuleRecord {
  return {
    ruleId: row.rule_id,
    tenantId: row.tenant_id,
    sitePattern: row.site_pattern,
    principalRole: row.principal_role as PrincipalRole,
    action: row.action as SiteRuleAction,
    effect: row.effect as PolicyEffect,
    priority: row.priority,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PerSitePolicyService {
  private readonly db: DatabaseSync;
  private readonly repo: PerSitePolicyRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly targetBreakers: Map<string, SlidingWindowCircuitBreaker>;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly featureFlags: Readonly<Record<string, boolean>> | undefined;

  constructor(db: DatabaseSync, deps?: PerSitePolicyServiceDeps) {
    this.db = db;
    this.repo = new PerSitePolicyRepository(db);
    this.env = deps?.env ?? process.env;
    this.breaker = deps?.breaker ?? new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.limiter = deps?.limiter ?? new TenantTokenBucketLimiter(30, 10);
    this.targetBreakers = new Map<string, SlidingWindowCircuitBreaker>();
    this.spanBuffer = deps?.spanBuffer ?? new OtelSpanRingBuffer(1_000);
    this.featureFlags = deps?.featureFlags;
  }

  private getTargetBreaker(targetUrl: string): {
    targetOrigin: string;
    breaker: SlidingWindowCircuitBreaker;
  } {
    const targetOrigin = extractTargetOrigin(targetUrl);
    let targetBreaker = this.targetBreakers.get(targetOrigin);
    if (!targetBreaker) {
      targetBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
      this.targetBreakers.set(targetOrigin, targetBreaker);
    }
    return { targetOrigin, breaker: targetBreaker };
  }

  public getTargetCircuitState(targetUrl: string): "closed" | "open" | "half-open" {
    const targetOrigin = extractTargetOrigin(targetUrl);
    const existing = this.targetBreakers.get(targetOrigin);
    return existing ? existing.getState() : "closed";
  }

  public getRecentSpans(limit = 50): OtelSpanRecord[] {
    return this.spanBuffer.snapshot(limit);
  }

  public health(tenantId: string): {
    ok: true;
    featureId: typeof F07_FEATURE_ID;
    schemaVersion: typeof SCHEMA_VERSION;
    circuitState: "closed" | "open" | "half-open";
    targetCircuits: Record<string, "closed" | "open" | "half-open">;
    usageTotal: number;
    spanCount: number;
    featureFlags: {
      perSiteRules: boolean;
      perTargetBreakers: boolean;
    };
  } {
    const targetCircuits: Record<string, "closed" | "open" | "half-open"> = {};
    for (const [origin, targetBreaker] of this.targetBreakers.entries()) {
      targetCircuits[origin] = targetBreaker.getState();
    }

    return {
      ok: true,
      featureId: F07_FEATURE_ID,
      schemaVersion: SCHEMA_VERSION,
      circuitState: this.breaker.getState(),
      targetCircuits,
      usageTotal: getTenantUsageTotal(this.db, tenantId, F07_FEATURE_ID),
      spanCount: this.spanBuffer.size(),
      featureFlags: {
        perSiteRules: evaluateLocalFeatureFlag("r15.f07.per_site_rules", this.featureFlags),
        perTargetBreakers: evaluateLocalFeatureFlag(
          "r15.f07.per_target_breakers",
          this.featureFlags,
        ),
      },
    };
  }

  public listSiteRules(tenantId: string): PerSiteRuleRecord[] {
    return this.repo.listSiteRules(tenantId).map(mapSiteRuleRow);
  }

  public upsertSiteRule(
    tenantId: string,
    input: CreateSiteRuleInput,
  ): ServiceResult<PerSiteRuleRecord> {
    const startedMs = Date.now();
    const nowIso = new Date().toISOString();
    const candidateRow: PerSiteRuleRow = {
      rule_id: `rul_${randomUUID()}`,
      tenant_id: tenantId,
      site_pattern: input.sitePattern.trim(),
      principal_role: input.principalRole,
      action: input.action,
      effect: input.effect,
      priority: input.priority,
      version: 1,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const persisted = this.repo.upsertSiteRule(candidateRow);
    const isCreate = persisted.version === 1 && persisted.rule_id === candidateRow.rule_id;

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F07_FEATURE_ID,
      operation: "upsert_site_rule",
      units: 1,
      latencyMs: Date.now() - startedMs,
    });

    this.spanBuffer.record({
      featureId: F07_FEATURE_ID,
      tenantId,
      operation: "upsert_site_rule",
      durationMs: Date.now() - startedMs,
      status: "ok",
      attributes: {
        ruleId: persisted.rule_id,
        sitePattern: persisted.site_pattern,
        priority: persisted.priority,
        effect: persisted.effect,
      },
    });

    return {
      ok: true,
      status: isCreate ? 201 : 200,
      data: mapSiteRuleRow(persisted),
    };
  }

  public deleteSiteRule(tenantId: string, ruleId: string): boolean {
    const startedMs = Date.now();
    const deleted = this.repo.deleteSiteRule(tenantId, ruleId);
    if (deleted) {
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F07_FEATURE_ID,
        operation: "delete_site_rule",
        units: 1,
        latencyMs: Date.now() - startedMs,
      });
    }
    return deleted;
  }

  public listPolicies(tenantId: string, limit = 50): PerSitePolicyRecord[] {
    const rows = this.repo.listByTenant(tenantId, limit);
    return rows.map((row) => this.hydrateRecord(row, false));
  }

  public getPolicy(tenantId: string, id: string): PerSitePolicyRecord | null {
    const row = this.repo.findById(tenantId, id);
    if (!row) return null;
    return this.hydrateRecord(row, false);
  }

  private evaluateWithSiteRules(
    tenantId: string,
    siteOrigin: string,
    principalRole: PrincipalRole,
    action: PerSiteAction,
  ): RebacEvaluation {
    if (evaluateLocalFeatureFlag("r15.f07.per_site_rules", this.featureFlags)) {
      const rules = this.repo.listSiteRules(tenantId);
      for (const rule of rules) {
        if (
          rule.principal_role === principalRole &&
          actionMatchesRule(action, rule.action) &&
          matchSitePattern(siteOrigin, rule.site_pattern)
        ) {
          return {
            effect: rule.effect as PolicyEffect,
            reason: `Matched per-site rule '${rule.rule_id}' (${rule.site_pattern}, priority ${rule.priority}) for ${principalRole}:${action}.`,
            matchedRuleId: rule.rule_id,
            matchedSitePattern: rule.site_pattern,
          };
        }
      }
    }

    return evaluateRebacActionPolicy(principalRole, action);
  }

  public createPolicy(
    tenantId: string,
    input: CreatePerSitePolicyInput,
  ): ServiceResult<PerSitePolicyRecord> {
    const startedMs = Date.now();
    const rateCheck = this.limiter.consume(tenantId, 1);
    if (!rateCheck.allowed) {
      this.spanBuffer.record({
        featureId: F07_FEATURE_ID,
        tenantId,
        operation: "create_policy",
        durationMs: Date.now() - startedMs,
        status: "error",
        attributes: { code: "RATE_LIMITED" },
      });
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Tenant rate limit exceeded for per-site ReBAC policy engine.",
        retryAfterSec: rateCheck.retryAfterSec,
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
          error: "Idempotency key was previously used with a different request payload.",
        };
      }
      this.spanBuffer.record({
        featureId: F07_FEATURE_ID,
        tenantId,
        operation: "create_policy",
        durationMs: Date.now() - startedMs,
        status: "ok",
        attributes: { idempotentReplay: true, policyId: existing.id },
      });
      return {
        ok: true,
        status: 200,
        data: this.hydrateRecord(existing, true),
      };
    }

    const evaluation = this.evaluateWithSiteRules(
      tenantId,
      input.siteOrigin,
      input.principalRole,
      input.action,
    );
    const circuitAllowed = this.breaker.allowRequest();
    let degradedFallbackUsed = false;
    let status: PolicyStatus = "active";
    let policyEffect: PolicyEffect = evaluation.effect;
    let decisionReason = evaluation.reason;

    if (input.simulatePoolDegraded || !circuitAllowed) {
      if (input.simulatePoolDegraded) {
        this.breaker.recordFailure();
      }
      degradedFallbackUsed = true;
      status = "degraded_fallback";
      if (policyEffect === "allow" && input.action !== "read") {
        policyEffect = "require_hitl";
        decisionReason = `${evaluation.reason} Escalated to require_hitl under degraded circuit-breaker fallback.`;
      }
    } else {
      this.breaker.recordSuccess();
    }

    const id = `pol_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const backoffScheduleMs = computeExponentialJitterBackoffMs(input.maxRetries, payloadHash);

    let deliveryRow: PerSiteDeliveryRow | undefined;
    let signingPayload: string | undefined;

    if (input.webhookTargetUrl) {
      let secret: string;
      try {
        secret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Invalid signing secret configuration.";
        return {
          ok: false,
          status: 500,
          code: "SIGNING_SECRET_UNAVAILABLE",
          error: message,
        };
      }

      const deliveryId = `dlv_${randomUUID()}`;
      signingPayload = canonicalJson({
        deliveryId,
        policyId: id,
        tenantId,
        siteOrigin: input.siteOrigin,
        action: input.action,
        principalRole: input.principalRole,
        policyEffect,
        attemptNumber: 1,
        targetUrl: input.webhookTargetUrl,
      });
      const signatureHex = hmacSha256Hex(secret, signingPayload);
      deliveryRow = {
        delivery_id: deliveryId,
        policy_id: id,
        tenant_id: tenantId,
        attempt_number: 1,
        target_url: input.webhookTargetUrl,
        signature_hex: signatureHex,
        delivery_status: degradedFallbackUsed ? "queued_degraded" : "signed_queued",
        created_at: nowIso,
      };
    }

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const cloudEvent = buildCloudEvent<PerSitePolicyEventData>(
      F07_EVENT_TYPE,
      F07_API_BASE,
      tenantId,
      {
        policyId: id,
        siteOrigin: input.siteOrigin,
        action: input.action,
        principalRole: input.principalRole,
        policyEffect,
        status,
        version: 1,
        degradedFallbackUsed,
        auditChecksum,
      },
    );

    const resultPayload: PerSitePolicyResultPayload = {
      evaluatedEffect: evaluation.effect,
      effectiveDecision: policyEffect,
      decisionReason,
      ...(evaluation.matchedRuleId ? { matchedRuleId: evaluation.matchedRuleId } : {}),
      ...(evaluation.matchedSitePattern
        ? { matchedSitePattern: evaluation.matchedSitePattern }
        : {}),
      backoffScheduleMs,
      ...(signingPayload ? { signingPayload } : {}),
      cloudEvent,
    };

    const row: PerSitePolicyRow = {
      id,
      tenant_id: tenantId,
      idempotency_key: input.idempotencyKey,
      payload_hash: payloadHash,
      site_origin: input.siteOrigin,
      policy_effect: policyEffect,
      status,
      version: 1,
      payload_json: payloadJson,
      result_json: JSON.stringify(resultPayload),
      prev_checksum: prevChecksum,
      audit_checksum: auditChecksum,
      degraded_fallback_used: degradedFallbackUsed ? 1 : 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    this.repo.insertWithDelivery(row, deliveryRow);

    const durationMs = Date.now() - startedMs;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F07_FEATURE_ID,
      operation: "create_policy",
      units: deliveryRow ? 2 : 1,
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F07_FEATURE_ID,
      tenantId,
      operation: "create_policy",
      durationMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        policyId: id,
        siteOrigin: input.siteOrigin,
        action: input.action,
        principalRole: input.principalRole,
        policyEffect,
        matchedRuleId: evaluation.matchedRuleId ?? "default_matrix",
        degradedFallbackUsed,
      },
    });

    return {
      ok: true,
      status: 201,
      data: this.hydrateRecord(row, false),
    };
  }

  public dispatchDelivery(
    tenantId: string,
    policyId: string,
    input: DispatchPolicyWebhookInput,
  ): ServiceResult<DispatchDeliveryResult> {
    const startedMs = Date.now();
    const existing = this.repo.findById(tenantId, policyId);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Per-site policy not found.",
      };
    }

    const parsedPayload = JSON.parse(existing.payload_json) as CreatePerSitePolicyInput;
    const parsedResult = JSON.parse(existing.result_json) as PerSitePolicyResultPayload;

    const targetUrl = parsedPayload.webhookTargetUrl;
    if (!targetUrl) {
      return {
        ok: false,
        status: 400,
        code: "WEBHOOK_TARGET_NOT_CONFIGURED",
        error: "Policy does not configure a webhookTargetUrl for durable dispatch.",
      };
    }

    const { targetOrigin, breaker: targetBreaker } = this.getTargetBreaker(targetUrl);

    const existingAttempt = this.repo.findDeliveryByAttempt(policyId, input.attemptNumber);
    if (existingAttempt) {
      const replaySigningPayload = canonicalJson({
        policyId,
        tenantId,
        attemptNumber: existingAttempt.attempt_number,
        targetUrl: existingAttempt.target_url,
        cloudEvent: parsedResult.cloudEvent,
      });

      this.spanBuffer.record({
        featureId: F07_FEATURE_ID,
        tenantId,
        operation: "dispatch_delivery",
        durationMs: Date.now() - startedMs,
        status: "ok",
        attributes: {
          policyId,
          attemptNumber: input.attemptNumber,
          targetOrigin,
          idempotentReplay: true,
        },
      });

      return {
        ok: true,
        status: 200,
        data: {
          delivery: mapDeliveryRow(existingAttempt),
          idempotentReplay: true,
          targetOrigin,
          circuitState: targetBreaker.getState(),
          cloudEvent: parsedResult.cloudEvent,
          signingPayload: replaySigningPayload,
        },
      };
    }

    const usePerTargetBreakers = evaluateLocalFeatureFlag(
      "r15.f07.per_target_breakers",
      this.featureFlags,
    );
    const activeBreaker = usePerTargetBreakers ? targetBreaker : this.breaker;

    if (!activeBreaker.allowRequest()) {
      const ses2 = buildSes2ErrorEnvelope(
        "OWN19_PROVIDER_UNAVAILABLE",
        `Webhook target ${targetOrigin} circuit breaker is open.`,
        { retryable: true, degradedFallbackUsed: true },
      );
      this.spanBuffer.record({
        featureId: F07_FEATURE_ID,
        tenantId,
        operation: "dispatch_delivery",
        durationMs: Date.now() - startedMs,
        status: "degraded",
        attributes: {
          policyId,
          attemptNumber: input.attemptNumber,
          targetOrigin,
          circuitState: activeBreaker.getState(),
        },
      });
      return {
        ok: false,
        status: 503,
        code: ses2.code,
        error: ses2.error,
        ses2Envelope: ses2,
      };
    }

    if (input.simulateTargetFailure) {
      activeBreaker.recordFailure();
      const ses2 = buildSes2ErrorEnvelope(
        "OWN19_PROVIDER_UNAVAILABLE",
        `Webhook delivery to ${targetOrigin} failed on attempt ${input.attemptNumber}.`,
        { retryable: true, degradedFallbackUsed: false },
      );
      this.spanBuffer.record({
        featureId: F07_FEATURE_ID,
        tenantId,
        operation: "dispatch_delivery",
        durationMs: Date.now() - startedMs,
        status: "error",
        attributes: {
          policyId,
          attemptNumber: input.attemptNumber,
          targetOrigin,
          circuitState: activeBreaker.getState(),
        },
      });
      return {
        ok: false,
        status: 503,
        code: ses2.code,
        error: ses2.error,
        ses2Envelope: ses2,
      };
    }

    let secret: string;
    try {
      secret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Invalid signing secret configuration.";
      return {
        ok: false,
        status: 500,
        code: "SIGNING_SECRET_UNAVAILABLE",
        error: message,
      };
    }

    const signingPayload = canonicalJson({
      policyId,
      tenantId,
      attemptNumber: input.attemptNumber,
      targetUrl,
      cloudEvent: parsedResult.cloudEvent,
    });
    const signatureHex = hmacSha256Hex(secret, signingPayload);
    const nowIso = new Date().toISOString();

    const candidateDelivery: PerSiteDeliveryRow = {
      delivery_id: `dlv_${randomUUID()}`,
      policy_id: policyId,
      tenant_id: tenantId,
      attempt_number: input.attemptNumber,
      target_url: targetUrl,
      signature_hex: signatureHex,
      delivery_status: "delivered",
      created_at: nowIso,
    };

    const { row: persisted, inserted } = this.repo.insertDeliveryIdempotent(candidateDelivery);
    activeBreaker.recordSuccess();

    const durationMs = Date.now() - startedMs;
    if (inserted) {
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F07_FEATURE_ID,
        operation: "dispatch_delivery",
        units: 1,
        latencyMs: durationMs,
      });
    }

    this.spanBuffer.record({
      featureId: F07_FEATURE_ID,
      tenantId,
      operation: "dispatch_delivery",
      durationMs,
      status: "ok",
      attributes: {
        policyId,
        attemptNumber: input.attemptNumber,
        targetOrigin,
        idempotentReplay: !inserted,
        circuitState: activeBreaker.getState(),
      },
    });

    return {
      ok: true,
      status: inserted ? 201 : 200,
      data: {
        delivery: mapDeliveryRow(persisted),
        idempotentReplay: !inserted,
        targetOrigin,
        circuitState: activeBreaker.getState(),
        cloudEvent: parsedResult.cloudEvent,
        signingPayload,
      },
    };
  }

  public verifyAuditChain(tenantId: string): AuditChainVerificationResult {
    const startedMs = Date.now();
    const rows = this.repo.listAllChronological(tenantId);

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row) continue;

      if (i === 0 && row.version === 1 && row.prev_checksum !== GENESIS_CHECKSUM) {
        this.recordAuditVerifySpan(tenantId, Date.now() - startedMs, false, i + 1, row.id);
        return { valid: false, checkedCount: i + 1, brokenRecordId: row.id };
      }

      if (i > 0) {
        const prevRow = rows[i - 1];
        if (
          prevRow &&
          prevRow.version === 1 &&
          row.version === 1 &&
          row.prev_checksum !== prevRow.audit_checksum
        ) {
          this.recordAuditVerifySpan(tenantId, Date.now() - startedMs, false, i + 1, row.id);
          return { valid: false, checkedCount: i + 1, brokenRecordId: row.id };
        }
      }

      const expectedPayloadHash = sha256Hex(row.payload_json);
      if (expectedPayloadHash !== row.payload_hash) {
        this.recordAuditVerifySpan(tenantId, Date.now() - startedMs, false, i + 1, row.id);
        return { valid: false, checkedCount: i + 1, brokenRecordId: row.id };
      }

      const expectedChecksum = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (expectedChecksum !== row.audit_checksum) {
        this.recordAuditVerifySpan(tenantId, Date.now() - startedMs, false, i + 1, row.id);
        return { valid: false, checkedCount: i + 1, brokenRecordId: row.id };
      }

      try {
        const parsedResult = JSON.parse(row.result_json) as PerSitePolicyResultPayload;
        if (
          parsedResult.effectiveDecision !== row.policy_effect ||
          parsedResult.cloudEvent?.data?.auditChecksum !== row.audit_checksum ||
          parsedResult.cloudEvent?.data?.siteOrigin !== row.site_origin
        ) {
          this.recordAuditVerifySpan(tenantId, Date.now() - startedMs, false, i + 1, row.id);
          return { valid: false, checkedCount: i + 1, brokenRecordId: row.id };
        }
      } catch {
        this.recordAuditVerifySpan(tenantId, Date.now() - startedMs, false, i + 1, row.id);
        return { valid: false, checkedCount: i + 1, brokenRecordId: row.id };
      }
    }

    this.recordAuditVerifySpan(tenantId, Date.now() - startedMs, true, rows.length, null);
    return {
      valid: true,
      checkedCount: rows.length,
      brokenRecordId: null,
    };
  }

  private recordAuditVerifySpan(
    tenantId: string,
    durationMs: number,
    valid: boolean,
    checkedCount: number,
    brokenRecordId: string | null,
  ): void {
    this.spanBuffer.record({
      featureId: F07_FEATURE_ID,
      tenantId,
      operation: "verify_audit_chain",
      durationMs,
      status: valid ? "ok" : "error",
      attributes: {
        valid,
        checkedCount,
        brokenRecordId: brokenRecordId ?? "none",
      },
    });
  }

  public buildProgressFrames(tenantId: string, id: string): SseFrame[] | null {
    const policy = this.getPolicy(tenantId, id);
    if (!policy) {
      return null;
    }

    const frames: SseFrame[] = [
      {
        id: `${policy.id}:1`,
        event: "policy.evaluated",
        data: {
          policyId: policy.id,
          featureId: F07_FEATURE_ID,
          siteOrigin: policy.siteOrigin,
          action: policy.action,
          principalRole: policy.principalRole,
          policyEffect: policy.policyEffect,
          status: policy.status,
          auditChecksum: policy.auditChecksum,
          matchedRuleId: policy.matchedRuleId ?? null,
        },
      },
      {
        id: `${policy.id}:2`,
        event: F07_EVENT_TYPE,
        data: policy.cloudEvent,
      },
    ];

    for (const delivery of policy.deliveries) {
      frames.push({
        id: `${policy.id}:delivery:${delivery.attemptNumber}`,
        event: "delivery.status",
        data: {
          deliveryId: delivery.deliveryId,
          attemptNumber: delivery.attemptNumber,
          targetUrl: delivery.targetUrl,
          deliveryStatus: delivery.deliveryStatus,
        },
      });
    }

    frames.push({
      id: `${policy.id}:complete`,
      event: "stream.complete",
      data: {
        policyId: policy.id,
        status: policy.status,
        deliveryCount: policy.deliveries.length,
        completed: true,
      },
    });

    return frames;
  }

  public updatePolicy(
    tenantId: string,
    id: string,
    input: UpdatePerSitePolicyInput,
  ): ServiceResult<PerSitePolicyRecord> {
    const startedMs = Date.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Per-site policy not found.",
      };
    }

    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Optimistic lock conflict: expected version ${input.expectedVersion}, found ${existing.version}.`,
      };
    }

    const parsedPayload = JSON.parse(existing.payload_json) as CreatePerSitePolicyInput;
    const parsedResult = JSON.parse(existing.result_json) as PerSitePolicyResultPayload;

    const nextPolicyEffect = (input.policyEffect ?? existing.policy_effect) as PolicyEffect;
    const nextStatus = (input.status ?? existing.status) as PolicyStatus;
    const nextVersion = existing.version + 1;
    const nowIso = new Date().toISOString();

    const prevChecksum = existing.audit_checksum;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotency_key,
      existing.payload_hash,
      nextStatus,
    );

    const cloudEvent = buildCloudEvent<PerSitePolicyEventData>(
      F07_EVENT_TYPE,
      F07_API_BASE,
      tenantId,
      {
        policyId: existing.id,
        siteOrigin: existing.site_origin,
        action: parsedPayload.action,
        principalRole: parsedPayload.principalRole,
        policyEffect: nextPolicyEffect,
        status: nextStatus,
        version: nextVersion,
        degradedFallbackUsed: existing.degraded_fallback_used === 1,
        auditChecksum,
      },
    );

    const nextResult: PerSitePolicyResultPayload = {
      ...parsedResult,
      effectiveDecision: nextPolicyEffect,
      cloudEvent,
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      policyEffect: nextPolicyEffect,
      status: nextStatus,
      resultJson: JSON.stringify(nextResult),
      prevChecksum,
      auditChecksum,
      updatedAt: nowIso,
    });

    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Optimistic lock conflict while updating policy ${id}.`,
      };
    }

    const durationMs = Date.now() - startedMs;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F07_FEATURE_ID,
      operation: "update_policy",
      units: 1,
      latencyMs: durationMs,
    });

    this.spanBuffer.record({
      featureId: F07_FEATURE_ID,
      tenantId,
      operation: "update_policy",
      durationMs,
      status: "ok",
      attributes: { policyId: id, version: nextVersion, status: nextStatus },
    });

    const refreshed = this.repo.findById(tenantId, id);
    if (!refreshed) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Per-site policy not found after update.",
      };
    }

    return {
      ok: true,
      status: 200,
      data: this.hydrateRecord(refreshed, false),
    };
  }

  public deletePolicy(tenantId: string, id: string): boolean {
    const startedMs = Date.now();
    const deleted = this.repo.deleteById(tenantId, id);
    if (deleted) {
      const durationMs = Date.now() - startedMs;
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F07_FEATURE_ID,
        operation: "delete_policy",
        units: 1,
        latencyMs: durationMs,
      });
      this.spanBuffer.record({
        featureId: F07_FEATURE_ID,
        tenantId,
        operation: "delete_policy",
        durationMs,
        status: "ok",
        attributes: { policyId: id },
      });
    }
    return deleted;
  }

  private hydrateRecord(row: PerSitePolicyRow, idempotentReplay: boolean): PerSitePolicyRecord {
    const parsedPayload = JSON.parse(row.payload_json) as CreatePerSitePolicyInput;
    const parsedResult = JSON.parse(row.result_json) as PerSitePolicyResultPayload;
    const deliveries = this.repo.listDeliveries(row.tenant_id, row.id).map(mapDeliveryRow);

    return {
      id: row.id,
      featureId: F07_FEATURE_ID,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      payloadHash: row.payload_hash,
      siteOrigin: row.site_origin,
      action: parsedPayload.action,
      principalRole: parsedPayload.principalRole,
      policyEffect: row.policy_effect as PolicyEffect,
      status: row.status as PolicyStatus,
      version: row.version,
      degradedFallbackUsed: row.degraded_fallback_used === 1,
      prevChecksum: row.prev_checksum,
      auditChecksum: row.audit_checksum,
      backoffScheduleMs: parsedResult.backoffScheduleMs,
      decisionReason: parsedResult.decisionReason,
      ...(parsedResult.matchedRuleId ? { matchedRuleId: parsedResult.matchedRuleId } : {}),
      ...(parsedResult.matchedSitePattern
        ? { matchedSitePattern: parsedResult.matchedSitePattern }
        : {}),
      ...(parsedResult.signingPayload ? { signingPayload: parsedResult.signingPayload } : {}),
      deliveries,
      cloudEvent: parsedResult.cloudEvent,
      idempotentReplay,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
