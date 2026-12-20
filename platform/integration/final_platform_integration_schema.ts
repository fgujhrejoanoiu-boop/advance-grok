import { z } from "zod";

export const F40_FEATURE_ID = "R15-F40";
export const F40_CONTRACT = "internal.core.v1";
export const F40_EVENT_TYPE = "com.kestrel.r15.final_platform_integration.v1";
export const F40_API_BASE = "/api/v2/advance_grok/final-platform-integration";
export const F40_ALIAS_BASE = "/api/v2/r15-f40";

export const F40_TARGET_PLATFORMS = [
  "P3_KESTREL_AGENTIC_OS",
  "P1_MERIDIAN_REVENUE_OS",
  "P7_VITATALENT_HEALTH_CLOUD",
] as const;

export const F40_PARTICIPATING_REPOS = [
  "R03",
  "R07",
  "R08",
  "R11",
  "R15",
  "R25",
  "R38",
  "R40",
] as const;

export const F40_BINDING_STATUSES = [
  "bound",
  "canary",
  "decoupled_standalone",
  "archived",
] as const;

export const WAVE2_PIPELINE_SEQUENCE = [
  "R40",
  "R11",
  "R38",
  "R03",
  "R15",
  "R25",
  "R07",
] as const;

export const TargetPlatformSchema = z.enum(F40_TARGET_PLATFORMS);
export const ParticipatingRepoSchema = z.enum(F40_PARTICIPATING_REPOS);
export const PlatformBindingStatusSchema = z.enum(F40_BINDING_STATUSES);

export const CreatePlatformBindingSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().trim().min(1).max(128),
  targetPlatform: TargetPlatformSchema.default("P3_KESTREL_AGENTIC_OS"),
  waveId: z.string().trim().min(2).max(64).default("wave-2-q8-28"),
  participatingRepos: z.array(ParticipatingRepoSchema).min(1).max(8),
  oidcIssuer: z.string().url(),
  requireStandaloneGuarantee: z.boolean().default(true),
  simulatePlatformDegraded: z.boolean().optional(),
});

export const UpdatePlatformBindingSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: PlatformBindingStatusSchema,
});

export const VerifyBindingAttestationSchema = z.object({
  targetPlatform: TargetPlatformSchema,
  waveId: z.string().trim().min(2).max(64),
  bindingAttestationHmac: z.string().trim().min(1).max(256),
});

export type TargetPlatform = z.infer<typeof TargetPlatformSchema>;
export type ParticipatingRepo = z.infer<typeof ParticipatingRepoSchema>;
export type PlatformBindingStatus = z.infer<typeof PlatformBindingStatusSchema>;
export type CreatePlatformBindingInput = z.infer<typeof CreatePlatformBindingSchema>;
export type UpdatePlatformBindingInput = z.infer<typeof UpdatePlatformBindingSchema>;
export type VerifyBindingAttestationInput = z.infer<typeof VerifyBindingAttestationSchema>;

export interface Wave2PipelineStage {
  order: number;
  repo: (typeof WAVE2_PIPELINE_SEQUENCE)[number];
  nextRepo: (typeof WAVE2_PIPELINE_SEQUENCE)[number] | null;
  active: boolean;
}

export interface StandaloneGuarantee {
  verified: boolean;
  level: "L1";
  mode: "standalone_capable";
  externalDependencyRequired: boolean;
  decoupledFallbackReady: boolean;
}

export interface PlatformBindingResult {
  pipelineGraph: string;
  pipelineStages: Wave2PipelineStage[];
  participatingRepos: ParticipatingRepo[];
  oidcIssuer: string;
  standaloneGuarantee: StandaloneGuarantee;
  contractVersion: typeof F40_CONTRACT;
  featureId: typeof F40_FEATURE_ID;
}

export interface PlatformBindingRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  targetPlatform: TargetPlatform;
  waveId: string;
  standaloneVerified: boolean;
  bindingAttestationHmac: string;
  status: PlatformBindingStatus;
  version: number;
  payload: CreatePlatformBindingInput;
  result: PlatformBindingResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AuditChainEntry {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  status: PlatformBindingStatus;
  prevChecksum: string;
  auditChecksum: string;
  createdAt: string;
}
