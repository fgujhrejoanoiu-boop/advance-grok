import { z } from "zod";

export const F66_FEATURE_ID = "R15-F66";
export const F66_API_BASE = "/api/v2/sovereign-geo-pinned-dedicated-ip-egress";
export const F66_ALIAS_BASE = "/api/v2/r15-f66";

export const CreateGeoEgressSchema = z.object({
  idempotencyKey: z.string().min(4).max(128),
  regionCode: z.enum(["us-east-1", "eu-central-1", "eu-west-2", "ap-south-1", "ap-northeast-1"]),
  targetPortalHost: z.string().min(3).max(255),
  corporateAllowlistCidrs: z.array(z.string().min(7).max(64)).min(1).max(20),
  preferDirectVpcNat: z.boolean().default(true),
  requireResidentialProxyFallback: z.boolean().default(false),
  wireguardMtu: z.number().int().min(1280).max(1500).default(1420),
});

export const UpdateGeoEgressSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["active", "rotated", "draining", "revoked"]),
  operatorNotes: z.string().max(1000).optional(),
});

export const VerifyGeoEgressReceiptSchema = z.object({
  regionCode: z.string().min(3).max(64),
  staticEgressIp: z.string().min(7).max(64),
  egressReceiptHmac: z.string().min(32).max(128),
});

export type CreateGeoEgressInput = z.infer<typeof CreateGeoEgressSchema>;
export type UpdateGeoEgressInput = z.infer<typeof UpdateGeoEgressSchema>;
export type VerifyGeoEgressReceiptInput = z.infer<typeof VerifyGeoEgressReceiptSchema>;

export interface GeoEgressRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  regionCode: string;
  staticEgressIp: string;
  wireguardPubkey: string;
  vpcNatDirect: boolean;
  handshakeLatencyMs: number;
  egressReceiptHmac: string;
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
