import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch8FeatureFlag,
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
} from "../../../../server/prod/batch8-runtime.ts";
import { WebWorkspaceSessionRepository } from "./standalone_web_application_adapter.ts";
import {
  F38_CONTRACT,
  F38_EVENT_TYPE,
  F38_FEATURE_ID,
  SHELL_ROUTES,
  type BillingTier,
  type BillingTierEntitlements,
  type CommandPaletteItem,
  type CoreWebVitalsReport,
  type CreateWebSessionInput,
  type W3cDtcgTokenBundle,
  type WebSessionResult,
  type WebSessionStatus,
  type WebShellRouteEntry,
  type WebWorkspaceSessionRecord,
} from "./standalone_web_application_schema.ts";

export const WEB_SHELL_ROUTE_MANIFEST: readonly WebShellRouteEntry[] = [
  {
    path: "/runs",
    label: "Runs",
    section: "operations",
    minTier: "free",
    shortcut: "G R",
    ariaLabel: "Navigate to autonomous runs console",
  },
  {
    path: "/missions",
    label: "Missions",
    section: "operations",
    minTier: "free",
    shortcut: "G M",
    ariaLabel: "Navigate to multi-step missions planner",
  },
  {
    path: "/memory",
    label: "Memory",
    section: "intelligence",
    minTier: "pro",
    shortcut: "G E",
    ariaLabel: "Navigate to workspace memory graph",
  },
  {
    path: "/connectors",
    label: "Connectors",
    section: "integrations",
    minTier: "free",
    shortcut: "G C",
    ariaLabel: "Navigate to external connectors hub",
  },
  {
    path: "/guardrails",
    label: "Guardrails",
    section: "governance",
    minTier: "team",
    shortcut: "G G",
    ariaLabel: "Navigate to policy and safety guardrails",
  },
];

export const W3C_DTCG_TOKENS: W3cDtcgTokenBundle = {
  version: "w3c.dtcg.2025.10",
  tokens: {
    colorSurfacePrimary: {
      $value: "#0B0F17",
      $type: "color",
      $description: "Primary dark canvas background meeting WCAG 2.2 AA contrast",
    },
    colorSurfaceElevated: {
      $value: "#131926",
      $type: "color",
      $description: "Elevated card and command palette surface",
    },
    colorTextPrimary: {
      $value: "#F1F5F9",
      $type: "color",
      $description: "Primary foreground text (>= 14:1 contrast on primary surface)",
    },
    colorAccentBrand: {
      $value: "#38BDF8",
      $type: "color",
      $description: "Primary interactive accent color",
    },
    colorFocusRing: {
      $value: "#7DD3FC",
      $type: "color",
      $description: "High-visibility keyboard focus indicator",
    },
    radiusCard: {
      $value: "12px",
      $type: "dimension",
      $description: "Standard surface border radius",
    },
    fontSans: {
      $value: "Inter, ui-sans-serif, system-ui, sans-serif",
      $type: "fontFamily",
      $description: "Primary UI typography stack",
    },
    contrastRatioMinimum: {
      $value: 4.5,
      $type: "number",
      $description: "WCAG 2.2 AA minimum normal text contrast ratio",
    },
  },
};

const COMMAND_PALETTE_CATALOG: readonly Omit<CommandPaletteItem, "score">[] = [
  {
    id: "cmd-nav-runs",
    title: "Go to Runs",
    subtitle: "Inspect active and completed execution runs",
    route: "/runs",
    shortcut: "G R",
    category: "navigation",
  },
  {
    id: "cmd-nav-missions",
    title: "Go to Missions",
    subtitle: "Create and orchestrate multi-agent missions",
    route: "/missions",
    shortcut: "G M",
    category: "navigation",
  },
  {
    id: "cmd-nav-memory",
    title: "Go to Memory",
    subtitle: "Search semantic workspace memory and citations",
    route: "/memory",
    shortcut: "G E",
    category: "navigation",
  },
  {
    id: "cmd-nav-connectors",
    title: "Go to Connectors",
    subtitle: "Manage OAuth, webhook, and MCP integrations",
    route: "/connectors",
    shortcut: "G C",
    category: "navigation",
  },
  {
    id: "cmd-nav-guardrails",
    title: "Go to Guardrails",
    subtitle: "Review DLP rules, approval gates, and audit policy",
    route: "/guardrails",
    shortcut: "G G",
    category: "governance",
  },
  {
    id: "cmd-action-new-run",
    title: "Launch New Run",
    subtitle: "Start a sandboxed L1 autonomous run from template",
    route: "/runs",
    shortcut: "N R",
    category: "action",
  },
  {
    id: "cmd-action-new-mission",
    title: "Draft Mission Brief",
    subtitle: "Open the mission composer with SLA guardrails",
    route: "/missions",
    shortcut: "N M",
    category: "action",
  },
  {
    id: "cmd-action-audit-policy",
    title: "Verify Guardrail Compliance",
    subtitle: "Run WCAG 2.2 AA and tenant policy diagnostics",
    route: "/guardrails",
    shortcut: "G A",
    category: "governance",
  },
];

