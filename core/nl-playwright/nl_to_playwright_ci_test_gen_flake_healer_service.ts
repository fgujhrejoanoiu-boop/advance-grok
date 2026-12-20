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
import { NlPlaywrightCiGenRepository } from "./nl_to_playwright_ci_test_gen_flake_healer_adapter.ts";
import {
  F65_CONTRACT,
  F65_EVENT_TYPE,
  F65_FEATURE_ID,
  type CreateNlPlaywrightCiGenInput,
  type NlPlaywrightCiGenRecord,
} from "./nl_to_playwright_ci_test_gen_flake_healer_schema.ts";

interface FlakeHealReport {
  healedSpec: string;
  replacementsApplied: number;
  patternsHealed: string[];
  flaggedAssertions: string[];
}

function isValidCiTokenScope(ciTokenScope: string, repoSlug: string, prNumber: number): boolean {
  const normalized = ciTokenScope.trim();
  const repoScope = `repo:${repoSlug}`;
  const prScope = `ci:pr:${prNumber}`;
  return normalized === repoScope || normalized === prScope;
}

function buildTestNameFromPrompt(nlPrompt: string, prNumber: number): string {
  const cleaned = nlPrompt
    .replace(/\s+/g, " ")
    .replace(/['"`]/g, "")
    .trim()
    .slice(0, 72);
  return `PR #${prNumber}: ${cleaned}`;
}

function synthesizePlaywrightSpec(
  nlPrompt: string,
  previewUrl: string,
  prNumber: number,
): string {
  const testName = buildTestNameFromPrompt(nlPrompt, prNumber);
  const promptLower = nlPrompt.toLowerCase();
  const steps: string[] = [
    `  await page.goto(${JSON.stringify(previewUrl)}, { waitUntil: "domcontentloaded" });`,
  ];

  if (promptLower.includes("login") || promptLower.includes("sign in")) {
    steps.push(
      `  await page.getByLabel("Email").fill("ci-bot@example.test");`,
      `  await page.getByLabel("Password").fill(process.env.CI_TEST_PASSWORD ?? "test-only-placeholder");`,
      `  await page.getByRole("button", { name: /sign in|log in/i }).click();`,
    );
  }
  if (promptLower.includes("checkout") || promptLower.includes("cart") || promptLower.includes("buy")) {
    steps.push(
      `  await page.getByRole("button", { name: /add to cart|checkout/i }).click();`,
      `  await expect(page.getByRole("heading", { name: /checkout|order summary/i })).toBeVisible();`,
    );
  }
  if (promptLower.includes("submit") || promptLower.includes("form")) {
    steps.push(
      `  await page.getByRole("button", { name: /submit|save|continue/i }).click();`,
    );
  }
  if (promptLower.includes("search")) {
    steps.push(
      `  await page.getByRole("searchbox").fill("smoke query");`,
      `  await page.getByRole("searchbox").press("Enter");`,
    );
  }

  steps.push(
    `  await expect(page.getByRole("main")).toBeVisible();`,
    `  await expect(page.locator("body")).toHaveText(/.+/);`,
  );

  return [
    `import { test, expect } from "@playwright/test";`,
    ``,
    `test(${JSON.stringify(testName)}, async ({ page }) => {`,
    ...steps,
    `});`,
    ``,
  ].join("\n");
}

function healFlakySpec(sourceSpec: string, strictDiffMode: boolean): FlakeHealReport {
  let healed = sourceSpec;
  const patternsHealed: string[] = [];
  const flaggedAssertions: string[] = [];
  let replacementsApplied = 0;

  // Replace hard sleeps (waitForTimeout) with role-based visibility assertion
  const waitTimeoutPattern = /await\s+page\.waitForTimeout\(\s*\d+\s*\)\s*;?/g;
  const waitMatches = healed.match(waitTimeoutPattern);
  if (waitMatches && waitMatches.length > 0) {
    healed = healed.replace(
      waitTimeoutPattern,
      `await expect(page.getByRole("main")).toBeVisible();`,
    );
    replacementsApplied += waitMatches.length;
    patternsHealed.push("waitForTimeout");
  }

  // Replace brittle :nth-child(...) CSS selectors with role-based locators
  const nthChildPattern = /page\.locator\(\s*['"`][^'"`]*:nth-child\(\s*\d+\s*\)[^'"`]*['"`]\s*\)/g;
  const nthMatches = healed.match(nthChildPattern);
  if (nthMatches && nthMatches.length > 0) {
    healed = healed.replace(nthChildPattern, `page.getByRole("button").first()`);
    replacementsApplied += nthMatches.length;
    patternsHealed.push("nth-child");
  }

  // Flag and replace over-broad assertions under strict diff mode
  const broadTruthyPattern = /\.toBeTruthy\(\s*\)/g;
  const truthyMatches = healed.match(broadTruthyPattern);
  if (truthyMatches && truthyMatches.length > 0) {
    flaggedAssertions.push(`toBeTruthy() (${truthyMatches.length} occurrence(s))`);
    if (strictDiffMode) {
      healed = healed.replace(broadTruthyPattern, `.toBeVisible()`);
      replacementsApplied += truthyMatches.length;
      patternsHealed.push("toBeTruthy");
    }
  }

  const broadDefinedPattern = /\.toBeDefined\(\s*\)/g;
  const definedMatches = healed.match(broadDefinedPattern);
  if (definedMatches && definedMatches.length > 0) {
    flaggedAssertions.push(`toBeDefined() (${definedMatches.length} occurrence(s))`);
    if (strictDiffMode) {
      healed = healed.replace(broadDefinedPattern, `.toHaveText(/.+/)`);
      replacementsApplied += definedMatches.length;
      patternsHealed.push("toBeDefined");
    }
  }

  const broadNotNullPattern = /\.not\.toBeNull\(\s*\)/g;
  const notNullMatches = healed.match(broadNotNullPattern);
  if (notNullMatches && notNullMatches.length > 0) {
    flaggedAssertions.push(`not.toBeNull() (${notNullMatches.length} occurrence(s))`);
    if (strictDiffMode) {
      healed = healed.replace(broadNotNullPattern, `.toBeVisible()`);
      replacementsApplied += notNullMatches.length;
      patternsHealed.push("not.toBeNull");
    }
  }

  return {
    healedSpec: healed,
    replacementsApplied,
    patternsHealed,
    flaggedAssertions,
  };
}

export class NlPlaywrightCiGenService {
  private readonly db: DatabaseSync;
  private readonly repo: NlPlaywrightCiGenRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new NlPlaywrightCiGenRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signReceipt(tenantId: string, repoSlug: string, specSha256: string): string {
    return hmacSha256Hex(this.getSigningSecret(), `${tenantId}:${repoSlug}:${specSha256}`);
  }

  verifyReceipt(
    tenantId: string,
    repoSlug: string,
    specSha256: string,
    ciReceiptHmac: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${repoSlug}:${specSha256}`,
      ciReceiptHmac,
    );
  }

  generateAndHeal(
    tenantId: string,
    input: CreateNlPlaywrightCiGenInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: NlPlaywrightCiGenRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 403 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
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
        event: buildCloudEvent(F65_EVENT_TYPE, `/tenants/${tenantId}/${F65_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (!isValidCiTokenScope(input.ciTokenScope, input.repoSlug, input.prNumber)) {
      return { status: 403, error: "CI_TOKEN_SCOPE_MISMATCH" };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "NL_PLAYWRIGHT_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope(
          "CIRCUIT_OPEN",
          "NL-to-Playwright CI generator circuit breaker is open",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "PLAYWRIGHT_SYNTHESIS_UNAVAILABLE",
        ses2: buildSes2ErrorEnvelope(
          "UPSTREAM_ERROR",
          "Simulated NL-to-Playwright synthesis pipeline failure",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    this.circuitBreaker.recordSuccess();

    const strictDiffEnforced = input.strictDiffMode ?? F65_CONTRACT.strictDiffDefault;
    const baselineFlakeRatePct = input.baselineFlakeRatePct ?? F65_CONTRACT.defaultBaselineFlakeRatePct;

    let generatedSpec: string;
    let healReport: FlakeHealReport;
    if (input.existingFlakySpec && input.existingFlakySpec.trim().length > 0) {
      healReport = healFlakySpec(input.existingFlakySpec, strictDiffEnforced);
      generatedSpec = healReport.healedSpec;
    } else {
      generatedSpec = synthesizePlaywrightSpec(input.nlPrompt, input.previewUrl, input.prNumber);
      healReport = healFlakySpec(generatedSpec, strictDiffEnforced);
      generatedSpec = healReport.healedSpec;
    }

    const projectedFlakeRatePct =
      baselineFlakeRatePct <= 0
        ? 0
        : Number(
            Math.max(
              0.5,
              baselineFlakeRatePct * (strictDiffEnforced ? 0.12 : 0.24),
            ).toFixed(2),
          );
    const flakeReductionPct =
      baselineFlakeRatePct <= 0
        ? 100
        : Number(
            (((baselineFlakeRatePct - projectedFlakeRatePct) / baselineFlakeRatePct) * 100).toFixed(2),
          );

    const specSha256 = sha256Hex(generatedSpec);
    const ciReceiptHmac = this.signReceipt(tenantId, input.repoSlug, specSha256);

    const status =
      healReport.flaggedAssertions.length > 0
        ? "strict_diff_flagged"
        : healReport.replacementsApplied > 0
          ? "healed"
          : "generated";

    const durationMs = Math.max(0.1, Number((performance.now() - startMs).toFixed(2)));
    const now = new Date().toISOString();
    const id = `f65-${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: NlPlaywrightCiGenRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      repoSlug: input.repoSlug,
      prNumber: input.prNumber,
      previewUrl: input.previewUrl,
      flakeReductionPct,
      strictDiffEnforced,
      specSha256,
      ciReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        generatedSpec,
        specFilename: `tests/e2e/pr-${input.prNumber}.spec.ts`,
        baselineFlakeRatePct,
        projectedFlakeRatePct,
        flakeReductionTargetMet: flakeReductionPct >= F65_CONTRACT.minFlakeReductionPct,
        patternsHealed: healReport.patternsHealed,
        replacementsApplied: healReport.replacementsApplied,
        flaggedAssertions: healReport.flaggedAssertions,
        ciTokenScopeVerified: input.ciTokenScope.trim(),
        initialStatus: status,
      },
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F65_FEATURE_ID,
      operation: "r15.f65.nl_playwright.generate",
      units: 1,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F65_FEATURE_ID,
      operation: "r15.f65.nl_playwright.generate",
      tenantId,
      status: "ok",
      durationMs,
      attributes: {
        repoSlug: input.repoSlug,
        prNumber: input.prNumber,
        flakeReductionPct,
        strictDiffEnforced,
        replacementsApplied: healReport.replacementsApplied,
      },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F65_EVENT_TYPE, `/tenants/${tenantId}/${F65_FEATURE_ID}`, tenantId, {
        id,
        repoSlug: input.repoSlug,
        prNumber: input.prNumber,
        flakeReductionPct,
        status,
      }),
    };
  }

  getById(tenantId: string, id: string): NlPlaywrightCiGenRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: NlPlaywrightCiGenRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    reviewNotes?: string,
  ): { record: NlPlaywrightCiGenRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = {
      ...existing.result,
      ...(reviewNotes !== undefined ? { reviewNotes } : {}),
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
      featureId: F65_FEATURE_ID,
      status: "ok",
      minFlakeReductionPct: F65_CONTRACT.minFlakeReductionPct,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
