import {
  BILLING_PLANS,
  CREDIT_PACKS,
  billingWalletStore,
  getPlanDefinition,
  isPlanTier,
  type BillingWalletStore,
  type PlanTier,
} from "../billing/wallet-store.ts";
import { verifyRazorpaySignature, verifyStripeSignature } from "../billing/webhook-verify.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export const BILLING_PLANS_PATH = "/api/billing/plans";
export const BILLING_WALLET_PATH = "/api/billing/wallet";
export const BILLING_DEDUCT_PATH = "/api/billing/deduct";
export const BILLING_STRIPE_WEBHOOK_PATH = "/api/billing/webhooks/stripe";
export const BILLING_RAZORPAY_WEBHOOK_PATH = "/api/billing/webhooks/razorpay";

export interface BillingWalletRouteDeps {
  store?: () => BillingWalletStore;
  stripeWebhookSecret?: () => string;
  razorpayWebhookSecret?: () => string;
  nowSeconds?: () => number;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function resolveWorkspaceId(url: URL, body?: Record<string, unknown>): string {
  const fromQuery = url.searchParams.get("workspaceId")?.trim();
  if (fromQuery) return fromQuery;
  const fromBody = typeof body?.workspaceId === "string" ? body.workspaceId.trim() : "";
  return fromBody || "default";
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function resolveCreditsFromMetadata(meta: Record<string, unknown>): { credits: number; planTier?: PlanTier } {
  const rawPlan = meta.planTier ?? meta.plan_tier;
  const planTier = isPlanTier(rawPlan) ? rawPlan : undefined;

  const packId = typeof meta.packId === "string" ? meta.packId : typeof meta.pack_id === "string" ? meta.pack_id : "";
  if (packId) {
    const pack = CREDIT_PACKS.find((p) => p.id === packId);
    if (pack) return { credits: pack.credits, planTier };
  }

  const explicitCredits = Number(meta.credits);
  if (Number.isFinite(explicitCredits) && explicitCredits > 0) {
    return { credits: Math.floor(explicitCredits), planTier };
  }

  if (planTier) {
    return { credits: getPlanDefinition(planTier).monthlyCredits, planTier };
  }

  return { credits: 0, planTier };
}

export function createBillingWalletRoutes(deps: BillingWalletRouteDeps = {}): RouteHandler {
  const getStore = deps.store ?? billingWalletStore;
  const getStripeSecret = deps.stripeWebhookSecret ?? (() => process.env.STRIPE_WEBHOOK_SECRET ?? "");
  const getRazorpaySecret = deps.razorpayWebhookSecret ?? (() => process.env.RAZORPAY_WEBHOOK_SECRET ?? "");

  return async ({ req, res, url, path, method, json, readBody }) => {
    if (path === BILLING_PLANS_PATH) {
      if (method !== "GET") return json(res, 405, { error: "Use GET." });
      return json(res, 200, { plans: BILLING_PLANS, creditPacks: CREDIT_PACKS });
    }

    if (path === BILLING_WALLET_PATH) {
      if (method !== "GET") return json(res, 405, { error: "Use GET." });
      const workspaceId = resolveWorkspaceId(url);
      const store = getStore();
      const account = store.getAccount(workspaceId);
      const ledger = store.listLedger(workspaceId, 20);
      return json(res, 200, { account, ledger });
    }

    if (path === BILLING_DEDUCT_PATH) {
      if (method !== "POST") return json(res, 405, { error: "Use POST." });
      const raw = await readBody(req);
      const body = parseJsonObject(raw);
      if (!body) return json(res, 400, { error: "Invalid JSON body." });

      const workspaceId = resolveWorkspaceId(url, body);
      const credits = Number(body.credits);
      const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "ai_usage";
      const externalId = typeof body.externalId === "string" && body.externalId.trim() ? body.externalId.trim() : undefined;

      const result = getStore().debitCredits({ workspaceId, credits, reason, externalId });
      if (!result.ok) {
        const status = result.error === "insufficient_credits" ? 402 : 400;
        return json(res, status, { error: result.error, account: result.account });
      }
      return json(res, 200, { ok: true, account: result.account });
    }

    if (path === BILLING_STRIPE_WEBHOOK_PATH) {
      if (method !== "POST") return json(res, 405, { error: "Use POST." });
      const raw = await readBody(req);
      const secret = getStripeSecret();
      const signature = headerValue(req.headers, "stripe-signature");
      if (!verifyStripeSignature({ rawBody: raw, signatureHeader: signature, webhookSecret: secret, nowSeconds: deps.nowSeconds?.() })) {
        return json(res, 401, { error: "Invalid Stripe webhook signature." });
      }

      const event = parseJsonObject(raw);
      if (!event) return json(res, 400, { error: "Invalid Stripe event payload." });

      const eventId = typeof event.id === "string" ? event.id : "";
      const eventType = typeof event.type === "string" ? event.type : "";
      const dataObj = ((event.data as Record<string, unknown> | undefined)?.object ?? {}) as Record<string, unknown>;
      const metadata = (dataObj.metadata && typeof dataObj.metadata === "object" ? dataObj.metadata : {}) as Record<string, unknown>;

      if (eventType !== "checkout.session.completed" && eventType !== "invoice.paid") {
        return json(res, 200, { received: true, ignored: true });
      }

      const workspaceId = typeof metadata.workspaceId === "string" && metadata.workspaceId.trim() ? metadata.workspaceId.trim() : "default";
      const { credits, planTier } = resolveCreditsFromMetadata(metadata);
      const customerId = typeof dataObj.customer === "string" ? dataObj.customer : undefined;

      const result = getStore().creditAccount({
        workspaceId,
        credits,
        planTier,
        customerId,
        reason: `stripe:${eventType}`,
        provider: "stripe",
        externalId: eventId ? `stripe:${eventId}` : undefined,
      });

      return json(res, 200, { received: true, applied: result.applied, account: result.account });
    }

    if (path === BILLING_RAZORPAY_WEBHOOK_PATH) {
      if (method !== "POST") return json(res, 405, { error: "Use POST." });
      const raw = await readBody(req);
      const secret = getRazorpaySecret();
      const signature = headerValue(req.headers, "x-razorpay-signature");
      if (!verifyRazorpaySignature({ rawBody: raw, signatureHeader: signature, webhookSecret: secret })) {
        return json(res, 401, { error: "Invalid Razorpay webhook signature." });
      }

      const event = parseJsonObject(raw);
      if (!event) return json(res, 400, { error: "Invalid Razorpay event payload." });

      const eventType = typeof event.event === "string" ? event.event : "";
      if (eventType !== "payment.captured" && eventType !== "subscription.charged") {
        return json(res, 200, { received: true, ignored: true });
      }

      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const paymentEntity = ((payload.payment as Record<string, unknown> | undefined)?.entity ?? {}) as Record<string, unknown>;
      const notes = (paymentEntity.notes && typeof paymentEntity.notes === "object" ? paymentEntity.notes : {}) as Record<string, unknown>;

      const paymentId = typeof paymentEntity.id === "string" ? paymentEntity.id : "";
      const workspaceId = typeof notes.workspaceId === "string" && notes.workspaceId.trim() ? notes.workspaceId.trim() : "default";
      const { credits, planTier } = resolveCreditsFromMetadata(notes);
      const customerId = typeof paymentEntity.customer_id === "string" ? paymentEntity.customer_id : undefined;

      const result = getStore().creditAccount({
        workspaceId,
        credits,
        planTier,
        customerId,
        reason: `razorpay:${eventType}`,
        provider: "razorpay",
        externalId: paymentId ? `razorpay:${paymentId}` : undefined,
      });

      return json(res, 200, { received: true, applied: result.applied, account: result.account });
    }

    return PASS;
  };
}

export const billingWalletRoutes: RouteHandler = createBillingWalletRoutes();
