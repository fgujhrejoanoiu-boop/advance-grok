import { z } from "zod";

export const F36_FEATURE_ID = "R15-F36";
export const F36_CONTRACT = "internal.core.v1";
export const F36_EVENT_TYPE = "com.kestrel.r15.active_active_multi_region_geo_replication.v1";
export const F36_API_BASE = "/api/v2/advance_grok/active-active-multi-region-geo-replication";
export const F36_ALIAS_BASE = "/api/v2/r15-f36";

export const RegionCodeSchema = z.enum([
  "us-east-1",
  "us-west-2",
  "eu-central-1",
  "ap-south-1",
  "ap-northeast-1",
  "sa-east-1",
]);

export type RegionCode = z.infer<typeof RegionCodeSchema>;

export const CreateGeoReplicationSchema = z.object({
  schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
  idempotencyKey: z.string().min(4).max(128),
  homeRegion: RegionCodeSchema,
  replicaRegions: z.array(RegionCodeSchema).min(1).max(5),
  conflictPolicy: z.enum(["lww_hlc", "crdt_merge", "home_region_primary"]).default("lww_hlc"),
  dataResidencyStrict: z.boolean().default(true),
  edgePopLatenciesMs: z.record(z.string(), z.number().min(1).max(500)).optional(),
  simulateRegionDegraded: z.boolean().optional(),
});

export type CreateGeoReplicationInput = z.infer<typeof CreateGeoReplicationSchema>;

export const UpdateGeoReplicationSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["active", "draining", "failover_active", "archived"]),
});

export const VerifyReplicationSignatureSchema = z.object({
  homeRegion: RegionCodeSchema,
  activeRegions: z.array(RegionCodeSchema).min(1),
  replicationSignatureHmac: z.string().regex(/^[0-9a-f]{64}$/i),
});

export interface GeoReplicationRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  homeRegion: string;
  activeRegions: string[];
  edgeTtfbMs: number;
  replicationSignatureHmac: string;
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
