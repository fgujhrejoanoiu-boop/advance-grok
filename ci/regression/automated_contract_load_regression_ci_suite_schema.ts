import { z } from "zod";

export const F15_FEATURE_ID = "R15-F15";
export const F15_EVENT_TYPE = "com.kestrel.r15.automated_contract_load_regression_ci_suite.v1";
export const F15_API_BASE = "/api/v2/advance_grok/automated-contract-load-regression-ci-suite";
export const F15_ALIAS_BASE = "/api/v2/r15-f15";

export const ContractCheckSchema = z.object({
  name: z.string().min(1),
  passed: z.boolean(),
});

export const CreateCiSuiteRunSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  suiteName: z.string().min(2).max(128),
  targetRef: z.string().min(2).max(128),
  contractChecks: z.array(ContractCheckSchema).min(1).max(100),
  latencySamplesMs: z.array(z.number().nonnegative()).min(1).max(500),
  slaP95BudgetMs: z.number().positive().default(180),
  simulatePoolDegraded: z.boolean().optional(),
});

export const CiSuiteRunStatusSchema = z.enum([
  "passed",
  "failed",
  "waived",
  "archived",
  "degraded_fallback",
]);

export const UpdateCiSuiteRunSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: CiSuiteRunStatusSchema,
  notes: z.string().max(500).optional(),
});

export type ContractCheck = z.infer<typeof ContractCheckSchema>;
export type CreateCiSuiteRunInput = z.infer<typeof CreateCiSuiteRunSchema>;
export type UpdateCiSuiteRunInput = z.infer<typeof UpdateCiSuiteRunSchema>;
export type CiSuiteRunStatus = z.infer<typeof CiSuiteRunStatusSchema>;

export interface CiSuiteEvaluationResult {
  totalChecks: number;
  passedChecks: number;
  failedChecks: string[];
  passRate: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
  slaP95BudgetMs: number;
  contractsPassed: boolean;
  latencyWithinBudget: boolean;
  degradedFallbackUsed: boolean;
  evidenceDigest: string;
  notes?: string;
  updatedBy?: string;
}

export interface CiSuiteRunRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  suiteName: string;
  targetRef: string;
  passRate: number;
  p95Ms: number;
  status: CiSuiteRunStatus;
  version: number;
  payload: CreateCiSuiteRunInput;
  result: CiSuiteEvaluationResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}
