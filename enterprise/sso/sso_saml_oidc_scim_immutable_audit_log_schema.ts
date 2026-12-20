import { z } from "zod";

export const F27_FEATURE_ID = "R15-F27";
export const F27_CONTRACT = "contracts.auth.rebac.grpc.v1";
export const F27_EVENT_TYPE = "com.kestrel.r15.sso_saml_oidc_scim_immutable_audit_log.v1";
export const F27_API_BASE = "/api/v2/advance_grok/sso-saml-oidc-scim-immutable-audit-log";
export const F27_ALIAS_BASE = "/api/v2/r15-f27";

export const ScimRoleSchema = z.enum(["owner", "admin", "editor", "viewer"]);
export type ScimRole = z.infer<typeof ScimRoleSchema>;

export const ScimProtocolSchema = z.enum(["saml2", "oidc", "scim2"]);
export type ScimProtocol = z.infer<typeof ScimProtocolSchema>;

export const ScimSyncStatusSchema = z.enum(["synced", "paused", "revoked"]);
export type ScimSyncStatus = z.infer<typeof ScimSyncStatusSchema>;

export const ScimMemberSchema = z.object({
  userId: z.string().min(1).max(128),
  email: z.string().email(),
  role: ScimRoleSchema.default("viewer"),
});
export type ScimMember = z.infer<typeof ScimMemberSchema>;

export const CreateScimSyncSchema = z.object({
  schemaVersion: z
    .enum(["internal.core.v1", "contracts.auth.rebac.grpc.v1"])
    .default("contracts.auth.rebac.grpc.v1"),
  idempotencyKey: z.string().min(4).max(128),
  protocol: ScimProtocolSchema.default("scim2"),
  idpIssuer: z.string().url(),
  externalGroupId: z.string().min(2).max(128),
  targetResource: z.string().min(2).max(128),
  members: z.array(ScimMemberSchema).min(1).max(200),
  simulateIdpDegraded: z.boolean().optional(),
});
export type CreateScimSyncInput = z.infer<typeof CreateScimSyncSchema>;

export const VerifySsoAssertionSchema = z.object({
  protocol: z.enum(["saml2", "oidc"]),
  issuer: z.string().url(),
  subject: z.string().min(1).max(128),
  audience: z.string().min(1).max(128),
  expEpochSec: z.number().int().positive(),
  signatureHex: z.string().regex(/^[0-9a-f]{64}$/i),
});
export type VerifySsoAssertionInput = z.infer<typeof VerifySsoAssertionSchema>;

export const CheckRebacTupleSchema = z.object({
  subjectId: z.string().min(1).max(128),
  relation: ScimRoleSchema,
  objectRef: z.string().min(2).max(128),
});
export type CheckRebacTupleInput = z.infer<typeof CheckRebacTupleSchema>;

export const UpdateScimSyncSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: ScimSyncStatusSchema,
  members: z.array(ScimMemberSchema).min(1).max(200).optional(),
});
export type UpdateScimSyncInput = z.infer<typeof UpdateScimSyncSchema>;

export interface RebacTupleRecord {
  id: string;
  tenant_id: string;
  sync_id: string;
  subject_id: string;
  relation: ScimRole;
  object_ref: string;
  created_at: string;
}

export interface ScimSyncRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  protocol: ScimProtocol;
  idp_issuer: string;
  external_group_id: string;
  target_resource: string;
  propagation_ms: number;
  status: ScimSyncStatus;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface ScimSyncDto {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  protocol: ScimProtocol;
  idpIssuer: string;
  externalGroupId: string;
  targetResource: string;
  propagationMs: number;
  status: ScimSyncStatus;
  version: number;
  members: ScimMember[];
  result: Record<string, unknown>;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export function mapScimSyncRowToDto(row: ScimSyncRow): ScimSyncDto {
  let members: ScimMember[] = [];
  let result: Record<string, unknown> = {};
  try {
    const parsedPayload = JSON.parse(row.payload_json) as { members?: unknown };
    if (Array.isArray(parsedPayload.members)) {
      members = parsedPayload.members as ScimMember[];
    }
  } catch {
    members = [];
  }
  try {
    const parsedResult = JSON.parse(row.result_json) as Record<string, unknown>;
    if (parsedResult && typeof parsedResult === "object" && !Array.isArray(parsedResult)) {
      result = parsedResult;
    }
  } catch {
    result = {};
  }

  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    protocol: row.protocol,
    idpIssuer: row.idp_issuer,
    externalGroupId: row.external_group_id,
    targetResource: row.target_resource,
    propagationMs: row.propagation_ms,
    status: row.status,
    version: row.version,
    members,
    result,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: row.degraded_fallback_used === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
