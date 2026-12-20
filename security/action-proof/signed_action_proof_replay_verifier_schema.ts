import { z } from "zod";

export const F47_FEATURE_ID = "R15-F47";
export const F47_EVENT_TYPE = "com.advancegrok.r15.f47.signed_action_proof";
export const F47_API_BASE = "/api/v2/advance_grok/signed-action-proof-replay-verifier";
export const F47_ALIAS_BASE = "/api/v2/r15-f47";

export const F47_CONTRACT = {
  signatureAlgorithm: "ed25519",
  hashAlgorithm: "sha256",
  maxKeyframes: 512,
  maxHarDigests: 1024,
  maxRrwebEvents: 4096,
  allowedWormStatuses: ["verified", "archived", "flagged_tamper"] as const,
};

export const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/i, "Must be a 64-character SHA-256 hex digest");

export const CreateActionProofSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  runId: z.string().min(2).max(128),
  keyframeHashes: z.array(Sha256HexSchema).min(1).max(F47_CONTRACT.maxKeyframes),
  harDigests: z.array(Sha256HexSchema).max(F47_CONTRACT.maxHarDigests).default([]),
  rrwebEventHashes: z.array(Sha256HexSchema).max(F47_CONTRACT.maxRrwebEvents).default([]),
  rawVideoBytesDropped: z.number().int().min(0).default(0),
  simulateFailure: z.boolean().optional(),
});

export const UpdateActionProofSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    status: z.enum(["verified", "archived", "flagged_tamper"]),
    verificationNotes: z.string().max(500).optional(),
  })
  .strict();

export const VerifyActionProofSchema = z.object({
  merkleRootSha256: Sha256HexSchema,
  ed25519SignatureB64: z.string().min(16).max(512),
  publicKeySpkiB64: z.string().min(16).max(512),
});

export type CreateActionProofInput = z.infer<typeof CreateActionProofSchema>;
export type UpdateActionProofInput = z.infer<typeof UpdateActionProofSchema>;
export type VerifyActionProofInput = z.infer<typeof VerifyActionProofSchema>;
export type ActionProofStatus = (typeof F47_CONTRACT.allowedWormStatuses)[number];

export interface SignedActionProofRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  runId: string;
  merkleRootSha256: string;
  ed25519SignatureB64: string;
  publicKeySpkiB64: string;
  keyframeCount: number;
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
