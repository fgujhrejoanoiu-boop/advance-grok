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
import { WcagKeyboardAuditorRepository } from "./autonomous_wcag_2_2_keyboard_flow_auditor_adapter.ts";
import {
  F64_CONTRACT,
  F64_EVENT_TYPE,
  F64_FEATURE_ID,
  type CreateWcagAuditInput,
  type FocusableNodeInput,
  type WcagKeyboardAuditRecord,
} from "./autonomous_wcag_2_2_keyboard_flow_auditor_schema.ts";

interface KeyboardFlowStep {
  key: "Tab" | "Shift+Tab" | "Enter" | "Escape";
  fromNodeId: string | null;
  toNodeId: string;
  trapped: boolean;
  focusVisible: boolean;
}

interface UxCritiqueFinding {
  source: "R38";
  wcagCriterion: string;
  severity: "critical" | "high" | "medium";
  nodeId: string;
  category: "keyboard_trap" | "aria_role" | "aria_name" | "focus_visible" | "focus_order";
  message: string;
  remediation: string;
}

export class WcagKeyboardAuditorService {
  private readonly db: DatabaseSync;
  private readonly repo: WcagKeyboardAuditorRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new WcagKeyboardAuditorRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signReceipt(tenantId: string, targetUrl: string, wcagLevel: string): string {
    return hmacSha256Hex(this.getSigningSecret(), `${tenantId}:${targetUrl}:${wcagLevel}`);
  }

