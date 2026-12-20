import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  canonicalJson,
  computeAuditChecksum,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
} from "../../server/prod/batch3-runtime.ts";
import { McpToolContractRepository } from "./typed_mcp_server_tool_schema_contract_adapter.ts";
import {
  CreateMcpContractSchema,
  F12_API_BASE,
  F12_EVENT_TYPE,
  F12_FEATURE_ID,
  UpdateMcpContractSchema,
  type CreateMcpContractInput,
  type McpBreakingChangeReport,
  type McpContractResultPayload,
  type McpContractStatus,
  type McpInputProperty,
  type McpSignedManifest,
  type McpToolContractEntity,
} from "./typed_mcp_server_tool_schema_contract_schema.ts";

export interface McpContractServiceDeps {
  db: DatabaseSync;
  env?: Record<string, string | undefined>;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
}

export interface McpServiceError {
  ok: false;
  status: 400 | 404 | 409 | 429 | 500;
  code: string;
  error: string;
  retryAfterSec?: number;
  details?: unknown;
}

export interface CreateMcpContractSuccess {
  ok: true;
  status: 200 | 201;
  replayed: boolean;
  contract: McpToolContractEntity;
  event: CloudEventEnvelope<{
    contractId: string;
    toolName: string;
    contractVersion: string;
    schemaDigest: string;
    status: McpContractStatus;
    degradedFallbackUsed: boolean;
    replayed: boolean;
  }>;
}

export interface ListMcpContractsSuccess {
  ok: true;
  status: 200;
  items: McpToolContractEntity[];
}

export interface GetMcpContractSuccess {
  ok: true;
  status: 200;
  contract: McpToolContractEntity;
}

export interface UpdateMcpContractSuccess {
  ok: true;
  status: 200;
  contract: McpToolContractEntity;
  event: CloudEventEnvelope<{
    contractId: string;
    toolName: string;
    contractVersion: string;
    status: McpContractStatus;
    version: number;
  }>;
}

export interface DeleteMcpContractSuccess {
  ok: true;
  status: 200;
  deletedId: string;
}

export interface McpContractHealth {
  featureId: typeof F12_FEATURE_ID;
  status: "ok" | "degraded";
  circuitBreakerState: "closed" | "open" | "half-open";
  contractCount: number;
  usageTotalUnits: number;
  timestamp: string;
}

export function computeSchemaDigest(input: {
  toolName: string;
  contractVersion: string;
  requiredScopes: readonly string[];
  inputProperties: Record<string, McpInputProperty>;
}): string {
  const normalized = {
    toolName: input.toolName,
    contractVersion: input.contractVersion,
    requiredScopes: [...input.requiredScopes].sort(),
    inputProperties: input.inputProperties,
  };
  return sha256Hex(canonicalJson(normalized));
}

export function buildManifestSigningPayload(params: {
  tenantId: string;
  toolName: string;
  contractVersion: string;
  schemaDigest: string;
}): string {
  return canonicalJson({
    featureId: F12_FEATURE_ID,
    tenantId: params.tenantId,
    toolName: params.toolName,
    contractVersion: params.contractVersion,
    schemaDigest: params.schemaDigest,
  });
}

export function verifyContractManifest(
  secret: string,
  params: {
    tenantId: string;
    toolName: string;
    contractVersion: string;
    schemaDigest: string;
  },
  signatureHex: string,
): boolean {
  const payload = buildManifestSigningPayload(params);
  return verifyHmacSha256Hex(secret, payload, signatureHex);
}

export function evaluateBreakingChanges(
  priorContracts: readonly McpToolContractEntity[],
  incoming: CreateMcpContractInput,
): McpBreakingChangeReport {
  const baseline = priorContracts.find((c) => c.status !== "revoked");
  if (!baseline) {
    return {
      hasBreakingChanges: false,
      comparedAgainstVersion: null,
      breakingReasons: [],
    };
  }

  const reasons: string[] = [];
  const prevProps = baseline.payload.inputProperties;
  const nextProps = incoming.inputProperties;

  for (const [propName, prevSpec] of Object.entries(prevProps)) {
    const nextSpec = nextProps[propName];
    if (!nextSpec) {
      reasons.push(`Removed input property '${propName}'.`);
      continue;
    }
    if (nextSpec.type !== prevSpec.type) {
      reasons.push(
        `Changed type of property '${propName}' from '${prevSpec.type}' to '${nextSpec.type}'.`,
      );
    }
    if (!prevSpec.required && nextSpec.required) {
      reasons.push(`Tightened optional property '${propName}' to required.`);
    }
  }

  for (const [propName, nextSpec] of Object.entries(nextProps)) {
    if (!(propName in prevProps) && nextSpec.required) {
      reasons.push(`Added new required input property '${propName}'.`);
    }
  }

  const prevScopeSet = new Set(baseline.payload.requiredScopes);
  for (const scope of incoming.requiredScopes) {
    if (!prevScopeSet.has(scope)) {
      reasons.push(`Added new required scope '${scope}'.`);
    }
  }

  return {
    hasBreakingChanges: reasons.length > 0,
    comparedAgainstVersion: baseline.contractVersion,
    breakingReasons: reasons,
  };
}

