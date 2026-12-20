import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch4FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SES2_TIMEOUTS_MS,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch4-runtime.ts";
import { ApiKeyGrantRepository, type ApiKeyGrantRow } from "./frozen_v1_0_openapi_grpc_typed_client_sdks_adapter.ts";
import {
  F16_API_BASE,
  F16_EVENT_TYPE,
  F16_FEATURE_ID,
  F16_FROZEN_CONTRACT_VERSION,
  type ContractCompatibilityInput,
  type CreateApiKeyGrantInput,
  type FrozenOpenApiSpec,
  type UpdateApiKeyGrantInput,
  type VerifyApiKeyGrantInput,
} from "./frozen_v1_0_openapi_grpc_typed_client_sdks_schema.ts";

const FROZEN_V1_PATHS: Record<string, { methods: string[]; summary: string }> = {
  "/api/v2/advance_grok/frozen-v1-0-openapi-grpc-typed-client-sdks": {
    methods: ["GET", "POST"],
    summary: "List or issue tenant-scoped frozen v1.0 API key grants",
  },
  "/api/v2/advance_grok/frozen-v1-0-openapi-grpc-typed-client-sdks/spec": {
    methods: ["GET"],
    summary: "Retrieve frozen OpenAPI 3.1, proto3, and TypeScript SDK artifacts",
  },
  "/api/v2/advance_grok/frozen-v1-0-openapi-grpc-typed-client-sdks/verify-key": {
    methods: ["POST"],
    summary: "Verify issued API key hash and scope in < 15ms SLA",
  },
  "/api/v2/advance_grok/postgres-object-store-partitioning-backup": {
    methods: ["GET", "POST"],
    summary: "Manage tenant-hash + time-range storage partitions and PITR backups",
  },
  "/api/v2/advance_grok/r08-zero-knowledge-e2ee-sensitive-vault-mode": {
    methods: ["GET", "POST"],
    summary: "Zero-knowledge AES-256-GCM vault with Zanzibar ReBAC",
  },
  "/api/v2/advance_grok/zero-friction-importer-interactive-templates": {
    methods: ["GET", "POST"],
    summary: "Zero-friction importer and progressive onboarding state machine",
  },
  "/api/v2/advance_grok/stripe-usage-metering-self-serve-billing": {
    methods: ["GET", "POST"],
    summary: "Windowed usage metering and Stripe self-serve billing entitlements",
  },
};

const FROZEN_REQUIRED_FIELDS = [
  "id",
  "tenantId",
  "contractVersion",
  "status",
  "version",
  "auditChecksum",
] as const;

export interface ApiKeyGrantDto {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  keyPrefix: string;
  scopes: string[];
  contractVersion: string;
  status: string;
  version: number;
  sdkArtifacts: {
    openapiDigest: string;
    targets: string[];
    grpcServiceName: string;
  };
  degradedFallbackUsed: boolean;
  fallbackEnvelope: Ses2ErrorEnvelope | null;
  auditChecksum: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  issuedRawKey?: string;
  cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
  latencyMs: number;
}

export type F16ServiceResult<T> =
  | { ok: true; status: number; data: T; replayed?: boolean }
  | { ok: false; status: number; code: string; error: string; details?: Record<string, unknown> };

export class FrozenSdkContractService {
  private readonly db: DatabaseSync;
  private readonly repo: ApiKeyGrantRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;

  constructor(db: DatabaseSync, options?: { rateLimitCapacity?: number }) {
    this.db = db;
    this.repo = new ApiKeyGrantRepository(db);
    this.breaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.limiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spans = new OtelSpanRingBuffer(1_000);
  }

  public generateFrozenSpec(): FrozenOpenApiSpec {
    const grpcProto3 = [
      'syntax = "proto3";',
      "package kestrel.advance_grok.v1;",
      "service AdvanceGrokControlPlane {",
      "  rpc CreateApiKeyGrant (CreateGrantRequest) returns (ApiKeyGrantResponse);",
      "  rpc VerifyApiKeyGrant (VerifyGrantRequest) returns (VerifyGrantResponse);",
      "  rpc StreamGrantEvents (StreamGrantRequest) returns (stream GrantEvent);",
      "}",
    ].join("\n");

    const typedSdkSnippet = [
      "export class AdvanceGrokV1Client {",
      "  constructor(private readonly baseUrl: string, private readonly apiKey: string) {}",
      "  async verifyKey(rawApiKey: string, requiredScope?: string) {",
      `    const res = await fetch(\`\${this.baseUrl}${F16_API_BASE}/verify-key\`, {`,
      '      method: "POST",',
      '      headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },',
      "      body: JSON.stringify({ rawApiKey, requiredScope }),",
      "    });",
      "    return res.json();",
      "  }",
      "}",
    ].join("\n");

    const contractDigest = sha256Hex(
      canonicalJson({
        version: F16_FROZEN_CONTRACT_VERSION,
        paths: FROZEN_V1_PATHS,
        grpcProto3,
      }),
    );

    return {
      openapi: "3.1.0",
      info: {
        title: "Advance Grok Frozen Control Plane API",
        version: F16_FROZEN_CONTRACT_VERSION,
        contractDigest,
      },
      paths: FROZEN_V1_PATHS,
      grpcProto3,
      typedSdkSnippet,
    };
  }

