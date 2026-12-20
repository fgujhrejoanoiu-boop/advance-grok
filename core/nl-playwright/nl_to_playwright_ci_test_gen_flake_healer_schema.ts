import { z } from "zod";

export const F65_FEATURE_ID = "R15-F65";
export const F65_EVENT_TYPE = "com.advancegrok.r15.f65.nl_playwright_ci_gen";
export const F65_API_BASE = "/api/v2/nl-to-playwright-ci-test-gen-flake-healer";
export const F65_ALIAS_BASE = "/api/v2/r15-f65";

export const F65_CONTRACT = {
  minFlakeReductionPct: 75,
  defaultBaselineFlakeRatePct: 40,
  strictDiffDefault: true,
} as const;

export const CreateNlPlaywrightCiGenSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  repoSlug: z.string().min(3).max(200),
  prNumber: z.number().int().min(1).max(10_000_000),
  previewUrl: z.string().url().max(1024),
  nlPrompt: z.string().min(5).max(4000),
  ciTokenScope: z.string().min(3).max(256),
  existingFlakySpec: z.string().max(16_000).optional(),
  baselineFlakeRatePct: z.number().min(0).max(100).optional().default(40),
  strictDiffMode: z.boolean().optional().default(true),
  simulateFailure: z.boolean().optional(),
});

export const UpdateNlPlaywrightCiGenSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum([
    "generated",
    "healed",
    "strict_diff_flagged",
    "approved",
    "merged",
    "rejected",
    "archived",
  ]),
  reviewNotes: z.string().max(1000).optional(),
});

export const VerifyCiGenReceiptSchema = z.object({
  repoSlug: z.string().min(3).max(200),
  specSha256: z.string().min(16).max(128),
  ciReceiptHmac: z.string().min(16).max(256),
});

export type CreateNlPlaywrightCiGenInput = z.infer<typeof CreateNlPlaywrightCiGenSchema>;
export type UpdateNlPlaywrightCiGenInput = z.infer<typeof UpdateNlPlaywrightCiGenSchema>;
export type VerifyCiGenReceiptInput = z.infer<typeof VerifyCiGenReceiptSchema>;

export interface NlPlaywrightCiGenRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  repoSlug: string;
  prNumber: number;
  previewUrl: string;
  flakeReductionPct: number;
  strictDiffEnforced: boolean;
  specSha256: string;
  ciReceiptHmac: string;
  status: string;
  version: number;
  payload: Record<string, unknown>;
  result: Record<string, unknown>;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
