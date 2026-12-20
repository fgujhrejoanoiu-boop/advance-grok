import { z } from "zod";

export const F31_FEATURE_ID = "R15-F31";
export const F31_CONTRACT = "internal.core.v1";
export const F31_EVENT_TYPE = "com.kestrel.r15.air_gapped_sovereign_docker_helm_bundle.v1";
export const F31_API_BASE = "/api/v2/advance_grok/air-gapped-sovereign-docker-helm-bundle";
export const F31_ALIAS_BASE = "/api/v2/r15-f31";

export const OciImageRefSchema = z.object({
  name: z.string().min(2).max(64),
  repository: z.string().min(3).max(180),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/i),
});

export const CreateSovereignBundleSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  releaseTag: z.string().regex(/^v\d+\.\d+\.\d+([.-][a-z0-9]+)?$/i),
  clusterProfile: z.enum(["k3s-edge", "eks-airgap", "openshift-sovereign", "baremetal-helm"]).default("k3s-edge"),
  internalRegistryHost: z.string().min(3).max(128).default("registry.internal.local:5000"),
  replicas: z.number().int().min(1).max(32).default(3),
  egressBlocked: z.boolean().default(true),
  images: z.array(OciImageRefSchema).min(1).max(20),
  simulateRegistryDegraded: z.boolean().optional(),
});

export type CreateSovereignBundleInput = z.infer<typeof CreateSovereignBundleSchema>;

export const VerifyAttestationSchema = z.object({
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  releaseTag: z.string().min(2).max(64),
  attestationHmac: z.string().regex(/^[0-9a-f]{64}$/i),
});

export const UpdateSovereignBundleSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["reconciled", "rolled_back", "archived"]),
});

export interface SovereignReleaseRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  releaseTag: string;
  clusterProfile: string;
  manifestSha256: string;
  attestationHmac: string;
  bootEstimateSec: number;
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