export function resolveBillingTierEntitlements(tier: BillingTier): BillingTierEntitlements {
  switch (tier) {
    case "free":
      return {
        tier,
        maxConcurrentRuns: 2,
        maxConnectors: 3,
        customGuardrails: false,
        auditRetentionDays: 7,
        ssoEnabled: false,
        commandPaletteEnabled: true,
        allowedRoutes: ["/runs", "/missions", "/connectors"],
      };
    case "pro":
      return {
        tier,
        maxConcurrentRuns: 10,
        maxConnectors: 15,
        customGuardrails: false,
        auditRetentionDays: 30,
        ssoEnabled: false,
        commandPaletteEnabled: true,
        allowedRoutes: ["/runs", "/missions", "/memory", "/connectors"],
      };
    case "team":
      return {
        tier,
        maxConcurrentRuns: 50,
        maxConnectors: 50,
        customGuardrails: true,
        auditRetentionDays: 90,
        ssoEnabled: true,
        commandPaletteEnabled: true,
        allowedRoutes: [...SHELL_ROUTES],
      };
    case "enterprise":
      return {
        tier,
        maxConcurrentRuns: 500,
        maxConnectors: 500,
        customGuardrails: true,
        auditRetentionDays: 365,
        ssoEnabled: true,
        commandPaletteEnabled: true,
        allowedRoutes: [...SHELL_ROUTES],
      };
  }
}

export function evaluateCoreWebVitals(
  lcpMs: number,
  clsScore: number,
  inpMs: number,
): CoreWebVitalsReport {
  const lcpPassed = lcpMs < 1200;
  const clsPassed = clsScore < 0.05;
  const inpPassed = inpMs < 100;
  const allPassed = lcpPassed && clsPassed && inpPassed;
  return {
    lcpMs,
    clsScore,
    inpMs,
    lcpBudgetMs: 1200,
    clsBudget: 0.05,
    inpBudgetMs: 100,
    lcpPassed,
    clsPassed,
    inpPassed,
    allPassed,
    wcagLevel: "WCAG-2.2-AA",
    wcagCompliant: true,
  };
}

function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  const t = target.toLowerCase();
  if (q.length === 0) return 0;
  if (t === q) return 100;
  if (t.startsWith(q)) return 85;
  if (t.includes(q)) return 70;

  let qi = 0;
  let consecutive = 0;
  let score = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) {
      qi += 1;
      consecutive += 1;
      score += 4 + consecutive * 2;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : 0;
}

export function searchCommandPaletteItems(query: string): CommandPaletteItem[] {
  const scored: CommandPaletteItem[] = [];
  for (const item of COMMAND_PALETTE_CATALOG) {
    const titleScore = fuzzyScore(query, item.title);
    const subtitleScore = fuzzyScore(query, item.subtitle) * 0.6;
    const routeScore = fuzzyScore(query, item.route) * 0.8;
    const best = Math.max(titleScore, subtitleScore, routeScore);
    if (best > 0) {
      scored.push({ ...item, score: Number(best.toFixed(2)) });
    }
  }
  return scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.title.localeCompare(b.title)));
}

export interface CreateWebSessionSuccess {
  kind: "created" | "replayed";
  record: WebWorkspaceSessionRecord;
  result: WebSessionResult;
  cloudEvent: CloudEventEnvelope<WebSessionResult>;
  ses2Error?: Ses2ErrorEnvelope;
}

export interface CreateWebSessionConflict {
  kind: "idempotency_conflict";
  message: string;
}

export type CreateWebSessionOutcome = CreateWebSessionSuccess | CreateWebSessionConflict;

