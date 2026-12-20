import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch6FeatureFlag,
  GENESIS_CHECKSUM,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch6-runtime.ts";
import { EnterpriseSsoScimRepository } from "./sso_saml_oidc_scim_immutable_audit_log_adapter.ts";
import {
  F27_CONTRACT,
  F27_EVENT_TYPE,
  F27_FEATURE_ID,
  mapScimSyncRowToDto,
  type CheckRebacTupleInput,
  type CreateScimSyncInput,
  type ScimSyncDto,
  type ScimSyncRow,
  type UpdateScimSyncInput,
  type VerifySsoAssertionInput,
} from "./sso_saml_oidc_scim_immutable_audit_log_schema.ts";

export const F27_DEFAULT_PROPAGATION_SLA_MS = 50;
export const F27_DEFAULT_SIGNING_SECRET = "f27-default-sso-hmac-signing-secret-min-32-chars!";

export interface SsoAssertionPayload {
  protocol: "saml2" | "oidc";
  issuer: string;
  subject: string;
  audience: string;
  expEpochSec: number;
}

export function resolveF27SigningSecret(env?: Record<string, string | undefined>): string {
  const candidate =
    env?.ADVANCE_GROK_F27_SSO_SECRET?.trim() ||
    env?.ADVANCE_GROK_SIGNING_SECRET?.trim() ||
    F27_DEFAULT_SIGNING_SECRET;
  if (candidate.length < 32) {
    return `${candidate}${"_".repeat(32 - candidate.length)}`;
  }
  return candidate;
}

export function canonicalSsoAssertionString(payload: SsoAssertionPayload): string {
  return canonicalJson({
    protocol: payload.protocol,
    issuer: payload.issuer,
    subject: payload.subject,
    audience: payload.audience,
    expEpochSec: payload.expEpochSec,
  });
}

export function signSsoAssertion(payload: SsoAssertionPayload, secret: string): string {
  return hmacSha256Hex(secret, canonicalSsoAssertionString(payload));
}

export interface VerifySsoAssertionResult {
  valid: boolean;
  reason?: string;
  protocol: "saml2" | "oidc";
  issuer: string;
  subject: string;
  audience: string;
  expEpochSec: number;
  tenantId: string;
}

export function verifySsoAssertion(
  input: VerifySsoAssertionInput,
  tenantId: string,
  secret: string,
  nowEpochSec = Math.floor(Date.now() / 1000),
): VerifySsoAssertionResult {
  if (input.expEpochSec <= nowEpochSec) {
    return {
      valid: false,
      reason: "Assertion expired.",
      protocol: input.protocol,
      issuer: input.issuer,
      subject: input.subject,
      audience: input.audience,
      expEpochSec: input.expEpochSec,
      tenantId,
    };
  }

  const expectedAudience = `tenant:${tenantId}`;
  if (input.audience !== expectedAudience && input.audience !== tenantId) {
    return {
      valid: false,
      reason: `Audience mismatch: expected ${expectedAudience} or ${tenantId}.`,
      protocol: input.protocol,
      issuer: input.issuer,
      subject: input.subject,
      audience: input.audience,
      expEpochSec: input.expEpochSec,
      tenantId,
    };
  }

  const canonical = canonicalSsoAssertionString({
    protocol: input.protocol,
    issuer: input.issuer,
    subject: input.subject,
    audience: input.audience,
    expEpochSec: input.expEpochSec,
  });
  const sigMatches = verifyHmacSha256Hex(secret, canonical, input.signatureHex.toLowerCase());
  if (!sigMatches) {
    return {
      valid: false,
      reason: "Invalid HMAC-SHA256 assertion signature.",
      protocol: input.protocol,
      issuer: input.issuer,
      subject: input.subject,
      audience: input.audience,
      expEpochSec: input.expEpochSec,
      tenantId,
    };
  }

  return {
    valid: true,
    protocol: input.protocol,
    issuer: input.issuer,
    subject: input.subject,
    audience: input.audience,
    expEpochSec: input.expEpochSec,
    tenantId,
  };
}

export interface AuditChainVerification {
  valid: boolean;
  checkedCount: number;
  brokenAtId: string | null;
  expectedChecksum: string | null;
  actualChecksum: string | null;
}

