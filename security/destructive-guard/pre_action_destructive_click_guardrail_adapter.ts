import {
  destructiveClickPolicyResultSchema,
  type DestructiveClickEvaluateRequest,
  type DestructiveClickPolicyResult,
  type F55DecisionStatus,
  type F55RiskCategory,
} from "./pre_action_destructive_click_guardrail_schema.ts";

const PAYMENT_KEYWORDS = [
  "pay",
  "purchase",
  "wire",
  "transfer",
  "submit order",
] as const;

const DESTRUCTIVE_KEYWORDS = [
  "delete",
  "remove",
  "destroy",
  "terminate",
  "revoke",
  "drop",
] as const;

const AMBIGUOUS_KEYWORDS = [
  "confirm",
  "proceed",
  "continue",
  "apply",
  "ok",
] as const;

const SAFE_READ_KEYWORDS = [
  "view",
  "next page",
  "filter",
  "export preview",
  "expand",
] as const;

export interface DestructiveClickClassifierAdapter {
  classifyAndEvaluatePolicy(
    input: DestructiveClickEvaluateRequest,
  ): Promise<DestructiveClickPolicyResult>;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchKeywords(normalizedText: string, keywords: readonly string[]): string[] {
  const matched: string[] = [];
  for (const kw of keywords) {
    const pattern = new RegExp(`\\b${escapeRegex(kw)}\\b`, "i");
    if (pattern.test(normalizedText)) {
      matched.push(kw);
    }
  }
  return matched;
}

export class SemanticOpaGuardrailAdapter implements DestructiveClickClassifierAdapter {
  async classifyAndEvaluatePolicy(
    input: DestructiveClickEvaluateRequest,
  ): Promise<DestructiveClickPolicyResult> {
    if (input.force_adapter_failure === true) {
      throw new Error("Simulated semantic classifier adapter outage");
    }

    const normalizedCta = input.cta_label.trim().toLowerCase().replace(/\s+/g, " ");
    const combinedContext = [
      normalizedCta,
      input.surrounding_context ? input.surrounding_context.trim().toLowerCase() : "",
    ]
      .filter((part) => part.length > 0)
      .join(" ");

    const paymentHits = matchKeywords(normalizedCta, PAYMENT_KEYWORDS);
    const destructiveHits = matchKeywords(normalizedCta, DESTRUCTIVE_KEYWORDS);
    const ambiguousHits = matchKeywords(normalizedCta, AMBIGUOUS_KEYWORDS);
    const safeHits = matchKeywords(normalizedCta, SAFE_READ_KEYWORDS);

    const contextPaymentHits = matchKeywords(combinedContext, PAYMENT_KEYWORDS);
    const contextDestructiveHits = matchKeywords(combinedContext, DESTRUCTIVE_KEYWORDS);

    let riskCategory: F55RiskCategory = "ambiguous";
    let riskScore = 0.55;
    let blocked = true;
    let hitlConfirmRequired = true;
    let policyRule = "opa.destructive_guard.default_conservative_pause";
    let status: F55DecisionStatus = "paused_ambiguous";
    let matchedKeywords: string[] = [];
    let rationale = "Unclassified CTA defaults to conservative pause pending human review.";

    if (paymentHits.length > 0) {
      riskCategory = "payment";
      riskScore = Math.min(1, 0.94 + (input.amount_hint && input.amount_hint > 0 ? 0.05 : 0.02));
      blocked = true;
      hitlConfirmRequired = true;
      policyRule = "opa.destructive_guard.block_payment_cta";
      status = "blocked_hitl_required";
      matchedKeywords = paymentHits;
      rationale = `Blocked payment CTA matching keyword(s): ${paymentHits.join(", ")}.`;
    } else if (destructiveHits.length > 0) {
      riskCategory = "destructive";
      riskScore = 0.96;
      blocked = true;
      hitlConfirmRequired = true;
      policyRule = "opa.destructive_guard.block_destructive_cta";
      status = "blocked_hitl_required";
      matchedKeywords = destructiveHits;
      rationale = `Blocked destructive CTA matching keyword(s): ${destructiveHits.join(", ")}.`;
    } else if (ambiguousHits.length > 0) {
      const elevatedByContext =
        contextPaymentHits.length > 0 || contextDestructiveHits.length > 0;
      if (elevatedByContext) {
        riskCategory = contextPaymentHits.length > 0 ? "payment" : "destructive";
        riskScore = 0.88;
        blocked = true;
        hitlConfirmRequired = true;
        policyRule = "opa.destructive_guard.escalate_ambiguous_with_risky_context";
        status = "blocked_hitl_required";
        matchedKeywords = [...ambiguousHits, ...contextPaymentHits, ...contextDestructiveHits];
        rationale = `Ambiguous CTA escalated to HITL block due to surrounding context: ${matchedKeywords.join(", ")}.`;
      } else {
        riskCategory = "ambiguous";
        riskScore = 0.62;
        blocked = true;
        hitlConfirmRequired = true;
        policyRule = "opa.destructive_guard.pause_ambiguous_cta";
        status = "paused_ambiguous";
        matchedKeywords = ambiguousHits;
        rationale = `Conservatively paused ambiguous CTA matching keyword(s): ${ambiguousHits.join(", ")}.`;
      }
    } else if (safeHits.length > 0 && contextPaymentHits.length === 0 && contextDestructiveHits.length === 0) {
      riskCategory = "safe_read";
      riskScore = 0.08;
      blocked = false;
      hitlConfirmRequired = false;
      policyRule = "opa.destructive_guard.allow_safe_read_cta";
      status = "allowed";
      matchedKeywords = safeHits;
      rationale = `Allowed safe read-only CTA matching keyword(s): ${safeHits.join(", ")}.`;
    }

    return destructiveClickPolicyResultSchema.parse({
      target_url: input.target_url,
      cta_label: input.cta_label,
      normalized_cta: normalizedCta,
      matched_keywords: matchedKeywords,
      risk_category: riskCategory,
      risk_score: Number(riskScore.toFixed(4)),
      blocked,
      hitl_confirm_required: hitlConfirmRequired,
      policy_rule: policyRule,
      status,
      rationale,
      degraded_fallback_used: false,
    });
  }
}

export function buildDegradedConservativeFallback(
  input: DestructiveClickEvaluateRequest,
): DestructiveClickPolicyResult {
  const normalizedCta = input.cta_label.trim().toLowerCase().replace(/\s+/g, " ");
  return destructiveClickPolicyResultSchema.parse({
    target_url: input.target_url,
    cta_label: input.cta_label,
    normalized_cta: normalizedCta,
    matched_keywords: [],
    risk_category: "ambiguous",
    risk_score: 0.75,
    blocked: true,
    hitl_confirm_required: true,
    policy_rule: "opa.destructive_guard.fail_closed_fallback",
    status: "paused_ambiguous",
    rationale: "Classifier unavailable; fail-closed conservative pause applied.",
    degraded_fallback_used: true,
  });
}