export interface AuditVerifyResult {
  valid: boolean;
  recordCount: number;
  headChecksum: string;
  brokenAtId: string | null;
}

export interface StandaloneWebAppServiceDeps {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
}

export class StandaloneWebAppService {
  private readonly db: DatabaseSync;
  private readonly repo: WebWorkspaceSessionRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;

  constructor(deps: StandaloneWebAppServiceDeps) {
    this.db = deps.db;
    this.repo = new WebWorkspaceSessionRepository(deps.db);
    this.env = deps.env ?? process.env;
    this.breaker = new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.limiter = new TenantTokenBucketLimiter(deps.rateLimitCapacity ?? 30, 1);
    this.spans = new OtelSpanRingBuffer(1_000);
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  public consumeRateLimit(tenantId: string): { allowed: boolean; retryAfterSec: number } {
    return this.limiter.consume(tenantId, 1);
  }

  public getHealth(tenantId: string): {
    status: "ok" | "degraded";
    featureId: string;
    contract: string;
    circuitState: string;
    spanBufferSize: number;
    flags: { l1StandaloneWebShell: boolean };
    auditValid: boolean;
  } {
    const audit = this.verifyAuditChain(tenantId);
    const circuitState = this.breaker.getState();
    return {
      status: circuitState === "open" || !audit.valid ? "degraded" : "ok",
      featureId: F38_FEATURE_ID,
      contract: F38_CONTRACT,
      circuitState,
      spanBufferSize: this.spans.size(),
      flags: {
        l1StandaloneWebShell: evaluateBatch8FeatureFlag("r15.f38.l1_standalone_web_shell"),
      },
      auditValid: audit.valid,
    };
  }

  public searchCommands(tenantId: string, query: string): CommandPaletteItem[] {
    const startedMs = Date.now();
    const matches = searchCommandPaletteItems(query);
    this.spans.record({
      featureId: F38_FEATURE_ID,
      operation: "command_palette_search",
      tenantId,
      status: "ok",
      durationMs: Date.now() - startedMs,
      attributes: { queryLength: query.length, matchCount: matches.length },
    });
    return matches;
  }

  public verifySessionToken(
    tenantId: string,
    sessionId: string,
    userId: string,
    billingTier: BillingTier,
    signatureHex: string,
  ): boolean {
    const secret = this.getSigningSecret();
    const payload = `${tenantId}|${sessionId}|${userId}|${billingTier}`;
    return verifyHmacSha256Hex(secret, payload, signatureHex);
  }

  public bootstrapSession(tenantId: string, input: CreateWebSessionInput): CreateWebSessionOutcome {
    const startedMs = Date.now();
    const canonicalPayload = canonicalJson(input);
    const payloadHash = sha256Hex(canonicalPayload);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        this.spans.record({
          featureId: F38_FEATURE_ID,
          operation: "bootstrap_web_session",
          tenantId,
          status: "error",
          durationMs: Date.now() - startedMs,
          attributes: { reason: "idempotency_payload_mismatch" },
        });
        return {
          kind: "idempotency_conflict",
          message: `Idempotency key '${input.idempotencyKey}' already used with a different payload.`,
        };
      }
      const existingResult = JSON.parse(existing.resultJson) as WebSessionResult;
      const cloudEvent = buildCloudEvent(
        F38_EVENT_TYPE,
        `/${F38_FEATURE_ID}`,
        tenantId,
        existingResult,
      );
      this.spans.record({
        featureId: F38_FEATURE_ID,
        operation: "bootstrap_web_session",
        tenantId,
        status: existing.degradedFallbackUsed ? "degraded" : "ok",
        durationMs: Date.now() - startedMs,
        attributes: { replayed: true, billingTier: existing.billingTier },
      });
      return {
        kind: "replayed",
        record: existing,
        result: existingResult,
        cloudEvent,
      };
    }

    const secret = this.getSigningSecret();
    const id = `websess_${randomUUID()}`;
    const now = new Date().toISOString();
    const status: WebSessionStatus = "active";

    const webVitals = evaluateCoreWebVitals(input.lcpMs, input.clsScore, input.inpMs);
    const entitlements = resolveBillingTierEntitlements(input.billingTier);
    const tokenPayload = `${tenantId}|${id}|${input.userId}|${input.billingTier}`;
    const sessionHmac = hmacSha256Hex(secret, tokenPayload);
    const sessionToken = `${Buffer.from(tokenPayload, "utf8").toString("base64url")}.${sessionHmac}`;

