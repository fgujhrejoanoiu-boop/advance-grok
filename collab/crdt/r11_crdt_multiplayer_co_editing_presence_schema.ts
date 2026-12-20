import { z } from "zod";

export const F22_FEATURE_ID = "R15-F22";
export const F22_CONTRACT = "contracts.collab.yjs.ws.v1";
export const F22_EVENT_TYPE = "com.kestrel.r15.r11_crdt_multiplayer_co_editing_presence.v1";
export const F22_API_BASE = "/api/v2/advance_grok/r11-crdt-multiplayer-co-editing-presence";
export const F22_ALIAS_BASE = "/api/v2/r15-f22";

export const CrdtValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type CrdtValue = z.infer<typeof CrdtValueSchema>;

export const CrdtOperationSchema = z.object({
  clientId: z.string().min(1).max(64),
  clock: z.number().int().positive(),
  key: z.string().min(1).max(128),
  value: CrdtValueSchema,
});
export type CrdtOperation = z.infer<typeof CrdtOperationSchema>;

export const CreateCrdtSnapshotSchema = z.object({
  schemaVersion: z.enum(["internal.core.v1", "contracts.collab.yjs.ws.v1"]).default(F22_CONTRACT),
  idempotencyKey: z.string().min(4).max(128),
  docId: z.string().min(1).max(128),
  operations: z.array(CrdtOperationSchema).min(1).max(500),
  simulateWsDegraded: z.boolean().optional(),
});
export type CreateCrdtSnapshotInput = z.infer<typeof CreateCrdtSnapshotSchema>;

export const ApplyCrdtDeltaSchema = z.object({
  expectedVersion: z.number().int().positive(),
  operations: z.array(CrdtOperationSchema).min(1).max(500),
});
export type ApplyCrdtDeltaInput = z.infer<typeof ApplyCrdtDeltaSchema>;

export const SyncStateVectorSchema = z.object({
  remoteStateVector: z.record(z.string(), z.number().int().min(0)),
});
export type SyncStateVectorInput = z.infer<typeof SyncStateVectorSchema>;

export const PresenceCursorSchema = z.object({
  line: z.number().int().min(0),
  col: z.number().int().min(0),
  selectionLen: z.number().int().min(0).default(0),
});
export type PresenceCursor = z.infer<typeof PresenceCursorSchema>;

export const UpsertPresenceSchema = z.object({
  snapshotId: z.string().min(1),
  docId: z.string().min(1).max(128),
  editorId: z.string().min(1).max(64),
  cursor: PresenceCursorSchema,
  ttlSec: z.number().int().min(5).max(300).default(30),
});
export type UpsertPresenceInput = z.infer<typeof UpsertPresenceSchema>;

export type StateVector = Record<string, number>;

export interface CrdtLwwRegister {
  value: CrdtValue;
  clock: number;
  clientId: string;
}

export type CrdtMapState = Record<string, CrdtLwwRegister>;

export interface CrdtSnapshotRecord {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  doc_id: string;
  state_vector_json: string;
  crdt_state_json: string;
  snapshot_digest: string;
  status: string;
  version: number;
  payload_json: string;
  result_json: string;
  prev_checksum: string;
  audit_checksum: string;
  degraded_fallback_used: number;
  created_at: string;
  updated_at: string;
}

export interface PresenceSessionRecord {
  id: string;
  tenant_id: string;
  snapshot_id: string;
  doc_id: string;
  editor_id: string;
  cursor_json: string;
  expires_at: string;
  updated_at: string;
}

export interface CrdtSnapshotView {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  docId: string;
  stateVector: StateVector;
  crdtState: CrdtMapState;
  resolvedValues: Record<string, CrdtValue>;
  snapshotDigest: string;
  status: string;
  version: number;
  operationCount: number;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PresenceSessionView {
  id: string;
  tenantId: string;
  snapshotId: string;
  docId: string;
  editorId: string;
  cursor: PresenceCursor;
  expiresAt: string;
  updatedAt: string;
}