export function verifyAuditChain(rows: readonly ScimSyncRow[]): AuditChainVerification {
  let prev = GENESIS_CHECKSUM;
  for (const row of rows) {
    if (row.prev_checksum !== prev) {
      return {
        valid: false,
        checkedCount: rows.length,
        brokenAtId: row.id,
        expectedChecksum: prev,
        actualChecksum: row.prev_checksum,
      };
    }
    const recomputed = computeAuditChecksum(
      prev,
      row.tenant_id,
      row.idempotency_key,
      row.payload_hash,
      row.status,
    );
    if (row.audit_checksum !== recomputed) {
      return {
        valid: false,
        checkedCount: rows.length,
        brokenAtId: row.id,
        expectedChecksum: recomputed,
        actualChecksum: row.audit_checksum,
      };
    }
    prev = row.audit_checksum;
  }
  return {
    valid: true,
    checkedCount: rows.length,
    brokenAtId: null,
    expectedChecksum: null,
    actualChecksum: null,
  };
}

export type CreateSyncServiceOutcome =
  | {
      kind: "created";
      status: 201;
      replayed: false;
      record: ScimSyncDto;
      tupleCount: number;
      propagationMs: number;
      slaMet: boolean;
      event: CloudEventEnvelope<Record<string, unknown>>;
      degradedError?: Ses2ErrorEnvelope;
    }
  | {
      kind: "replayed";
      status: 200;
      replayed: true;
      record: ScimSyncDto;
    }
  | {
      kind: "conflict";
      status: 409;
      code: string;
      error: string;
    };

export type UpdateSyncServiceOutcome =
  | {
      kind: "updated";
      status: 200;
      record: ScimSyncDto;
      event: CloudEventEnvelope<Record<string, unknown>>;
    }
  | {
      kind: "not_found";
      status: 404;
      code: string;
      error: string;
    }
  | {
      kind: "conflict";
      status: 409;
      code: string;
      error: string;
    };

export interface EnterpriseSsoScimServiceOptions {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  rateLimitCapacity?: number;
  flagOverrides?: Record<string, boolean>;
}

export class EnterpriseSsoScimService {
  private readonly db: DatabaseSync;
  private readonly repo: EnterpriseSsoScimRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly flagOverrides: Record<string, boolean> | undefined;
  public readonly circuitBreaker: SlidingWindowCircuitBreaker;
  public readonly rateLimiter: TenantTokenBucketLimiter;
  public readonly spanBuffer: OtelSpanRingBuffer;