export class McpToolContractService {
  private readonly db: DatabaseSync;
  private readonly repo: McpToolContractRepository;
  private readonly env: Record<string, string | undefined>;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;

  constructor(deps: McpContractServiceDeps) {
    this.db = deps.db;
    this.repo = new McpToolContractRepository(deps.db);
    this.env = deps.env ?? process.env;
    this.breaker = deps.breaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.limiter = deps.limiter ?? new TenantTokenBucketLimiter(30, 10);
  }

  private checkRateLimit(tenantId: string): McpServiceError | null {
    const rate = this.limiter.consume(tenantId, 1);
    if (!rate.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: `Rate limit exceeded for tenant ${tenantId}. Retry after ${rate.retryAfterSec}s.`,
        retryAfterSec: rate.retryAfterSec,
      };
    }
    return null;
  }

  public getHealth(tenantId: string): McpContractHealth {
    const state = this.breaker.getState();
    const contracts = this.repo.listByTenant(tenantId, 500);
    const usageTotalUnits = getTenantUsageTotal(this.db, tenantId, F12_FEATURE_ID);
    return {
      featureId: F12_FEATURE_ID,
      status: state === "open" ? "degraded" : "ok",
      circuitBreakerState: state,
      contractCount: contracts.length,
      usageTotalUnits,
      timestamp: new Date().toISOString(),
    };
  }

  public createContract(
    tenantId: string,
    rawInput: unknown,
  ): CreateMcpContractSuccess | McpServiceError {
    const startedAt = performance.now();
    const rateErr = this.checkRateLimit(tenantId);
    if (rateErr) return rateErr;

    const parsed = CreateMcpContractSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid MCP tool contract payload.",
        details: parsed.error.issues,
      };
    }

    const input = parsed.data;
    const payloadHash = sha256Hex(canonicalJson(input));

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        };
      }
      const replayEvent = buildCloudEvent(F12_EVENT_TYPE, F12_API_BASE, tenantId, {
        contractId: existing.id,
        toolName: existing.toolName,
        contractVersion: existing.contractVersion,
        schemaDigest: existing.schemaDigest,
        status: existing.status,
        degradedFallbackUsed: existing.degradedFallbackUsed,
        replayed: true,
      });
      return {
        ok: true,
        status: 200,
        replayed: true,
        contract: existing,
        event: replayEvent,
      };
    }

    const schemaDigest = computeSchemaDigest({
      toolName: input.toolName,
      contractVersion: input.contractVersion,
      requiredScopes: input.requiredScopes,
      inputProperties: input.inputProperties,
    });

    const priorContracts = this.repo.listByTenantAndTool(tenantId, input.toolName);
    const breakingChangeReport = evaluateBreakingChanges(priorContracts, input);

    const nowIso = new Date().toISOString();
    const contractId = `mcpc_${randomUUID()}`;

    let status: McpContractStatus = "published";
    let degradedFallbackUsed = false;
    let fallbackReason: string | undefined;
    let manifest: McpSignedManifest | null = null;

    if (input.simulatePoolDegraded) {
      this.breaker.recordFailure();
      status = "degraded_fallback";
      degradedFallbackUsed = true;
      fallbackReason = "simulated_pool_degraded";
    } else if (!this.breaker.allowRequest()) {
      status = "degraded_fallback";
      degradedFallbackUsed = true;
      fallbackReason = "circuit_breaker_open";
    } else {
      let secret: string;
      try {
        secret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
      } catch (err) {
        return {
          ok: false,
          status: 500,
          code: "SIGNING_SECRET_MISCONFIGURED",
          error: err instanceof Error ? err.message : "Signing secret misconfigured.",
        };
      }

      const signingPayload = buildManifestSigningPayload({
        tenantId,
        toolName: input.toolName,
        contractVersion: input.contractVersion,
        schemaDigest,
      });
      const signatureHex = hmacSha256Hex(secret, signingPayload);
      manifest = {
        algorithm: "hmac-sha256",
        schemaDigest,
        signatureHex,
        signedAt: nowIso,
      };
      this.breaker.recordSuccess();
    }

    const event = buildCloudEvent(F12_EVENT_TYPE, F12_API_BASE, tenantId, {
      contractId,
      toolName: input.toolName,
      contractVersion: input.contractVersion,
      schemaDigest,
      status,
      degradedFallbackUsed,
      replayed: false,
    });

    const resultPayload: McpContractResultPayload = {
      toolName: input.toolName,
      contractVersion: input.contractVersion,
      requiredScopes: [...input.requiredScopes],
      inputProperties: input.inputProperties,
      schemaDigest,
      manifest,
      breakingChangeReport,
      degradedFallbackUsed,
      ...(fallbackReason ? { fallbackReason } : {}),
      cloudEventId: event.id,
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const created = this.repo.insert({
      id: contractId,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      toolName: input.toolName,
      contractVersion: input.contractVersion,
      schemaDigest,
      status,
      payload: input,
      result: resultPayload,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F12_FEATURE_ID,
      operation: "create_mcp_contract",
      units: 1,
      latencyMs: performance.now() - startedAt,
    });

    return {
      ok: true,
      status: 201,
      replayed: false,
      contract: created,
      event,
    };
  }

  public listContracts(tenantId: string, limit = 100): ListMcpContractsSuccess | McpServiceError {
    const rateErr = this.checkRateLimit(tenantId);
    if (rateErr) return rateErr;
    const items = this.repo.listByTenant(tenantId, limit);
    return { ok: true, status: 200, items };
  }

  public getContract(tenantId: string, id: string): GetMcpContractSuccess | McpServiceError {
    const rateErr = this.checkRateLimit(tenantId);
    if (rateErr) return rateErr;
    const contract = this.repo.findById(tenantId, id);
    if (!contract) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `MCP tool contract '${id}' was not found.`,
      };
    }
    return { ok: true, status: 200, contract };
  }

  public updateContract(
    tenantId: string,
    id: string,
    rawInput: unknown,
  ): UpdateMcpContractSuccess | McpServiceError {
    const startedAt = performance.now();
    const rateErr = this.checkRateLimit(tenantId);
    if (rateErr) return rateErr;

    const parsed = UpdateMcpContractSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        error: "Invalid MCP tool contract update payload.",
        details: parsed.error.issues,
      };
    }

    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `MCP tool contract '${id}' was not found.`,
      };
    }

    const input = parsed.data;
    const nowIso = new Date().toISOString();
    const updatedResult: McpContractResultPayload = {
      ...existing.result,
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotencyKey,
      existing.payloadHash,
      input.status,
    );

    const outcome = this.repo.updateWithOptimisticLock({
      id,
      tenantId,
      expectedVersion: input.expectedVersion,
      status: input.status,
      result: updatedResult,
      prevChecksum,
      auditChecksum,
      updatedAt: nowIso,
    });

    if (!outcome.updated) {
      if (outcome.reason === "not_found") {
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          error: `MCP tool contract '${id}' was not found.`,
        };
      }
      return {
        ok: false,
        status: 409,
        code: "VERSION_CONFLICT",
        error: `Optimistic lock conflict: expected version ${input.expectedVersion}, current version is ${outcome.currentVersion}.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F12_FEATURE_ID,
      operation: "update_mcp_contract",
      units: 1,
      latencyMs: performance.now() - startedAt,
    });

    const event = buildCloudEvent(F12_EVENT_TYPE, F12_API_BASE, tenantId, {
      contractId: outcome.entity.id,
      toolName: outcome.entity.toolName,
      contractVersion: outcome.entity.contractVersion,
      status: outcome.entity.status,
      version: outcome.entity.version,
    });

    return {
      ok: true,
      status: 200,
      contract: outcome.entity,
      event,
    };
  }

  public deleteContract(tenantId: string, id: string): DeleteMcpContractSuccess | McpServiceError {
    const startedAt = performance.now();
    const rateErr = this.checkRateLimit(tenantId);
    if (rateErr) return rateErr;

    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: `MCP tool contract '${id}' was not found.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F12_FEATURE_ID,
      operation: "delete_mcp_contract",
      units: 1,
      latencyMs: performance.now() - startedAt,
    });

    return {
      ok: true,
      status: 200,
      deletedId: id,
    };
  }
}
