import { z } from "zod";

export const F38_FEATURE_ID = "R15-F38" as const;
export const F38_CONTRACT = "contracts.ui.webshell.npm.v1" as const;
export const F38_EVENT_TYPE = "com.kestrel.r15.standalone_web_application.v1" as const;
export const F38_API_BASE = "/api/v2/advance_grok/standalone-web-application" as const;
export const F38_ALIAS_BASE = "/api/v2/r15-f38" as const;

export const BILLING_TIERS = ["free", "pro", "team", "enterprise"] as const;
export type BillingTier = (typeof BILLING_TIERS)[number];

export const SHELL_ROUTES = [
  "/runs",
  "/missions",
  "/memory",
  "/connectors",
  "/guardrails",
] as const;
export type ShellRoute = (typeof SHELL_ROUTES)[number];

export const ONBOARDING_STEPS = [
  "connect_workspace",
  "configure_guardrails",
  "launch_first_run",
  "completed",
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export const WEB_SESSION_STATUSES = ["active", "suspended", "closed"] as const;
export type WebSessionStatus = (typeof WEB_SESSION_STATUSES)[number];

export const CreateWebSessionSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  billingTier: z.enum(BILLING_TIERS).default("pro"),
  activeRoute: z.enum(SHELL_ROUTES).default("/runs"),
  lcpMs: z.number().min(10).max(10000).default(620),
  clsScore: z.number().min(0).max(1).default(0.02),
  inpMs: z.number().min(1).max(2000).default(45),
  onboardingStep: z.enum(ONBOARDING_STEPS).default("connect_workspace"),
  simulateShellDegraded: z.boolean().optional(),
});
export type CreateWebSessionInput = z.infer<typeof CreateWebSessionSchema>;

export const UpdateWebSessionSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(WEB_SESSION_STATUSES),
});
export type UpdateWebSessionInput = z.infer<typeof UpdateWebSessionSchema>;

export const CommandPaletteQuerySchema = z.object({
  query: z.string().min(1).max(120),
});
export type CommandPaletteQueryInput = z.infer<typeof CommandPaletteQuerySchema>;

export interface WebShellRouteEntry {
  path: ShellRoute;
  label: string;
  section: "operations" | "intelligence" | "integrations" | "governance";
  minTier: BillingTier;
  shortcut: string;
  ariaLabel: string;
}

export interface DtcgTokenEntry {
  $value: string | number;
  $type: "color" | "dimension" | "fontFamily" | "number";
  $description: string;
}

export interface W3cDtcgTokenBundle {
  version: "w3c.dtcg.2025.10";
  tokens: {
    colorSurfacePrimary: DtcgTokenEntry;
    colorSurfaceElevated: DtcgTokenEntry;
    colorTextPrimary: DtcgTokenEntry;
    colorAccentBrand: DtcgTokenEntry;
    colorFocusRing: DtcgTokenEntry;
    radiusCard: DtcgTokenEntry;
    fontSans: DtcgTokenEntry;
    contrastRatioMinimum: DtcgTokenEntry;
  };
}

export interface CoreWebVitalsReport {
  lcpMs: number;
  clsScore: number;
  inpMs: number;
  lcpBudgetMs: 1200;
  clsBudget: 0.05;
  inpBudgetMs: 100;
  lcpPassed: boolean;
  clsPassed: boolean;
  inpPassed: boolean;
  allPassed: boolean;
  wcagLevel: "WCAG-2.2-AA";
  wcagCompliant: boolean;
}

export interface BillingTierEntitlements {
  tier: BillingTier;
  maxConcurrentRuns: number;
  maxConnectors: number;
  customGuardrails: boolean;
  auditRetentionDays: number;
  ssoEnabled: boolean;
  commandPaletteEnabled: boolean;
  allowedRoutes: ShellRoute[];
}

export interface CommandPaletteItem {
  id: string;
  title: string;
  subtitle: string;
  route: ShellRoute;
  shortcut: string;
  category: "navigation" | "action" | "governance";
  score: number;
}

export interface WebSessionResult {
  schemaVersion: "internal.core.v1";
  featureId: typeof F38_FEATURE_ID;
  contract: typeof F38_CONTRACT;
  sessionId: string;
  userId: string;
  billingTier: BillingTier;
  activeRoute: ShellRoute;
  onboardingStep: OnboardingStep;
  routeManifest: WebShellRouteEntry[];
  designTokens: W3cDtcgTokenBundle;
  webVitals: CoreWebVitalsReport;
  entitlements: BillingTierEntitlements;
  sessionToken: string;
  sessionHmac: string;
  degradedFallbackUsed: boolean;
  status: WebSessionStatus;
}

export interface WebWorkspaceSessionRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  userId: string;
  billingTier: BillingTier;
  activeRoute: ShellRoute;
  lcpMs: number;
  sessionHmac: string;
  status: WebSessionStatus;
  version: number;
  payloadJson: string;
  resultJson: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
