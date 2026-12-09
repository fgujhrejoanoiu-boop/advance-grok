import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type PlanTier = "free" | "pro" | "business";
export type PaymentProvider = "stripe" | "razorpay" | "system";

export interface PlanDefinition {
  id: PlanTier;
  name: string;
  monthlyPriceUsd: number;
  monthlyPriceInr: number;
  monthlyCredits: number;
  features: readonly string[];
}

export interface CreditPackDefinition {
  id: string;
  name: string;
  credits: number;
  priceUsd: number;
  priceInr: number;
}

export interface BillingAccount {
  workspaceId: string;
  planTier: PlanTier;
  creditBalance: number;
  monthlyAllowance: number;
  stripeCustomerId: string | null;
  razorpayCustomerId: string | null;
  updatedAt: string;
}

export interface LedgerEntry {
  id: number;
  workspaceId: string;
  delta: number;
  reason: string;
  provider: PaymentProvider;
  externalId: string | null;
  createdAt: string;
}

export const BILLING_PLANS: readonly PlanDefinition[] = [
  {
    id: "free",
    name: "Free",
    monthlyPriceUsd: 0,
    monthlyPriceInr: 0,
    monthlyCredits: 100,
    features: ["Local multi-agent chat", "Bring your own API keys", "100 starter credits / month"],
  },
  {
    id: "pro",
    name: "Pro",
    monthlyPriceUsd: 19,
    monthlyPriceInr: 1599,
    monthlyCredits: 2500,
    features: ["2,500 managed AI credits / month", "24/7 cloud workspace access", "10 cloud computer hours / month"],
  },
  {
    id: "business",
    name: "Business",
    monthlyPriceUsd: 49,
    monthlyPriceInr: 3999,
    monthlyCredits: 10000,
    features: ["10,000 managed AI credits / month", "Team workspaces & client seats", "Priority cloud computer hours"],
  },
] as const;

export const CREDIT_PACKS: readonly CreditPackDefinition[] = [
  { id: "starter_500", name: "Starter Pack (500 Credits)", credits: 500, priceUsd: 5, priceInr: 449 },
  { id: "growth_2500", name: "Growth Pack (2,500 Credits)", credits: 2500, priceUsd: 20, priceInr: 1699 },
  { id: "scale_10000", name: "Scale Pack (10,000 Credits)", credits: 10000, priceUsd: 70, priceInr: 5899 },
] as const;

export function getPlanDefinition(tier: PlanTier): PlanDefinition {
  const found = BILLING_PLANS.find((p) => p.id === tier);
  if (!found) throw new Error(`Unknown plan tier: ${tier}`);
  return found;
}

export function isPlanTier(value: unknown): value is PlanTier {
  return value === "free" || value === "pro" || value === "business";
}

export function defaultBillingDbPath(): string {
  const dataDir = process.env.OMB_DATA_DIR || path.join(os.homedir(), ".openmausbot");
  return path.join(dataDir, "billing-wallet.db");
}

export interface CreditResult {
  applied: boolean;
  account: BillingAccount;
}

export interface DebitResult {
  ok: boolean;
  error?: "insufficient_credits" | "invalid_amount";
  account: BillingAccount;
}

