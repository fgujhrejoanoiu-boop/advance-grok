import { z } from "zod";

export const F16_FEATURE_ID = "R15-F16" as const;
export const F16_EVENT_TYPE = "com.kestrel.r15.frozen_v1_0_openapi_grpc_typed_client_sdks.v1" as const;
export const F16_API_BASE = "/api/v2/advance_grok/frozen-v1-0-openapi-grpc-typed-client-sdks" as const;
export const F16_ALIAS_BASE = "/api/v2/r15-f16" as const;
export const F16_FROZEN_CONTRACT_VERSION = "v1.0.0" as const;

export const CreateApiKeyGrantSchema = z.object({
  schemaVersion: z.literal("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  label: z.string().min(2).max(120),
  scopes: z.array(z.enum(["r15:read", "r15:write", "sdk:codegen", "grpc:invoke"])).min(1).max(10),
  contractVersion: z.enum(["v1.0.0", "v1.0.1"]).default("v1.0.0"),
  ttlDays: z.number().int().min(1).max(365).default(90),
  sdkTargets: z.array(z.enum(["typescript", "python", "go", "grpc-proto"])).min(1).max(4).default(["typescript", "grpc-proto"]),
  simulateCodegenDegraded: z.boolean().optional(),
});

export type CreateApiKeyGrantInput = z.infer<typeof CreateApiKeyGrantSchema>;

export const UpdateApiKeyGrantSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["active", "rotated", "revoked"]),
  scopes: z.array(z.enum(["r15:read", "r15:write", "sdk:codegen", "grpc:invoke"])).min(1).max(10).optional(),
});

export type UpdateApiKeyGrantInput = z.infer<typeof UpdateApiKeyGrantSchema>;

export const VerifyApiKeyGrantSchema = z.object({
  rawApiKey: z.string().min(12).max(256),
  requiredScope: z.enum(["r15:read", "r15:write", "sdk:codegen", "grpc:invoke"]).optional(),
});

export type VerifyApiKeyGrantInput = z.infer<typeof VerifyApiKeyGrantSchema>;

export const ContractCompatibilitySchema = z.object({
  proposedPaths: z.array(z.string().min(1)).min(1).max(100),
  proposedFields: z.array(z.string().min(1)).min(1).max(100),
});

export type ContractCompatibilityInput = z.infer<typeof ContractCompatibilitySchema>;

export interface FrozenOpenApiSpec {
  openapi: "3.1.0";
  info: { title: string; version: string; contractDigest: string };
  paths: Record<string, { methods: string[]; summary: string }>;
  grpcProto3: string;
  typedSdkSnippet: string;
}