  public checkBackwardCompatibility(input: ContractCompatibilityInput): {
    compatible: boolean;
    missingPaths: string[];
    missingFields: string[];
    frozenContractVersion: string;
  } {
    const proposedPathSet = new Set(input.proposedPaths);
    const proposedFieldSet = new Set(input.proposedFields);
    const missingPaths = Object.keys(FROZEN_V1_PATHS).filter((p) => !proposedPathSet.has(p));
    const missingFields = FROZEN_REQUIRED_FIELDS.filter((f) => !proposedFieldSet.has(f));
    return {
      compatible: missingPaths.length === 0 && missingFields.length === 0,
      missingPaths,
      missingFields,
      frozenContractVersion: F16_FROZEN_CONTRACT_VERSION,
    };
  }

  public createGrant(tenantId: string, input: CreateApiKeyGrantInput): F16ServiceResult<ApiKeyGrantDto> {
    const started = performance.now();
    if (!this.limiter.consume(tenantId).allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: "Per-tenant rate limit exceeded for R15-F16.",
      };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency-Key already used with a different payload.",
        };
      }
      return {
        ok: true,
        status: 200,
        replayed: true,
        data: this.toDto(existing, Math.max(0.01, performance.now() - started)),
      };
    }

    let degradedFallbackUsed = false;
    let fallbackEnvelope: Ses2ErrorEnvelope | null = null;

    if (input.simulateCodegenDegraded || !this.breaker.allowRequest()) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
      fallbackEnvelope = buildSes2ErrorEnvelope(
        "OWN16",
        "Remote codegen registry unavailable; served deterministic local frozen v1.0 schema digest.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.breaker.recordSuccess();
    }

    const spec = this.generateFrozenSpec();
    const rawSecretPart = randomBytes(24).toString("hex");
    const rawApiKey = `agk_v1_${rawSecretPart}`;
    const keyPrefix = rawApiKey.slice(0, 14);
    const keyHash = sha256Hex(rawApiKey);
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + input.ttlDays * 86_400_000).toISOString();
    const id = `f16_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    const resultPayload = {
      sdkArtifacts: {
        openapiDigest: spec.info.contractDigest,
        targets: input.sdkTargets,
        grpcServiceName: "kestrel.advance_grok.v1.AdvanceGrokControlPlane",
      },
      fallbackEnvelope,
      featureFlags: {
        frozenOpenapiCodegen: evaluateBatch4FeatureFlag("r15.f16.frozen_v1_openapi_codegen"),
        grpcProtoExport: evaluateBatch4FeatureFlag("r15.f16.grpc_proto_export"),
      },
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      "active",
    );

    const row = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      keyPrefix,
      keyHash,
      scopesJson: JSON.stringify(input.scopes),
      contractVersion: input.contractVersion,
      status: "active",
      payloadJson: JSON.stringify(input),
      resultJson: JSON.stringify(resultPayload),
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      expiresAt,
      createdAt,
      updatedAt: createdAt,
    });

    const latencyMs = Math.max(0.01, performance.now() - started);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F16_FEATURE_ID,
      operation: "create_api_key_grant",
      units: 1,
      latencyMs,
    });
    this.spans.record({
      featureId: F16_FEATURE_ID,
      tenantId,
      operation: "createGrant",
      durationMs: latencyMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: { contractVersion: input.contractVersion, degradedFallbackUsed },
    });

    return {
      ok: true,
      status: 201,
      data: {
        ...this.toDto(row, latencyMs),
        issuedRawKey: rawApiKey,
      },
    };
  }

  public verifyIssuedKey(
    tenantId: string,
    input: VerifyApiKeyGrantInput,
  ): {
    valid: boolean;
    grantId: string | null;
    scopes: string[];
    reason: string;
    latencyMs: number;
    withinSla15Ms: boolean;
  } {
    const started = performance.now();
    const candidateHash = sha256Hex(input.rawApiKey);
    const row = this.repo.findByKeyHash(tenantId, candidateHash);
    if (!row) {
      const latencyMs = Math.max(0.01, performance.now() - started);
      return {
        valid: false,
        grantId: null,
        scopes: [],
        reason: "KEY_NOT_FOUND",
        latencyMs,
        withinSla15Ms: latencyMs < 15,
      };
    }

    const storedBuf = Buffer.from(row.key_hash, "hex");
    const candBuf = Buffer.from(candidateHash, "hex");
    const hashMatch =
      storedBuf.length === candBuf.length && timingSafeEqual(storedBuf, candBuf);

    const scopes = JSON.parse(row.scopes_json) as string[];
    const nowIso = new Date().toISOString();
    const expired = row.expires_at !== null && row.expires_at < nowIso;
    const scopeOk = !input.requiredScope || scopes.includes(input.requiredScope);

    const valid = hashMatch && row.status === "active" && !expired && scopeOk;
    const reason = !hashMatch
      ? "HASH_MISMATCH"
      : row.status !== "active"
        ? `GRANT_${row.status.toUpperCase()}`
        : expired
          ? "KEY_EXPIRED"
          : !scopeOk
            ? "MISSING_REQUIRED_SCOPE"
            : "OK";

    const latencyMs = Math.max(0.01, performance.now() - started);
    return {
      valid,
      grantId: row.id,
      scopes,
      reason,
      latencyMs,
      withinSla15Ms: latencyMs < 15,
    };
  }

  public getGrant(tenantId: string, id: string): ApiKeyGrantDto | null {
    const started = performance.now();
    const row = this.repo.findById(tenantId, id);
    if (!row) {
      return null;
    }
    return this.toDto(row, Math.max(0.01, performance.now() - started));
  }

  public listGrants(
    tenantId: string,
    limit = 20,
    cursor?: string,
  ): { items: ApiKeyGrantDto[]; nextCursor: string | null } {
    const started = performance.now();
    const { items, nextCursor } = this.repo.listByTenant(tenantId, limit, cursor);
    const elapsed = Math.max(0.01, performance.now() - started);
    return {
      items: items.map((r) => this.toDto(r, elapsed)),
      nextCursor,
    };
  }

  public updateGrant(
    tenantId: string,
    id: string,
    input: UpdateApiKeyGrantInput,
  ): F16ServiceResult<ApiKeyGrantDto> {
    const started = performance.now();
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { ok: false, status: 404, code: "NOT_FOUND", error: "API key grant not found." };
    }
    const nextScopes = input.scopes ?? (JSON.parse(existing.scopes_json) as string[]);
    const nextChecksum = computeAuditChecksum(
      existing.prev_checksum,
      tenantId,
      existing.idempotency_key,
      existing.payload_hash,
      input.status,
    );

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      scopesJson: JSON.stringify(nextScopes),
      resultJson: existing.result_json,
      auditChecksum: nextChecksum,
      updatedAt: new Date().toISOString(),
    });
    if (updated.outcome !== "updated") {
      if (updated.outcome === "not_found") {
        return { ok: false, status: 404, code: "NOT_FOUND", error: "API key grant not found." };
      }
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: "Optimistic locking version mismatch.",
      };
    }
    return {
      ok: true,
      status: 200,
      data: this.toDto(updated.row, Math.max(0.01, performance.now() - started)),
    };
  }

  public deleteGrant(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  public verifyAuditChain(tenantId: string): {
    valid: boolean;
    checkedRows: number;
    brokenAtId: string | null;
  } {
    const rows = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return { valid: false, checkedRows: rows.length, brokenAtId: row.id };
      }
      const recomputed = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (recomputed !== row.audit_checksum) {
        return { valid: false, checkedRows: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.audit_checksum;
    }
    return { valid: true, checkedRows: rows.length, brokenAtId: null };
  }

  public healthSnapshot(): {
    featureId: string;
    status: "ok" | "degraded";
    contractVersion: string;
    circuitState: string;
    timeoutsMs: typeof SES2_TIMEOUTS_MS;
    recentSpanCount: number;
  } {
    const circuitState = this.breaker.getState();
    return {
      featureId: F16_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "ok",
      contractVersion: F16_FROZEN_CONTRACT_VERSION,
      circuitState,
      timeoutsMs: SES2_TIMEOUTS_MS,
      recentSpanCount: this.spans.size(),
    };
  }

  private toDto(row: ApiKeyGrantRow, latencyMs: number): ApiKeyGrantDto {
    const parsed = JSON.parse(row.result_json) as {
      sdkArtifacts: { openapiDigest: string; targets: string[]; grpcServiceName: string };
      fallbackEnvelope?: Ses2ErrorEnvelope | null;
    };
    return {
      id: row.id,
      tenantId: row.tenant_id,
      idempotencyKey: row.idempotency_key,
      keyPrefix: row.key_prefix,
      scopes: JSON.parse(row.scopes_json) as string[],
      contractVersion: row.contract_version,
      status: row.status,
      version: row.version,
      sdkArtifacts: parsed.sdkArtifacts,
      degradedFallbackUsed: row.degraded_fallback_used === 1,
      fallbackEnvelope: parsed.fallbackEnvelope ?? null,
      auditChecksum: row.audit_checksum,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      cloudEvent: buildCloudEvent(
        F16_EVENT_TYPE,
        `/tenants/${row.tenant_id}/sdk/v1/${row.id}`,
        row.tenant_id,
        {
          grantId: row.id,
          status: row.status,
          contractVersion: row.contract_version,
        },
      ),
      latencyMs,
    };
  }
}