export class BillingWalletStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = defaultBillingDbPath()) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS billing_accounts (
        workspace_id TEXT PRIMARY KEY,
        plan_tier TEXT NOT NULL DEFAULT 'free',
        credit_balance INTEGER NOT NULL DEFAULT 100,
        monthly_allowance INTEGER NOT NULL DEFAULT 100,
        stripe_customer_id TEXT,
        razorpay_customer_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS billing_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        delta INTEGER NOT NULL,
        reason TEXT NOT NULL,
        provider TEXT NOT NULL,
        external_id TEXT UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_billing_ledger_workspace ON billing_ledger(workspace_id, id DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  getAccount(workspaceId: string): BillingAccount {
    const existing = this.db
      .prepare(
        `SELECT workspace_id, plan_tier, credit_balance, monthly_allowance, stripe_customer_id, razorpay_customer_id, updated_at
         FROM billing_accounts WHERE workspace_id = ?`,
      )
      .get(workspaceId) as Record<string, unknown> | undefined;

    if (existing) return this.mapAccount(existing);

    const now = new Date().toISOString();
    const freePlan = getPlanDefinition("free");
    this.db
      .prepare(
        `INSERT INTO billing_accounts (workspace_id, plan_tier, credit_balance, monthly_allowance, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(workspaceId, freePlan.id, freePlan.monthlyCredits, freePlan.monthlyCredits, now);

    this.db
      .prepare(
        `INSERT INTO billing_ledger (workspace_id, delta, reason, provider, external_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(workspaceId, freePlan.monthlyCredits, "starter_free_grant", "system", `init:${workspaceId}`, now);

    return {
      workspaceId,
      planTier: freePlan.id,
      creditBalance: freePlan.monthlyCredits,
      monthlyAllowance: freePlan.monthlyCredits,
      stripeCustomerId: null,
      razorpayCustomerId: null,
      updatedAt: now,
    };
  }

  creditAccount(params: {
    workspaceId: string;
    credits: number;
    reason: string;
    provider: PaymentProvider;
    externalId?: string;
    planTier?: PlanTier;
    customerId?: string;
  }): CreditResult {
    const credits = Math.floor(params.credits);
    if (!Number.isFinite(credits) || credits < 0) {
      throw new Error("Credits must be a non-negative integer.");
    }
    const current = this.getAccount(params.workspaceId);

    if (params.externalId) {
      const dup = this.db
        .prepare("SELECT id FROM billing_ledger WHERE external_id = ?")
        .get(params.externalId);
      if (dup) {
        return { applied: false, account: current };
      }
    }

    const now = new Date().toISOString();
    const nextPlan = params.planTier ?? current.planTier;
    const planDef = getPlanDefinition(nextPlan);
    const nextBalance = current.creditBalance + credits;
    const stripeCustomerId = params.provider === "stripe" && params.customerId ? params.customerId : current.stripeCustomerId;
    const razorpayCustomerId = params.provider === "razorpay" && params.customerId ? params.customerId : current.razorpayCustomerId;

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `UPDATE billing_accounts
           SET plan_tier = ?, credit_balance = ?, monthly_allowance = ?, stripe_customer_id = ?, razorpay_customer_id = ?, updated_at = ?
           WHERE workspace_id = ?`,
        )
        .run(nextPlan, nextBalance, planDef.monthlyCredits, stripeCustomerId, razorpayCustomerId, now, params.workspaceId);

      this.db
        .prepare(
          `INSERT INTO billing_ledger (workspace_id, delta, reason, provider, external_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(params.workspaceId, credits, params.reason, params.provider, params.externalId ?? null, now);

      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return { applied: true, account: this.getAccount(params.workspaceId) };
  }

  debitCredits(params: { workspaceId: string; credits: number; reason: string; externalId?: string }): DebitResult {
    const credits = Math.floor(params.credits);
    const current = this.getAccount(params.workspaceId);
    if (!Number.isFinite(credits) || credits <= 0) {
      return { ok: false, error: "invalid_amount", account: current };
    }
    if (current.creditBalance < credits) {
      return { ok: false, error: "insufficient_credits", account: current };
    }

    const now = new Date().toISOString();
    const nextBalance = current.creditBalance - credits;

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("UPDATE billing_accounts SET credit_balance = ?, updated_at = ? WHERE workspace_id = ?")
        .run(nextBalance, now, params.workspaceId);
      this.db
        .prepare(
          `INSERT INTO billing_ledger (workspace_id, delta, reason, provider, external_id, created_at)
           VALUES (?, ?, ?, 'system', ?, ?)`,
        )
        .run(params.workspaceId, -credits, params.reason, params.externalId ?? null, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return { ok: true, account: this.getAccount(params.workspaceId) };
  }

  listLedger(workspaceId: string, limit = 25): LedgerEntry[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, workspace_id, delta, reason, provider, external_id, created_at
         FROM billing_ledger WHERE workspace_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(workspaceId, safeLimit) as Record<string, unknown>[];

    return rows.map((row) => ({
      id: Number(row.id),
      workspaceId: String(row.workspace_id),
      delta: Number(row.delta),
      reason: String(row.reason),
      provider: String(row.provider) as PaymentProvider,
      externalId: row.external_id == null ? null : String(row.external_id),
      createdAt: String(row.created_at),
    }));
  }

  private mapAccount(row: Record<string, unknown>): BillingAccount {
    return {
      workspaceId: String(row.workspace_id),
      planTier: String(row.plan_tier) as PlanTier,
      creditBalance: Number(row.credit_balance),
      monthlyAllowance: Number(row.monthly_allowance),
      stripeCustomerId: row.stripe_customer_id == null ? null : String(row.stripe_customer_id),
      razorpayCustomerId: row.razorpay_customer_id == null ? null : String(row.razorpay_customer_id),
      updatedAt: String(row.updated_at),
    };
  }
}

let sharedStore: BillingWalletStore | null = null;

export function billingWalletStore(): BillingWalletStore {
  sharedStore ??= new BillingWalletStore();
  return sharedStore;
}