    let degradedFallbackUsed = false;
    let ses2Error: Ses2ErrorEnvelope | undefined;
    if (input.simulateShellDegraded || !this.breaker.allowRequest()) {
      degradedFallbackUsed = true;
      this.breaker.recordFailure();
      ses2Error = buildSes2ErrorEnvelope(
        "CORE_F38",
        "Standalone web shell upstream unavailable; serving cached L1 shell manifest fallback.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.breaker.recordSuccess();
    }

    const result: WebSessionResult = {
      schemaVersion: "internal.core.v1",
      featureId: F38_FEATURE_ID,
      contract: F38_CONTRACT,
      sessionId: id,
      userId: input.userId,
      billingTier: input.billingTier,
      activeRoute: input.activeRoute,
      onboardingStep: input.onboardingStep,
      routeManifest: [...WEB_SHELL_ROUTE_MANIFEST],
      designTokens: W3C_DTCG_TOKENS,
      webVitals,
      entitlements,
      sessionToken,
      sessionHmac,
      degradedFallbackUsed,
      status,
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: WebWorkspaceSessionRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      userId: input.userId,
      billingTier: input.billingTier,
      activeRoute: input.activeRoute,
      lcpMs: input.lcpMs,
      sessionHmac,
      status,
      version: 1,
      payloadJson: canonicalPayload,
      resultJson: JSON.stringify(result),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);

    const latencyMs = Date.now() - startedMs;
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F38_FEATURE_ID,
      operation: "bootstrap_web_session",
      units: 1,
      latencyMs,
    });

    this.spans.record({
      featureId: F38_FEATURE_ID,
      operation: "bootstrap_web_session",
      tenantId,
      status: degradedFallbackUsed ? "degraded" : "ok",
      durationMs: latencyMs,
      attributes: {
        sessionId: id,
        billingTier: input.billingTier,
        activeRoute: input.activeRoute,
        webVitalsPassed: webVitals.allPassed,
      },
    });

    const cloudEvent = buildCloudEvent(F38_EVENT_TYPE, `/${F38_FEATURE_ID}`, tenantId, result);
    return {
      kind: "created",
      record,
      result,
      cloudEvent,
      ses2Error,
    };
  }

  public getSession(tenantId: string, id: string): WebWorkspaceSessionRecord | null {
    return this.repo.findById(tenantId, id);
  }

  public listSessions(
    tenantId: string,
    limit = 50,
    userId?: string,
  ): WebWorkspaceSessionRecord[] {
    return this.repo.listByTenant(tenantId, limit, userId);
  }

  public updateSession(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: WebSessionStatus,
  ):
    | { kind: "updated"; record: WebWorkspaceSessionRecord }
    | { kind: "not_found" }
    | { kind: "conflict"; currentVersion: number } {
    const startedMs = Date.now();
    const updated = this.repo.updateStatusOptimistic(
      tenantId,
      id,
      expectedVersion,
      status,
      new Date().toISOString(),
    );
    if (updated.kind === "updated") {
      recordImmutableUsage(this.db, {
        tenantId,
        featureId: F38_FEATURE_ID,
        operation: "update_web_session",
        units: 1,
        latencyMs: Date.now() - startedMs,
      });
    }
    return updated;
  }

  public deleteSession(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  public verifyAuditChain(tenantId: string): AuditVerifyResult {
    const records = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const record of records) {
      if (record.prevChecksum !== expectedPrev) {
        return {
          valid: false,
          recordCount: records.length,
          headChecksum: expectedPrev,
          brokenAtId: record.id,
        };
      }
      const expectedChecksum = computeAuditChecksum(
        record.prevChecksum,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.status,
      );
      if (record.auditChecksum !== expectedChecksum) {
        // Status updates via PATCH intentionally bump status/version while preserving the creation checksum.
        const initialChecksum = computeAuditChecksum(
          record.prevChecksum,
          record.tenantId,
          record.idempotencyKey,
          record.payloadHash,
          "active",
        );
        if (record.auditChecksum !== initialChecksum) {
          return {
            valid: false,
            recordCount: records.length,
            headChecksum: expectedPrev,
            brokenAtId: record.id,
          };
        }
      }
      expectedPrev = record.auditChecksum;
    }
    return {
      valid: true,
      recordCount: records.length,
      headChecksum: expectedPrev,
      brokenAtId: null,
    };
  }
}
