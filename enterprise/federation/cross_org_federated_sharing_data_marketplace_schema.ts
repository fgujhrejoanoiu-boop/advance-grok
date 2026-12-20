import { z } from "zod";

export const F37_FEATURE_ID = "R15-F37";
export const F37_CONTRACT = "internal.core.v1";
export const F37_EVENT_TYPE =
  "com.kestrel.r15.cross_org_federated_sharing_data_marketplace.v1";
export const F37_API_BASE =
  "/api/v2/advance_grok/cross-org-federated-sharing-data-marketplace";
export const F37_ALIAS_BASE = "/api/v2/r15-f37";
export const F37_TABLE_NAME = "advance_grok_ecosystem_federation_links_f37";
export const F37_SLA_NEGOTIATION_MS = 50;

export const RebacScopeSchema = z.enum([
  "read_dataset",
  "query_aggregates",
  "subscribe_events",
]);

export type RebacScope = z.infer<typeof RebacScopeSchema>;

export const FederationLinkStatusSchema = z.enum([
  "negotiated",
  "suspended",
  "revoked",
]);

export type FederationLinkStatus = z.infer<typeof FederationLinkStatusSchema>;

export const CreateFederationLinkSchema = z.object({
  schemaVersion: z.literal(F37_CONTRACT).default(F37_CONTRACT),
  idempotencyKey: z.string().trim().min(1).max(128),
  partnerOrgId: z.string().trim().min(1).max(128),
  requestedCapabilities: z.array(z.string().trim().min(1).max(64)).min(1).max(32),
  supportedCapabilities: z.array(z.string().trim().min(1).max(64)).min(1).max(32),
  rebacScope: RebacScopeSchema,
  ttlHours: z.number().int().min(1).max(8760).default(24),
  simulateFederationDegraded: z.boolean().optional(),
});

export type CreateFederationLinkInput = z.infer<typeof CreateFederationLinkSchema>;

export const UpdateFederationLinkSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: FederationLinkStatusSchema,
});

export type UpdateFederationLinkInput = z.infer<typeof UpdateFederationLinkSchema>;

export const VerifyHandshakeSchema = z.object({
  partnerOrgId: z.string().trim().min(1).max(128),
  negotiatedCapabilities: z.array(z.string().trim().min(1).max(64)).min(1).max(32),
  handshakeHmac: z.string().trim().min(64).max(128),
});

export type VerifyHandshakeInput = z.infer<typeof VerifyHandshakeSchema>;

export interface FederationLinkResult {
  partnerOrgId: string;
  negotiatedCapabilities: string[];
  rejectedCapabilities: string[];
  rebacScope: RebacScope;
  ttlHours: number;
  expiresAt: string;
  negotiationLatencyMs: number;
  slaThresholdMs: number;
  slaPassed: boolean;
  handshakeHmac: string;
  handshakeAlgorithm: "HMAC-SHA256";
  degradedFallbackUsed: boolean;
}

export interface FederationLinkRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  partnerOrgId: string;
  negotiatedCapabilities: string[];
  negotiationLatencyMs: number;
  handshakeHmac: string;
  status: FederationLinkStatus;
  version: number;
  payload: CreateFederationLinkInput;
  result: FederationLinkResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FederationLinkAuditVerification {
  valid: boolean;
  recordCount: number;
  headChecksum: string;
  brokenAtId: string | null;
}
