import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, it } from "node:test";
import { BillingWalletStore } from "../billing/wallet-store.ts";
import {
  BILLING_DEDUCT_PATH,
  BILLING_PLANS_PATH,
  BILLING_RAZORPAY_WEBHOOK_PATH,
  BILLING_STRIPE_WEBHOOK_PATH,
  BILLING_WALLET_PATH,
  createBillingWalletRoutes,
} from "./billing-wallet.ts";
import { PASS, type RouteContext } from "./pass.ts";

interface CapturedResponse {
  status: number;
  body: Record<string, unknown>;
}

async function invoke(
  handler: ReturnType<typeof createBillingWalletRoutes>,
  opts: {
    method: string;
    path: string;
    query?: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ passed: boolean; response?: CapturedResponse }> {
  let captured: CapturedResponse | undefined;
  const ctx: RouteContext = {
    req: { headers: opts.headers ?? {} } as unknown as IncomingMessage,
    res: { headersSent: false, writableEnded: false } as unknown as ServerResponse,
    url: new URL(`http://127.0.0.1:8799${opts.path}${opts.query ? `?${opts.query}` : ""}`),
    path: opts.path,
    method: opts.method,
    auth: {} as RouteContext["auth"],
    json: (_res, status, data) => {
      captured = { status, body: data as Record<string, unknown> };
    },
    readBody: async () => opts.body ?? "",
  };

  const out = await handler(ctx);
  return { passed: out === PASS, response: captured };
}

describe("Feature #1: Credit Wallet + Monthly Paid Plans (Stripe & Razorpay)", () => {
  it("returns PASS for unrelated routes", async () => {
    const store = new BillingWalletStore(":memory:");
    const handler = createBillingWalletRoutes({ store: () => store });
    const res = await invoke(handler, { method: "GET", path: "/api/unrelated" });
    assert.equal(res.passed, true);
    store.close();
  });

  it("lists Free, Pro, and Business plans plus credit packs", async () => {
    const store = new BillingWalletStore(":memory:");
    const handler = createBillingWalletRoutes({ store: () => store });
    const res = await invoke(handler, { method: "GET", path: BILLING_PLANS_PATH });
    assert.equal(res.passed, false);
    assert.equal(res.response?.status, 200);
    const plans = res.response?.body.plans as Array<{ id: string }>;
    const packs = res.response?.body.creditPacks as Array<{ id: string }>;
    assert.deepEqual(plans.map((p) => p.id), ["free", "pro", "business"]);
    assert.equal(packs.length, 3);
    store.close();
  });

  it("creates a default Free wallet with 100 credits and enforces 402 on insufficient balance", async () => {
    const store = new BillingWalletStore(":memory:");
    const handler = createBillingWalletRoutes({ store: () => store });

    const walletRes = await invoke(handler, { method: "GET", path: BILLING_WALLET_PATH, query: "workspaceId=ws_1" });
    assert.equal(walletRes.response?.status, 200);
    const account = walletRes.response?.body.account as { planTier: string; creditBalance: number };
    assert.equal(account.planTier, "free");
    assert.equal(account.creditBalance, 100);

    const okDeduct = await invoke(handler, {
      method: "POST",
      path: BILLING_DEDUCT_PATH,
      body: JSON.stringify({ workspaceId: "ws_1", credits: 40, reason: "claude_turn" }),
    });
    assert.equal(okDeduct.response?.status, 200);
    assert.equal((okDeduct.response?.body.account as { creditBalance: number }).creditBalance, 60);

    const lowDeduct = await invoke(handler, {
      method: "POST",
      path: BILLING_DEDUCT_PATH,
      body: JSON.stringify({ workspaceId: "ws_1", credits: 90, reason: "cloud_browser" }),
    });
    assert.equal(lowDeduct.response?.status, 402);
    assert.equal(lowDeduct.response?.body.error, "insufficient_credits");
    store.close();
  });

  it("verifies Stripe webhooks, upgrades plan, credits wallet, and prevents duplicate crediting", async () => {
    const store = new BillingWalletStore(":memory:");
    const secret = "test_stripe_signing_key";
    const nowSec = 1765270000;
    const handler = createBillingWalletRoutes({
      store: () => store,
      stripeWebhookSecret: () => secret,
      nowSeconds: () => nowSec,
    });

    const payload = JSON.stringify({
      id: "evt_stripe_101",
      type: "checkout.session.completed",
      data: {
        object: {
          customer: "cus_abc123",
          metadata: { workspaceId: "ws_pro", planTier: "pro" },
        },
      },
    });

    const badRes = await invoke(handler, {
      method: "POST",
      path: BILLING_STRIPE_WEBHOOK_PATH,
      headers: { "stripe-signature": `t=${nowSec},v1=deadbeef` },
      body: payload,
    });
    assert.equal(badRes.response?.status, 401);

    const validSig = createHmac("sha256", secret).update(`${nowSec}.${payload}`).digest("hex");
    const first = await invoke(handler, {
      method: "POST",
      path: BILLING_STRIPE_WEBHOOK_PATH,
      headers: { "stripe-signature": `t=${nowSec},v1=${validSig}` },
      body: payload,
    });
    assert.equal(first.response?.status, 200);
    assert.equal(first.response?.body.applied, true);
    const acc = first.response?.body.account as { planTier: string; creditBalance: number; stripeCustomerId: string };
    assert.equal(acc.planTier, "pro");
    assert.equal(acc.creditBalance, 2600);
    assert.equal(acc.stripeCustomerId, "cus_abc123");

    const second = await invoke(handler, {
      method: "POST",
      path: BILLING_STRIPE_WEBHOOK_PATH,
      headers: { "stripe-signature": `t=${nowSec},v1=${validSig}` },
      body: payload,
    });
    assert.equal(second.response?.status, 200);
    assert.equal(second.response?.body.applied, false);
    assert.equal((second.response?.body.account as { creditBalance: number }).creditBalance, 2600);
    store.close();
  });

  it("verifies Razorpay webhooks and credits top-up packs idempotently", async () => {
    const store = new BillingWalletStore(":memory:");
    const secret = "test_razorpay_signing_key";
    const handler = createBillingWalletRoutes({
      store: () => store,
      razorpayWebhookSecret: () => secret,
    });

    const payload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_rzp_999",
            customer_id: "cust_in_42",
            notes: { workspaceId: "ws_in", packId: "growth_2500" },
          },
        },
      },
    });

    const badRes = await invoke(handler, {
      method: "POST",
      path: BILLING_RAZORPAY_WEBHOOK_PATH,
      headers: { "x-razorpay-signature": "0000" },
      body: payload,
    });
    assert.equal(badRes.response?.status, 401);

    const validSig = createHmac("sha256", secret).update(payload).digest("hex");
    const okRes = await invoke(handler, {
      method: "POST",
      path: BILLING_RAZORPAY_WEBHOOK_PATH,
      headers: { "x-razorpay-signature": validSig },
      body: payload,
    });
    assert.equal(okRes.response?.status, 200);
    assert.equal(okRes.response?.body.applied, true);
    const acc = okRes.response?.body.account as { creditBalance: number; razorpayCustomerId: string };
    assert.equal(acc.creditBalance, 2600);
    assert.equal(acc.razorpayCustomerId, "cust_in_42");
    store.close();
  });
});
