import { z } from "zod";
import type { Ses2ErrorEnvelope } from "../../server/prod/batch2-runtime.ts";

export const F09_FEATURE_ID = "R15-F09";
export const F09_EVENT_TYPE = "com.kestrel.r15.r22_authzed_rebac_tenant_isolation.v1";
export const F09_API_BASE = "/api/v2/advance_grok/r22-authzed-rebac-tenant-isolation";
export const F09_ALIAS_BASE = "/api/v2/r15-f09";

export const RebacObjectTypeSchema = z.enum(["workspace", "bot", "vault", "billing"]);
export const RebacRelationSchema = z.enum(["viewer", "editor", "operator", "owner"]);
export const RebacSubjectTypeSchema = z.enum(["user", "service_account", "team"]);
export const RebacDecisionSchema = z.enum(["allow", "deny", "revoked"]);
export const RebacStatusSchema = z.enum(["active", "resolved", "revoked"]);
export const RebacSchemaVersionSchema = z.enum(["internal.core.v1", "contracts.auth.rebac.grpc.v1"]);

export const CreateRebacCheckSchema = z.object({
  schemaVersion: RebacSchemaVersionSchema.default("contracts.auth.rebac.grpc.v1"),
  idempotencyKey: z.string().min(4).max(128),
  objectType: RebacObjectTypeSchema,
  objectId: z.string().min(1).max(128),
  relation: RebacRelationSchema,
  subjectType: RebacSubjectTypeSchema,
  subjectId: z.string().min(1).max(128),
  minZedToken: z.number().int().nonnegative().optional(),
  requireStoredTuple: z.boolean().optional(),
  simulatePoolDegraded: z.boolean().optional(),
});

export const WriteRebacTupleSchema = z.object({
  objectType: z.string().min(1).max(128),
  objectId: z.string().min(1).max(128),
  relation: z.string().min(1).max(128),
  subjectType: z.string().min(1).max(128),
  subjectId: z.string().min(1).max(128),
});

export const CheckRebacGraphSchema = z.object({
  objectType: z.string().min(1).max(128),
  objectId: z.string().min(1).max(128),
  relation: z.string().min(1).max(128),
  subjectType: z.string().min(1).max(128),
  subjectId: z.string().min(1).max(128),
  minZedToken: z.number().int().nonnegative().optional(),
  simulatePoolDegraded: z.boolean().optional(),
});

export const UpdateRebacCheckSchema = z.object({
  expectedVersion: z.number().int().positive(),
  decision: RebacDecisionSchema.optional(),
  status: RebacStatusSchema.optional(),
});

export type RebacObjectType = z.infer<typeof RebacObjectTypeSchema>;
export type RebacRelation = z.infer<typeof RebacRelationSchema>;
export type RebacSubjectType = z.infer<typeof RebacSubjectTypeSchema>;
export type RebacDecision = z.infer<typeof RebacDecisionSchema>;
export type RebacStatus = z.infer<typeof RebacStatusSchema>;
export type RebacSchemaVersion = z.infer<typeof RebacSchemaVersionSchema>;
export type CreateRebacCheckInput = z.infer<typeof CreateRebacCheckSchema>;
export type WriteRebacTupleInput = z.infer<typeof WriteRebacTupleSchema>;
export type CheckRebacGraphInput = z.infer<typeof CheckRebacGraphSchema>;
export type UpdateRebacCheckInput = z.infer<typeof UpdateRebacCheckSchema>;

export interface RebacCheckResult {
  tupleKey: string;
  decision: RebacDecision;
  reason: string;
  tenantBoundaryVerified: boolean;
  crossTenantAttemptDetected: boolean;
  referencedTenant: string | null;
  degradedFallbackUsed: boolean;
  evaluatedAt: string;
  zedToken?: number;
  matchedPath?: string[];
  cacheHit?: boolean;
  errorEnvelope?: Ses2ErrorEnvelope;
}

export interface RebacCheckRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  tupleKey: string;
  decision: RebacDecision;
  status: RebacStatus;
  version: number;
  payload: CreateRebacCheckInput;
  result: RebacCheckResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RebacCloudEventData {
  recordId: string;
  tupleKey: string;
  decision: RebacDecision;
  status: RebacStatus;
  version: number;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
}

export interface RebacTupleRow {
  tupleId: string;
  tenantId: string;
  objectType: string;
  objectId: string;
  relation: string;
  subjectType: string;
  subjectId: string;
  zedToken: number;
  createdAt: string;
}

export interface RebacOutboxEntry {
  outboxId: string;
  incidentId: string;
  tenantId: string;
  eventType: string;
  payloadJson: string;
  status: string;
  attempts: number;
  createdAt: string;
  dispatchedAt: string | null;
}

export interface RebacGraphCheckResult {
  allowed: boolean;
  matchedPath: string[];
  zedToken: number;
  cacheHit: boolean;
  degradedFallbackUsed: boolean;
  reason: string;
  errorEnvelope?: Ses2ErrorEnvelope;
}

export interface RebacAuditVerifyResult {
  valid: boolean;
  checkedCount: number;
  tamperedRecordIds: string[];
}