  verifyReceipt(
    tenantId: string,
    targetUrl: string,
    wcagLevel: string,
    receiptHex: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${targetUrl}:${wcagLevel}`,
      receiptHex,
    );
  }

  private simulateKeyboardTraversal(nodes: FocusableNodeInput[]): {
    traversalLog: KeyboardFlowStep[];
    keyboardTrapsFound: number;
    ariaViolationsFound: number;
    focusVisibilityViolations: number;
    uxCritiqueFindings: UxCritiqueFinding[];
  } {
    const traversalLog: KeyboardFlowStep[] = [];
    const uxCritiqueFindings: UxCritiqueFinding[] = [];
    const customWidgetSet = new Set<string>(F64_CONTRACT.customWidgetTags);

    let keyboardTrapsFound = 0;
    let ariaViolationsFound = 0;
    let focusVisibilityViolations = 0;
    let prevNodeId: string | null = null;

    for (const node of nodes) {
      const trapped = node.trapsFocus === true;
      const focusVisible = node.focusVisible !== false;
      const tagLower = node.tag.toLowerCase();

      // Forward Tab step
      traversalLog.push({
        key: "Tab",
        fromNodeId: prevNodeId,
        toNodeId: node.id,
        trapped,
        focusVisible,
      });

      // Enter / Escape probe for interactive activation & dismissal
      traversalLog.push({
        key: "Enter",
        fromNodeId: node.id,
        toNodeId: node.id,
        trapped,
        focusVisible,
      });
      traversalLog.push({
        key: "Escape",
        fromNodeId: node.id,
        toNodeId: trapped ? node.id : (prevNodeId ?? node.id),
        trapped,
        focusVisible,
      });

      // WCAG 2.1.2: No Keyboard Trap (100% detection)
      if (trapped) {
        keyboardTrapsFound += 1;
        uxCritiqueFindings.push({
          source: "R38",
          wcagCriterion: "2.1.2",
          severity: "critical",
          nodeId: node.id,
          category: "keyboard_trap",
          message: `Focus is trapped on <${tagLower}> #${node.id}; Escape and Tab cannot exit.`,
          remediation:
            "Ensure Tab, Shift+Tab, and Escape release focus or move focus to a known return trigger.",
        });
      }

      // WCAG 4.1.2: Name, Role, Value for custom interactive widgets (div/span)
      if (customWidgetSet.has(tagLower)) {
        const missingRole = !node.role || node.role.trim().length === 0;
        const missingAriaLabel = !node.ariaLabel || node.ariaLabel.trim().length === 0;
        if (missingRole) {
          ariaViolationsFound += 1;
          uxCritiqueFindings.push({
            source: "R38",
            wcagCriterion: "4.1.2",
            severity: "high",
            nodeId: node.id,
            category: "aria_role",
            message: `Custom interactive widget <${tagLower}> #${node.id} is missing an explicit ARIA role.`,
            remediation: `Use a native semantic element or add an appropriate role attribute (e.g. role="button") on #${node.id}.`,
          });
        }
        if (missingAriaLabel) {
          ariaViolationsFound += 1;
          uxCritiqueFindings.push({
            source: "R38",
            wcagCriterion: "4.1.2",
            severity: "high",
            nodeId: node.id,
            category: "aria_name",
            message: `Custom interactive widget <${tagLower}> #${node.id} is missing an accessible name (ariaLabel).`,
            remediation: `Provide a descriptive aria-label or visible associated label for screen-reader users on #${node.id}.`,
          });
        }
      }

      // WCAG 2.4.7 / 2.4.11: Focus Visible & Not Obscured
      if (!focusVisible) {
        focusVisibilityViolations += 1;
        uxCritiqueFindings.push({
          source: "R38",
          wcagCriterion: "2.4.11/2.4.7",
          severity: "medium",
          nodeId: node.id,
          category: "focus_visible",
          message: `Node <${tagLower}> #${node.id} does not show a visible, unobscured focus indicator.`,
          remediation:
            "Restore a high-contrast :focus-visible outline and ensure sticky headers/overlays do not obscure focus.",
        });
      }

      // Advisory R38 critique for positive tabindex anti-pattern
      if (node.tabIndex !== undefined && node.tabIndex > 0) {
        uxCritiqueFindings.push({
          source: "R38",
          wcagCriterion: "2.4.3",
          severity: "medium",
          nodeId: node.id,
          category: "focus_order",
          message: `Node #${node.id} uses positive tabIndex=${node.tabIndex}, risking illogical screen-reader focus order.`,
          remediation: "Prefer DOM order with tabIndex=0 or tabIndex=-1 for programmatic focus.",
        });
      }

      prevNodeId = node.id;
    }

    // Reverse Shift+Tab pass to verify backward keyboard navigation
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const current = nodes[i];
      const nextBackward = i > 0 ? nodes[i - 1] : null;
      const trapped = current.trapsFocus === true;
      traversalLog.push({
        key: "Shift+Tab",
        fromNodeId: current.id,
        toNodeId: trapped ? current.id : (nextBackward?.id ?? current.id),
        trapped,
        focusVisible: current.focusVisible !== false,
      });
    }

    return {
      traversalLog,
      keyboardTrapsFound,
      ariaViolationsFound,
      focusVisibilityViolations,
      uxCritiqueFindings,
    };
  }

  runAudit(
    tenantId: string,
    input: CreateWcagAuditInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: WcagKeyboardAuditRecord;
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
        event: buildCloudEvent(F64_EVENT_TYPE, `/tenants/${tenantId}/${F64_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (input.readOnlyConfirmed !== true) {
      return { status: 400, error: "READ_ONLY_MODE_REQUIRED" };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "WCAG_AUDITOR_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope(
          "CIRCUIT_OPEN",
          "WCAG 2.2 keyboard-flow auditor circuit breaker is open",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "AUDITOR_RUNNER_UNAVAILABLE",
        ses2: buildSes2ErrorEnvelope(
          "UPSTREAM_ERROR",
          "Simulated WCAG keyboard-flow runner failure",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    this.circuitBreaker.recordSuccess();

    const analysis = this.simulateKeyboardTraversal(input.focusableNodes);
    const status =
      analysis.keyboardTrapsFound > 0
        ? "traps_detected"
        : analysis.ariaViolationsFound > 0 || analysis.focusVisibilityViolations > 0
          ? "violations_found"
          : "passed";

    const auditReceiptHmac = this.signReceipt(tenantId, input.targetUrl, input.wcagLevel);
    const durationMs = Math.max(0.1, Number((performance.now() - startMs).toFixed(2)));
    const now = new Date().toISOString();
    const id = `f64-${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: WcagKeyboardAuditRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      targetUrl: input.targetUrl,
      wcagLevel: input.wcagLevel,
      keyboardTrapsFound: analysis.keyboardTrapsFound,
      ariaViolationsFound: analysis.ariaViolationsFound,
      auditReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        wcagVersion: F64_CONTRACT.wcagVersion,
        environment: input.environment,
        readOnlyEnforced: true,
        supportedKeys: [...F64_CONTRACT.supportedKeys],
        nodesAudited: input.focusableNodes.length,
        focusVisibilityViolations: analysis.focusVisibilityViolations,
        traversalSteps: analysis.traversalLog.length,
        traversalLog: analysis.traversalLog,
        uxCritiqueFindings: analysis.uxCritiqueFindings,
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
      featureId: F64_FEATURE_ID,
      operation: "r15.f64.wcag_audit.run",
      units: 1,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F64_FEATURE_ID,
      operation: "r15.f64.wcag_audit.run",
      tenantId,
      status: "ok",
      durationMs,
      attributes: {
        wcagLevel: input.wcagLevel,
        environment: input.environment,
        nodesAudited: input.focusableNodes.length,
        keyboardTrapsFound: analysis.keyboardTrapsFound,
        ariaViolationsFound: analysis.ariaViolationsFound,
      },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F64_EVENT_TYPE, `/tenants/${tenantId}/${F64_FEATURE_ID}`, tenantId, {
        id,
        targetUrl: input.targetUrl,
        wcagLevel: input.wcagLevel,
        keyboardTrapsFound: analysis.keyboardTrapsFound,
        ariaViolationsFound: analysis.ariaViolationsFound,
        status,
      }),
    };
  }

  getById(tenantId: string, id: string): WcagKeyboardAuditRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: WcagKeyboardAuditRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    remediationNotes?: string,
  ): { record: WcagKeyboardAuditRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = {
      ...existing.result,
      ...(remediationNotes !== undefined ? { remediationNotes } : {}),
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
      featureId: F64_FEATURE_ID,
      status: "ok",
      wcagVersion: F64_CONTRACT.wcagVersion,
      supportedKeys: [...F64_CONTRACT.supportedKeys],
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