  constructor(options: EnterpriseSsoScimServiceOptions) {
    this.db = options.db;
    this.repo = new EnterpriseSsoScimRepository(options.db);
    this.env = options.env ?? process.env;
    this.flagOverrides = options.flagOverrides;
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options.rateLimitCapacity ?? 60, 20);
    this.spanBuffer = new OtelSpanRingBuffer(1_000);
  }

  public getSigningSecret(): string {
    return resolveF27SigningSecret(this.env);
  }

  public getHealth(tenantId: string): Record<string, unknown> {
    const audit = this.verifyTenantAuditChain(tenantId);
    return {
      status: "ok",
      featureId: F27_FEATURE_ID,
      contract: F27_CONTRACT,
      circuitState: this.circuitBreaker.getState(),
      spanBufferSize: this.spanBuffer.size(),
      spanBufferCapacity: this.spanBuffer.maxCapacity(),
      flags: {
        scimAtomicRebacSync: evaluateBatch6FeatureFlag(
          "r15.f27.scim_atomic_rebac_sync",
          this.flagOverrides,
        ),
        ssoOidcSamlVerify: evaluateBatch6FeatureFlag(
          "r15.f27.sso_oidc_saml_verify",
          this.flagOverrides,
        ),
      },
      auditChainValid: audit.valid,
      auditRecordsChecked: audit.checkedCount,
    };
  }

  public syncScimGroup(tenantId: string, input: CreateScimSyncInput): CreateSyncServiceOutcome {
    const t0 = performance.now();
    const payloadCanonical = canonicalJson({
      schemaVersion: input.schemaVersion,
      protocol: input.protocol,
      idpIssuer: input.idpIssuer,
      externalGroupId: input.externalGroupId,
      targetResource: input.targetResource,
      members: input.members,
    });
    const payloadHash = sha256Hex(payloadCanonical);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        this.spanBuffer.record({
          featureId: F27_FEATURE_ID,
          tenantId,
          operation: "scim.sync.idempotency_conflict",
          durationMs: performance.now() - t0,
          status: "error",
          attributes: { idempotencyKey: input.idempotencyKey },
        });
        return {
          kind: "conflict",
          status: 409,
          code: "IDEMPOTENCY_PAYLOAD_CONFLICT",
          error: "Idempotency key already used with a different payload.",
        };
      }
      return {
        kind: "replayed",
        status: 200,
        replayed: true,
        record: mapScimSyncRowToDto(existing),
      };
    }

    const atomicSyncEnabled = evaluateBatch6FeatureFlag(
      "r15.f27.scim_atomic_rebac_sync",
      this.flagOverrides,
    );

    let degradedFallbackUsed = false;
    let degradedError: Ses2ErrorEnvelope | undefined;
    if (input.simulateIdpDegraded || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      degradedFallbackUsed = true;
      degradedError = buildSes2ErrorEnvelope(
        "OWN19",
        "External IdP/SCIM provider degraded; queued local ReBAC tuple reconciliation.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const tuples = atomicSyncEnabled
      ? input.members.map((member) => ({
          subjectId: member.userId,
          relation: member.role,
          objectRef: input.targetResource,
        }))
      : [];

    const id = `scim_${randomUUID()}`;
    const status = degradedFallbackUsed ? "paused" : "synced";
    const nowIso = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const propagationMs = Math.max(0.01, Number((performance.now() - t0).toFixed(3)));
    const slaMet = propagationMs < F27_DEFAULT_PROPAGATION_SLA_MS;

    const resultPayload: Record<string, unknown> = {
      tupleCount: tuples.length,
      atomicSyncEnabled,
      propagationMs,
      slaTargetMs: F27_DEFAULT_PROPAGATION_SLA_MS,
      slaMet,
      degradedFallbackUsed,
      ...(degradedError ? { fallbackEnvelope: degradedError } : {}),
    };

    const { row } = this.repo.insertWithTuples({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      protocol: input.protocol,
      idpIssuer: input.idpIssuer,
      externalGroupId: input.externalGroupId,
      targetResource: input.targetResource,
      propagationMs,
      status,
      payloadJson: payloadCanonical,
      resultJson: JSON.stringify(resultPayload),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      nowIso,
      tuples,
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F27_FEATURE_ID,
      operation: "scim_group_sync",
      units: Math.max(1, tuples.length),
      latencyMs: propagationMs,
    });

    this.spanBuffer.record({
      featureId: F27_FEATURE_ID,
      tenantId,
      operation: "scim.sync",
      durationMs: propagationMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        protocol: input.protocol,
        tupleCount: tuples.length,
        slaMet,
        degradedFallbackUsed,
      },
    });

    const dto = mapScimSyncRowToDto(row);
    const event = buildCloudEvent<Record<string, unknown>>(
      F27_EVENT_TYPE,
      `/tenants/${tenantId}/r15-f27`,
      tenantId,
      {
        syncId: dto.id,
        protocol: dto.protocol,
        externalGroupId: dto.externalGroupId,
        targetResource: dto.targetResource,
        tupleCount: tuples.length,
        status: dto.status,
        auditChecksum: dto.auditChecksum,
      },
    );

    return {
      kind: "created",
      status: 201,
      replayed: false,
      record: dto,
      tupleCount: tuples.length,
      propagationMs,
      slaMet,
      event,
      degradedError,
    };
  }

  public verifyAssertion(
    tenantId: string,
    input: VerifySsoAssertionInput,
  ): VerifySsoAssertionResult {
    const t0 = performance.now();
    const ssoEnabled = evaluateBatch6FeatureFlag(
      "r15.f27.sso_oidc_saml_verify",
      this.flagOverrides,
    );
    if (!ssoEnabled) {
      return {
        valid: false,
        reason: "SSO assertion verification feature flag is disabled.",
        protocol: input.protocol,
        issuer: input.issuer,
        subject: input.subject,
        audience: input.audience,
        expEpochSec: input.expEpochSec,
        tenantId,
      };
    }

    const result = verifySsoAssertion(input, tenantId, this.getSigningSecret());
    const durationMs = Number((performance.now() - t0).toFixed(3));
    this.spanBuffer.record({
      featureId: F27_FEATURE_ID,
      tenantId,
      operation: "sso.verify",
      durationMs,
      status: result.valid ? "ok" : "error",
      attributes: {
        protocol: input.protocol,
        valid: result.valid,
      },
    });
    return result;
  }

  public checkRebacTuple(
    tenantId: string,
    input: CheckRebacTupleInput,
  ): { allowed: boolean; tupleId: string | null; syncId: string | null } {
    const t0 = performance.now();
    const tuple = this.repo.checkTuple(
      tenantId,
      input.subjectId,
      input.relation,
      input.objectRef,
    );
    this.spanBuffer.record({
      featureId: F27_FEATURE_ID,
      tenantId,
      operation: "rebac.check",
      durationMs: Number((performance.now() - t0).toFixed(3)),
      status: "ok",
      attributes: {
        allowed: tuple !== null,
        relation: input.relation,
      },
    });
    return {
      allowed: tuple !== null,
      tupleId: tuple?.id ?? null,
      syncId: tuple?.sync_id ?? null,
    };
  }

  public listSyncs(
    tenantId: string,
    limit = 20,
    cursor?: string,
  ): { items: ScimSyncDto[]; nextCursor: string | null } {
    const page = this.repo.listByTenant(tenantId, limit, cursor);
    return {
      items: page.items.map((row) => mapScimSyncRowToDto(row)),
      nextCursor: page.nextCursor,
    };
  }

  public getSyncById(tenantId: string, id: string): ScimSyncDto | null {
    const row = this.repo.findById(tenantId, id);
    return row ? mapScimSyncRowToDto(row) : null;
  }

  public listTuplesForSync(tenantId: string, syncId: string) {
    return this.repo.listTuplesBySyncId(tenantId, syncId);
  }

  public updateSync(
    tenantId: string,
    id: string,
    input: UpdateScimSyncInput,
  ): UpdateSyncServiceOutcome {
    const t0 = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        kind: "not_found",
        status: 404,
        code: "NOT_FOUND",
        error: "SCIM sync record not found.",
      };
    }

    if (existing.version !== input.expectedVersion) {
      return {
        kind: "conflict",
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Version mismatch: expected ${input.expectedVersion}, actual ${existing.version}.`,
      };
    }

    let payloadObj: Record<string, unknown> = {};
    try {
      payloadObj = JSON.parse(existing.payload_json) as Record<string, unknown>;
    } catch {
      payloadObj = {};
    }

    if (input.members) {
      payloadObj = {
        ...payloadObj,
        members: input.members,
      };
    }

    const updatedPayloadJson = canonicalJson(payloadObj);
    const replaceTuples = input.members
      ? input.members.map((member) => ({
          subjectId: member.userId,
          relation: member.role,
          objectRef: existing.target_resource,
        }))
      : undefined;

    let resultObj: Record<string, unknown> = {};
    try {
      resultObj = JSON.parse(existing.result_json) as Record<string, unknown>;
    } catch {
      resultObj = {};
    }

    const propagationMs = Math.max(0.01, Number((performance.now() - t0).toFixed(3)));
    const nextResultObj: Record<string, unknown> = {
      ...resultObj,
      propagationMs,
      lastStatus: input.status,
      ...(replaceTuples !== undefined
        ? { tupleCount: input.status === "revoked" ? 0 : replaceTuples.length }
        : input.status === "revoked"
          ? { tupleCount: 0 }
          : {}),
    };

    const auditChecksum = computeAuditChecksum(
      existing.prev_checksum,
      existing.tenant_id,
      existing.idempotency_key,
      existing.payload_hash,
      input.status,
    );

    const updated = this.repo.updateWithOptimisticLock({
      id,
      tenantId,
      expectedVersion: input.expectedVersion,
      status: input.status,
      payloadJson: updatedPayloadJson,
      resultJson: JSON.stringify(nextResultObj),
      propagationMs,
      auditChecksum,
      updatedAt: new Date().toISOString(),
      replaceTuples,
    });

    if (!updated) {
      return {
        kind: "conflict",
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: "Concurrent modification detected while updating SCIM sync record.",
      };
    }

    const dto = mapScimSyncRowToDto(updated);
    const event = buildCloudEvent<Record<string, unknown>>(
      F27_EVENT_TYPE,
      `/tenants/${tenantId}/r15-f27`,
      tenantId,
      {
        syncId: dto.id,
        status: dto.status,
        version: dto.version,
        auditChecksum: dto.auditChecksum,
      },
    );

    return {
      kind: "updated",
      status: 200,
      record: dto,
      event,
    };
  }

  public deleteSync(tenantId: string, id: string): boolean {
    const deleted = this.repo.deleteById(tenantId, id);
    if (deleted) {
      this.spanBuffer.record({
        featureId: F27_FEATURE_ID,
        tenantId,
        operation: "scim.delete",
        durationMs: 0.1,
        status: "ok",
        attributes: { syncId: id },
      });
    }
    return deleted;
  }

  public verifyTenantAuditChain(tenantId: string): AuditChainVerification {
    const rows = this.repo.listAllForAudit(tenantId);
    return verifyAuditChain(rows);
  }
}
