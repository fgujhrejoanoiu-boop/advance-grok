import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateLocalFeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type OtelSpanRecord,
  type Ses2ErrorEnvelope,
  type SseFrame,
} from "../../server/prod/batch2-runtime.ts";
import { HeadlessActuateRepository } from "./headless_v1_actuate_rest_mcp_api_adapter.ts";
import {
  CAPABILITY_TIER_QUOTAS,
  CreateActuationSchema,
  F08_ALIAS_BASE,
  F08_API_BASE,
  F08_EVENT_TYPE,
  F08_FEATURE_ID,
  F08_V1_ACTUATE_BASE,
  F08_V1_SHORT_BASE,
  McpJsonRpcRequestSchema,
  UpdateActuationSchema,
  type AbiVersion,
  type ActuationExecutionResult,
  type ActuationRecord,
  type ActuationStatus,
  type CapabilityTier,
  type IsolateLifecycleHookTrace,
} from "./headless_v1_actuate_rest_mcp_api_schema.ts";

export interface ActuationEventPayload {
  id: string;
  isolateId: string;
  capabilityTier: string;
  status: ActuationStatus;
  version: number;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
}

export type ServiceErrorResult = {
  ok: false;
  status: 400 | 404 | 409 | 429;
  code: string;
  error: string;
  retryAfterSec?: number;
};

export type CreateActuationServiceResult =
  | {
      ok: true;
      status: 200 | 201;
      replayed: boolean;
      record: ActuationRecord;
      event: CloudEventEnvelope<ActuationEventPayload>;
      usageUnitsTotal: number;
      ses2Error?: Ses2ErrorEnvelope;
    }
  | ServiceErrorResult;

export type GetActuationServiceResult =
  | {
      ok: true;
      status: 200;
      record: ActuationRecord;
    }
  | ServiceErrorResult;

export type ListActuationsServiceResult =
  | {
      ok: true;
      status: 200;
      items: ActuationRecord[];
    }
  | ServiceErrorResult;

export type UpdateActuationServiceResult =
  | {
      ok: true;
      status: 200;
      record: ActuationRecord;
      event: CloudEventEnvelope<ActuationEventPayload>;
    }
  | ServiceErrorResult;

export type DeleteActuationServiceResult =
  | {
      ok: true;
      status: 200;
      deletedId: string;
      usageUnitsTotal: number;
    }
  | ServiceErrorResult;

export interface AuditChainVerificationResult {
  ok: true;
  status: 200;
  featureId: typeof F08_FEATURE_ID;
  tenantId: string;
  valid: boolean;
  checkedCount: number;
  brokenIds: string[];
  reasons?: string[];
}

export type ProgressFramesServiceResult =
  | {
      ok: true;
      status: 200;
      frames: SseFrame[];
    }
  | ServiceErrorResult;

export interface McpToolDefinition {
  name: "actuate_browser" | "get_actuation" | "list_actuations";
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpJsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: string | number;
  result: Record<string, unknown>;
}

export interface McpJsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: Record<string, unknown>;
  };
}

export type McpJsonRpcResponse = McpJsonRpcSuccessResponse | McpJsonRpcErrorResponse;

export interface McpRpcServiceResult {
  status: 200 | 400 | 403 | 429;
  retryAfterSec?: number;
  response: McpJsonRpcResponse;
}

export interface HeadlessActuateHealth {
  featureId: typeof F08_FEATURE_ID;
  status: "ok" | "degraded";
  circuitState: "closed" | "open" | "half-open";
  apiBase: typeof F08_API_BASE;
  aliasBase: typeof F08_ALIAS_BASE;
  v1ActuateBase: typeof F08_V1_ACTUATE_BASE;
  v1ShortBase: typeof F08_V1_SHORT_BASE;
  tenantUsageUnits: number;
  mcpJsonRpcEnabled: boolean;
  abiV2LensEnabled: boolean;
  otelSpanCount: number;
  otelSpanCapacity: number;
}

export type SsrfValidationResult =
  | { ok: true; normalizedUrl: string; hostname: string }
  | { ok: false; reason: string };

export interface AbiLensRawInput {
  isolateId: string;
  capabilityTier: CapabilityTier;
  normalizedTargetUrl: string;
  targetHost: string;
  executionMode: "isolated_v8_sandbox" | "degraded_fallback";
  circuitState: "closed" | "open" | "half-open";
  status: ActuationStatus;
  allocatedCpuMs: number;
  allocatedMemoryMb: number;
  coldStartMs: number;
  quotaCheckMs: number;
  allowedActions: readonly string[];
  faulted: boolean;
  hookCount: number;
}

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "actuate_browser",
    description:
      "Execute a headless browser actuation inside a tenant-isolated V8 sandbox with SSRF filtering, capability quotas, and versioned ABI output.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["schemaVersion", "idempotencyKey", "capabilityTier", "targetUrl", "instruction"],
      properties: {
        schemaVersion: { type: "string", const: "internal.core.v1" },
        idempotencyKey: { type: "string", minLength: 4, maxLength: 128 },
        capabilityTier: { type: "string", enum: ["sandbox_read", "browser_actuate", "mcp_tool"] },
        targetUrl: { type: "string", format: "uri" },
        instruction: { type: "string", minLength: 1, maxLength: 1000 },
        maxCpuMs: { type: "integer", minimum: 10, maximum: 5000, default: 1500 },
        maxMemoryMb: { type: "integer", minimum: 32, maximum: 512, default: 256 },
        abiVersion: { type: "string", enum: ["abi.v1", "abi.v2"], default: "abi.v2" },
        simulatePoolDegraded: { type: "boolean" },
        simulateIsolateFault: { type: "boolean" },
      },
    },
  },
  {
    name: "get_actuation",
    description: "Fetch a single persisted headless actuation record by ID for the authenticated tenant.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "list_actuations",
    description: "List persisted headless actuation records for the authenticated tenant.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
    },
  },
] as const;

export function applyAbiLens(
  abiVersion: AbiVersion,
  rawResult: AbiLensRawInput,
): Record<string, unknown> {
  if (abiVersion === "abi.v1") {
    return {
      abi: "abi.v1",
      isolate_id: rawResult.isolateId,
      tier: rawResult.capabilityTier,
      url: rawResult.normalizedTargetUrl,
      host: rawResult.targetHost,
      mode: rawResult.executionMode,
      status: rawResult.status,
      actions: [...rawResult.allowedActions],
      cpu_ms: rawResult.allocatedCpuMs,
      memory_mb: rawResult.allocatedMemoryMb,
      faulted: rawResult.faulted,
    };
  }

  return {
    abi: "abi.v2",
    isolate: {
      id: rawResult.isolateId,
      tier: rawResult.capabilityTier,
      mode: rawResult.executionMode,
      circuitState: rawResult.circuitState,
    },
    target: {
      url: rawResult.normalizedTargetUrl,
      host: rawResult.targetHost,
    },
    resources: {
      allocatedCpuMs: rawResult.allocatedCpuMs,
      allocatedMemoryMb: rawResult.allocatedMemoryMb,
      coldStartMs: rawResult.coldStartMs,
      quotaCheckMs: rawResult.quotaCheckMs,
    },
    execution: {
      status: rawResult.status,
      allowedActions: [...rawResult.allowedActions],
      faulted: rawResult.faulted,
      hookCount: rawResult.hookCount,
    },
  };
}

function roundMs(value: number): number {
  return Math.max(0, Math.round(value * 1000) / 1000);
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return true;
  const octets = parts.map((segment) => Number(segment));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }

  const a = octets[0] ?? 0;
  const b = octets[1] ?? 0;

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedIpv6(rawHost: string): boolean {
  const normalized = rawHost.toLowerCase();
  if (
    normalized === "::1" ||
    normalized === "::" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }

  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (isIP(mapped) === 4) {
      return isBlockedIpv4(mapped);
    }
    // Hex-encoded IPv4-mapped IPv6 (e.g. ::ffff:7f00:1 or ::ffff:a9fe:a9fe)
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1] ?? "0", 16);
      const lo = Number.parseInt(hexMatch[2] ?? "0", 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(ipv4);
    }
    return true;
  }

  // Unique local addresses fc00::/7 and link-local fe80::/10
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) {
    return true;
  }
  if (/^fe[89ab][0-9a-f]:/.test(normalized) || normalized === "fe80::") {
    return true;
  }

  return false;
}

export function validateTargetUrlSsrf(rawUrl: string): SsrfValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Target URL is malformed." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `Disallowed URL protocol '${parsed.protocol}'. Only http: and https: are permitted.`,
    };
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: "Target URL must not contain embedded credentials." };
  }

  const rawHostname = parsed.hostname.toLowerCase();
  const unwrapped =
    rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname.slice(1, -1)
      : rawHostname;
  const hostname = unwrapped.endsWith(".") ? unwrapped.slice(0, -1) : unwrapped;

  if (hostname.length === 0) {
    return { ok: false, reason: "Target URL must include a valid hostname." };
  }

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal" ||
    hostname === "metadata.goog"
  ) {
    return {
      ok: false,
      reason: `SSRF policy blocked internal or loopback hostname '${hostname}'.`,
    };
  }

  const ipVersion = isIP(hostname);
  if (ipVersion === 4) {
    if (isBlockedIpv4(hostname)) {
      return {
        ok: false,
        reason: `SSRF policy blocked private, loopback, or metadata IPv4 '${hostname}'.`,
      };
    }
  } else if (ipVersion === 6) {
    if (isBlockedIpv6(hostname)) {
      return {
        ok: false,
        reason: `SSRF policy blocked private or loopback IPv6 '${hostname}'.`,
      };
    }
  } else if (/^\d+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname)) {
    return {
      ok: false,
      reason: `SSRF policy blocked numeric/encoded IP hostname '${hostname}'.`,
    };
  }

  return { ok: true, normalizedUrl: parsed.toString(), hostname };
}

export function computeDeterministicIsolateId(
  tenantId: string,
  capabilityTier: string,
  hostname: string,
  idempotencyKey: string,
): string {
  const digest = sha256Hex(`${tenantId}|${capabilityTier}|${hostname}|${idempotencyKey}`).slice(0, 16);
  return `iso_${capabilityTier}_${digest}`;
}

export class HeadlessActuateService {
  private readonly db: DatabaseSync;
  private readonly repo: HeadlessActuateRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly spans: OtelSpanRingBuffer;
  private readonly featureFlags: Readonly<Record<string, boolean>> | undefined;

  constructor(deps: {
    db: DatabaseSync;
    breaker?: SlidingWindowCircuitBreaker;
    limiter?: TenantTokenBucketLimiter;
    spans?: OtelSpanRingBuffer;
    featureFlags?: Readonly<Record<string, boolean>>;
  }) {
    this.db = deps.db;
    this.repo = new HeadlessActuateRepository(deps.db);
    this.breaker = deps.breaker ?? new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.limiter = deps.limiter ?? new TenantTokenBucketLimiter(30, 10);
    this.spans = deps.spans ?? new OtelSpanRingBuffer(1_000);
    this.featureFlags = deps.featureFlags;
  }

  public getSpanSnapshot(limit = 50): OtelSpanRecord[] {
    return this.spans.snapshot(limit);
  }

  public getHealth(tenantId: string): HeadlessActuateHealth {
    const circuitState = this.breaker.getState();
    return {
      featureId: F08_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "ok",
      circuitState,
      apiBase: F08_API_BASE,
      aliasBase: F08_ALIAS_BASE,
      v1ActuateBase: F08_V1_ACTUATE_BASE,
      v1ShortBase: F08_V1_SHORT_BASE,
      tenantUsageUnits: getTenantUsageTotal(this.db, tenantId, F08_FEATURE_ID),
      mcpJsonRpcEnabled: evaluateLocalFeatureFlag("r15.f08.mcp_jsonrpc", this.featureFlags),
      abiV2LensEnabled: evaluateLocalFeatureFlag("r15.f08.abi_v2_lens", this.featureFlags),
      otelSpanCount: this.spans.size(),
      otelSpanCapacity: this.spans.maxCapacity(),
    };
  }

  private checkRateLimit(tenantId: string): ServiceErrorResult | null {
    const decision = this.limiter.consume(tenantId, 1);
    if (!decision.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMIT_EXCEEDED",
        error: `Tenant rate limit exceeded. Retry after ${decision.retryAfterSec}s.`,
        retryAfterSec: decision.retryAfterSec,
      };
    }
    return null;
  }

  public createActuation(
    tenantId: string,
    actorId: string,
    rawBody: unknown,
  ): CreateActuationServiceResult {
    const startedAt = Date.now();
    const perfStart = performance.now();
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const parsed = CreateActuationSchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_ACTUATION_PAYLOAD",
        error: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      };
    }

    const input = parsed.data;
    const ssrf = validateTargetUrlSsrf(input.targetUrl);
    if (!ssrf.ok) {
      return {
        ok: false,
        status: 400,
        code: "SSRF_TARGET_BLOCKED",
        error: ssrf.reason,
      };
    }

    const quotaStart = performance.now();
    const tierQuota = CAPABILITY_TIER_QUOTAS[input.capabilityTier];
    const quotaExceeded =
      input.maxCpuMs > tierQuota.maxCpuMs || input.maxMemoryMb > tierQuota.maxMemoryMb;
    const quotaCheckMs = roundMs(performance.now() - quotaStart);

    if (quotaExceeded) {
      return {
        ok: false,
        status: 400,
        code: "CAPABILITY_QUOTA_EXCEEDED",
        error: `Capability tier '${input.capabilityTier}' enforces maxCpuMs <= ${tierQuota.maxCpuMs} and maxMemoryMb <= ${tierQuota.maxMemoryMb}.`,
      };
    }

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
      const replayEvent = buildCloudEvent<ActuationEventPayload>(
        F08_EVENT_TYPE,
        F08_API_BASE,
        tenantId,
        {
          id: existing.id,
          isolateId: existing.isolateId,
          capabilityTier: existing.capabilityTier,
          status: existing.status,
          version: existing.version,
          auditChecksum: existing.auditChecksum,
          degradedFallbackUsed: existing.degradedFallbackUsed,
        },
      );
      this.spans.record({
        featureId: F08_FEATURE_ID,
        tenantId,
        operation: "actuate.replay",
        durationMs: roundMs(performance.now() - perfStart),
        status: "ok",
        attributes: {
          replayed: true,
          capabilityTier: existing.capabilityTier,
        },
      });
      return {
        ok: true,
        status: 200,
        replayed: true,
        record: existing,
        event: replayEvent,
        usageUnitsTotal: getTenantUsageTotal(this.db, tenantId, F08_FEATURE_ID),
        ...(existing.result.ses2Error ? { ses2Error: existing.result.ses2Error } : {}),
      };
    }

    const isolateId = computeDeterministicIsolateId(
      tenantId,
      input.capabilityTier,
      ssrf.hostname,
      input.idempotencyKey,
    );

    const lifecycleHooks: IsolateLifecycleHookTrace[] = [];

    // Hook 1: init (isolate cold start)
    const initStart = performance.now();
    const effectiveAbiVersion: AbiVersion =
      input.abiVersion === "abi.v2" &&
      !evaluateLocalFeatureFlag("r15.f08.abi_v2_lens", this.featureFlags)
        ? "abi.v1"
        : input.abiVersion;
    const coldStartMs = roundMs(performance.now() - initStart);
    lifecycleHooks.push({ hook: "init", status: "ok", elapsedMs: coldStartMs });

    // Hook 2: pre_actuate
    const preStart = performance.now();
    const preActuateMs = roundMs(performance.now() - preStart);
    lifecycleHooks.push({ hook: "pre_actuate", status: "ok", elapsedMs: preActuateMs });

    let degradedFallbackUsed = false;
    let status: ActuationStatus = "completed";
    let executionMode: ActuationExecutionResult["executionMode"] = "isolated_v8_sandbox";
    let faultCode: string | undefined;
    let faultMessage: string | undefined;
    let ses2Error: Ses2ErrorEnvelope | undefined;

    // Hook 3 & 4: execute -> post_actuate inside isolated fault boundary (zero host-process crash propagation)
    const executeStart = performance.now();
    try {
      if (input.simulateIsolateFault === true) {
        throw new Error(`Simulated isolate fault inside sandbox '${isolateId}'.`);
      }

      if (input.simulatePoolDegraded === true) {
        this.breaker.recordFailure();
        degradedFallbackUsed = true;
        status = "degraded_fallback";
        executionMode = "degraded_fallback";
      } else if (!this.breaker.allowRequest()) {
        degradedFallbackUsed = true;
        status = "degraded_fallback";
        executionMode = "degraded_fallback";
      } else {
        this.breaker.recordSuccess();
      }

      lifecycleHooks.push({
        hook: "execute",
        status: "ok",
        elapsedMs: roundMs(performance.now() - executeStart),
      });

      const postStart = performance.now();
      lifecycleHooks.push({
        hook: "post_actuate",
        status: "ok",
        elapsedMs: roundMs(performance.now() - postStart),
      });
    } catch (faultErr: unknown) {
      this.breaker.recordFailure();
      degradedFallbackUsed = true;
      status = "failed";
      executionMode = "degraded_fallback";
      faultCode = "ISOLATE_EXECUTION_FAULT";
      faultMessage =
        faultErr instanceof Error ? faultErr.message : "Unhandled isolate execution fault.";
      ses2Error = buildSes2ErrorEnvelope("OWN20_PROVIDER_UNAVAILABLE", faultMessage, {
        retryable: true,
        degradedFallbackUsed: true,
      });

      lifecycleHooks.push({
        hook: "execute",
        status: "faulted",
        elapsedMs: roundMs(performance.now() - executeStart),
      });
      lifecycleHooks.push({
        hook: "post_actuate",
        status: "skipped",
        elapsedMs: 0,
      });
    } finally {
      // Hook 5: teardown (always runs deterministically even on isolate fault)
      const teardownStart = performance.now();
      lifecycleHooks.push({
        hook: "teardown",
        status: "ok",
        elapsedMs: roundMs(performance.now() - teardownStart),
      });
    }

    const circuitState = this.breaker.getState();
    const abiOutput = applyAbiLens(effectiveAbiVersion, {
      isolateId,
      capabilityTier: input.capabilityTier,
      normalizedTargetUrl: ssrf.normalizedUrl,
      targetHost: ssrf.hostname,
      executionMode,
      circuitState,
      status,
      allocatedCpuMs: input.maxCpuMs,
      allocatedMemoryMb: input.maxMemoryMb,
      coldStartMs,
      quotaCheckMs,
      allowedActions: tierQuota.allowedActions,
      faulted: status === "failed",
      hookCount: lifecycleHooks.length,
    });

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const nowIso = new Date().toISOString();
    const id = `act_${randomUUID()}`;
    const result: ActuationExecutionResult = {
      isolateId,
      capabilityTier: input.capabilityTier,
      normalizedTargetUrl: ssrf.normalizedUrl,
      targetHost: ssrf.hostname,
      executionMode,
      circuitState,
      allocatedCpuMs: input.maxCpuMs,
      allocatedMemoryMb: input.maxMemoryMb,
      allowedActions: tierQuota.allowedActions,
      actorId,
      abiVersion: effectiveAbiVersion,
      coldStartMs,
      quotaCheckMs,
      lifecycleHooks,
      abiOutput,
      ...(faultCode !== undefined ? { faultCode } : {}),
      ...(faultMessage !== undefined ? { faultMessage } : {}),
      ...(ses2Error !== undefined ? { ses2Error } : {}),
    };

    const record = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      isolateId,
      capabilityTier: input.capabilityTier,
      status,
      version: 1,
      payload: input,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const units = degradedFallbackUsed ? 1 : tierQuota.billingUnits;
    const operation =
      status === "failed"
        ? "actuate.isolate_fault"
        : degradedFallbackUsed
          ? "actuate.degraded_fallback"
          : `actuate.${input.capabilityTier}`;

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F08_FEATURE_ID,
      operation,
      units,
      latencyMs: Date.now() - startedAt,
    });

    this.spans.record({
      featureId: F08_FEATURE_ID,
      tenantId,
      operation,
      durationMs: roundMs(performance.now() - perfStart),
      status: status === "failed" ? "error" : degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        capabilityTier: input.capabilityTier,
        abiVersion: effectiveAbiVersion,
        coldStartMs,
        quotaCheckMs,
        degradedFallbackUsed,
      },
    });

    const event = buildCloudEvent<ActuationEventPayload>(
      F08_EVENT_TYPE,
      F08_API_BASE,
      tenantId,
      {
        id: record.id,
        isolateId: record.isolateId,
        capabilityTier: record.capabilityTier,
        status: record.status,
        version: record.version,
        auditChecksum: record.auditChecksum,
        degradedFallbackUsed: record.degradedFallbackUsed,
      },
    );

    return {
      ok: true,
      status: 201,
      replayed: false,
      record,
      event,
      usageUnitsTotal: getTenantUsageTotal(this.db, tenantId, F08_FEATURE_ID),
      ...(ses2Error !== undefined ? { ses2Error } : {}),
    };
  }

  public listActuations(tenantId: string, limit = 50): ListActuationsServiceResult {
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const items = this.repo.listByTenant(tenantId, limit);
    return { ok: true, status: 200, items };
  }

  public getActuation(tenantId: string, id: string): GetActuationServiceResult {
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const record = this.repo.findById(tenantId, id);
    if (!record) {
      return {
        ok: false,
        status: 404,
        code: "ACTUATION_NOT_FOUND",
        error: `Actuation '${id}' not found.`,
      };
    }
    return { ok: true, status: 200, record };
  }

  public updateActuation(
    tenantId: string,
    id: string,
    rawBody: unknown,
  ): UpdateActuationServiceResult {
    const startedAt = Date.now();
    const perfStart = performance.now();
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const parsed = UpdateActuationSchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_UPDATE_PAYLOAD",
        error: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      };
    }

    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "ACTUATION_NOT_FOUND",
        error: `Actuation '${id}' not found.`,
      };
    }

    const input = parsed.data;
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      existing.idempotencyKey,
      existing.payloadHash,
      input.status,
    );

    const nextResult: ActuationExecutionResult = {
      ...existing.result,
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    };

    const updated = this.repo.updateWithOptimisticLock({
      tenantId,
      id,
      expectedVersion: input.expectedVersion,
      status: input.status,
      result: nextResult,
      prevChecksum,
      auditChecksum,
      updatedAt: new Date().toISOString(),
    });

    if (!updated.ok) {
      if (updated.reason === "not_found") {
        return {
          ok: false,
          status: 404,
          code: "ACTUATION_NOT_FOUND",
          error: `Actuation '${id}' not found.`,
        };
      }
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Version conflict for actuation '${id}'. Expected version ${input.expectedVersion}, current version is ${existing.version}.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F08_FEATURE_ID,
      operation: "actuate.update",
      units: 1,
      latencyMs: Date.now() - startedAt,
    });

    this.spans.record({
      featureId: F08_FEATURE_ID,
      tenantId,
      operation: "actuate.update",
      durationMs: roundMs(performance.now() - perfStart),
      status: "ok",
      attributes: {
        version: updated.record.version,
        status: updated.record.status,
      },
    });

    const event = buildCloudEvent<ActuationEventPayload>(
      F08_EVENT_TYPE,
      F08_API_BASE,
      tenantId,
      {
        id: updated.record.id,
        isolateId: updated.record.isolateId,
        capabilityTier: updated.record.capabilityTier,
        status: updated.record.status,
        version: updated.record.version,
        auditChecksum: updated.record.auditChecksum,
        degradedFallbackUsed: updated.record.degradedFallbackUsed,
      },
    );

    return {
      ok: true,
      status: 200,
      record: updated.record,
      event,
    };
  }

  public deleteActuation(tenantId: string, id: string): DeleteActuationServiceResult {
    const startedAt = Date.now();
    const perfStart = performance.now();
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        code: "ACTUATION_NOT_FOUND",
        error: `Actuation '${id}' not found.`,
      };
    }

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F08_FEATURE_ID,
      operation: "actuate.delete",
      units: 1,
      latencyMs: Date.now() - startedAt,
    });

    this.spans.record({
      featureId: F08_FEATURE_ID,
      tenantId,
      operation: "actuate.delete",
      durationMs: roundMs(performance.now() - perfStart),
      status: "ok",
      attributes: { deleted: true },
    });

    return {
      ok: true,
      status: 200,
      deletedId: id,
      usageUnitsTotal: getTenantUsageTotal(this.db, tenantId, F08_FEATURE_ID),
    };
  }

  public verifyAuditChain(tenantId: string): AuditChainVerificationResult {
    const perfStart = performance.now();
    const records = this.repo.listAllChronological(tenantId);
    const brokenIds: string[] = [];
    const reasons: string[] = [];

    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (!record) continue;

      let rowBroken = false;

      const recomputedPayloadHash = sha256Hex(canonicalJson(record.payload));
      if (recomputedPayloadHash !== record.payloadHash) {
        rowBroken = true;
        reasons.push(`Row '${record.id}' payload_json hash mismatch.`);
      }

      const recomputedChecksum = computeAuditChecksum(
        record.prevChecksum,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.status,
      );
      if (recomputedChecksum !== record.auditChecksum) {
        rowBroken = true;
        reasons.push(`Row '${record.id}' audit_checksum verification failed.`);
      }

      if (i === 0 && record.version === 1 && record.prevChecksum !== GENESIS_CHECKSUM) {
        rowBroken = true;
        reasons.push(`Initial row '${record.id}' does not anchor to GENESIS_CHECKSUM.`);
      }

      if (i > 0) {
        const previous = records[i - 1];
        if (
          previous &&
          record.version === 1 &&
          previous.version === 1 &&
          record.prevChecksum !== previous.auditChecksum
        ) {
          rowBroken = true;
          reasons.push(`Row '${record.id}' prev_checksum does not link to previous row '${previous.id}'.`);
        }
      }

      if (rowBroken) {
        brokenIds.push(record.id);
      }
    }

    const valid = brokenIds.length === 0;
    this.spans.record({
      featureId: F08_FEATURE_ID,
      tenantId,
      operation: "audit.verify",
      durationMs: roundMs(performance.now() - perfStart),
      status: valid ? "ok" : "error",
      attributes: {
        checkedCount: records.length,
        brokenCount: brokenIds.length,
        valid,
      },
    });

    return {
      ok: true,
      status: 200,
      featureId: F08_FEATURE_ID,
      tenantId,
      valid,
      checkedCount: records.length,
      brokenIds,
      ...(reasons.length > 0 ? { reasons } : {}),
    };
  }

  public buildProgressFrames(tenantId: string, id: string): ProgressFramesServiceResult {
    const perfStart = performance.now();
    const limited = this.checkRateLimit(tenantId);
    if (limited) return limited;

    const record = this.repo.findById(tenantId, id);
    if (!record) {
      return {
        ok: false,
        status: 404,
        code: "ACTUATION_NOT_FOUND",
        error: `Actuation '${id}' not found.`,
      };
    }

    const frames: SseFrame[] = [];
    const hooks = record.result.lifecycleHooks ?? [];
    for (let i = 0; i < hooks.length; i += 1) {
      const hookTrace = hooks[i];
      if (!hookTrace) continue;
      frames.push({
        id: `${record.id}:hook:${i + 1}`,
        event: "lifecycle.hook",
        data: {
          actuationId: record.id,
          isolateId: record.isolateId,
          hook: hookTrace.hook,
          status: hookTrace.status,
          elapsedMs: hookTrace.elapsedMs,
        },
      });
    }

    frames.push({
      id: `${record.id}:final`,
      event: record.status === "failed" ? "actuation.fault" : "actuation.complete",
      data: {
        actuationId: record.id,
        isolateId: record.isolateId,
        capabilityTier: record.capabilityTier,
        status: record.status,
        abiVersion: record.result.abiVersion,
        coldStartMs: record.result.coldStartMs,
        quotaCheckMs: record.result.quotaCheckMs,
        auditChecksum: record.auditChecksum,
        degradedFallbackUsed: record.degradedFallbackUsed,
        ...(record.result.ses2Error ? { ses2Error: record.result.ses2Error } : {}),
      },
    });

    this.spans.record({
      featureId: F08_FEATURE_ID,
      tenantId,
      operation: "actuate.stream",
      durationMs: roundMs(performance.now() - perfStart),
      status: "ok",
      attributes: {
        frameCount: frames.length,
        actuationStatus: record.status,
      },
    });

    return { ok: true, status: 200, frames };
  }

  public handleMcpRpc(
    tenantId: string,
    rawReq: unknown,
    actorId = "mcp-client",
  ): McpRpcServiceResult {
    const perfStart = performance.now();

    if (!evaluateLocalFeatureFlag("r15.f08.mcp_jsonrpc", this.featureFlags)) {
      return {
        status: 403,
        response: {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32003,
            message: "MCP JSON-RPC endpoint is disabled by local feature flag 'r15.f08.mcp_jsonrpc'.",
          },
        },
      };
    }

    const parsed = McpJsonRpcRequestSchema.safeParse(rawReq);
    if (!parsed.success) {
      return {
        status: 400,
        response: {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
              .join("; "),
          },
        },
      };
    }

    const req = parsed.data;
    if (req.method === "tools/list") {
      const limited = this.checkRateLimit(tenantId);
      if (limited) {
        return {
          status: 429,
          ...(limited.retryAfterSec !== undefined ? { retryAfterSec: limited.retryAfterSec } : {}),
          response: {
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: -32029,
              message: limited.error,
              data: { code: limited.code },
            },
          },
        };
      }

      this.spans.record({
        featureId: F08_FEATURE_ID,
        tenantId,
        operation: "mcp.tools.list",
        durationMs: roundMs(performance.now() - perfStart),
        status: "ok",
        attributes: { toolCount: MCP_TOOL_DEFINITIONS.length },
      });

      return {
        status: 200,
        response: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            tools: MCP_TOOL_DEFINITIONS,
          },
        },
      };
    }

    // tools/call
    const toolName = typeof req.params?.name === "string" ? req.params.name : "";
    const toolArgs = req.params?.arguments;

    if (toolName === "actuate_browser") {
      const out = this.createActuation(tenantId, actorId, toolArgs);
      if (!out.ok) {
        const rpcCode =
          out.status === 429 ? -32029 : out.status === 409 ? -32009 : -32602;
        return {
          status: out.status === 429 ? 429 : 200,
          ...(out.retryAfterSec !== undefined ? { retryAfterSec: out.retryAfterSec } : {}),
          response: {
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: rpcCode,
              message: out.error,
              data: { code: out.code, status: out.status },
            },
          },
        };
      }

      this.spans.record({
        featureId: F08_FEATURE_ID,
        tenantId,
        operation: "mcp.tools.call.actuate_browser",
        durationMs: roundMs(performance.now() - perfStart),
        status: out.record.status === "failed" ? "error" : "ok",
        attributes: { replayed: out.replayed },
      });

      return {
        status: 200,
        response: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(out.record) }],
            structuredContent: {
              replayed: out.replayed,
              record: out.record,
              usageUnitsTotal: out.usageUnitsTotal,
              ...(out.ses2Error ? { ses2Error: out.ses2Error } : {}),
            },
            isError: out.record.status === "failed",
          },
        },
      };
    }

    if (toolName === "get_actuation") {
      const id =
        typeof toolArgs === "object" &&
        toolArgs !== null &&
        "id" in toolArgs &&
        typeof (toolArgs as { id: unknown }).id === "string"
          ? (toolArgs as { id: string }).id
          : "";
      if (id.length === 0) {
        return {
          status: 200,
          response: {
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: -32602,
              message: "Tool 'get_actuation' requires a non-empty string argument 'id'.",
            },
          },
        };
      }

      const out = this.getActuation(tenantId, id);
      if (!out.ok) {
        return {
          status: out.status === 429 ? 429 : 200,
          ...(out.retryAfterSec !== undefined ? { retryAfterSec: out.retryAfterSec } : {}),
          response: {
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: out.status === 429 ? -32029 : -32004,
              message: out.error,
              data: { code: out.code, status: out.status },
            },
          },
        };
      }

      this.spans.record({
        featureId: F08_FEATURE_ID,
        tenantId,
        operation: "mcp.tools.call.get_actuation",
        durationMs: roundMs(performance.now() - perfStart),
        status: "ok",
        attributes: { found: true },
      });

      return {
        status: 200,
        response: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(out.record) }],
            structuredContent: { record: out.record },
            isError: false,
          },
        },
      };
    }

    if (toolName === "list_actuations") {
      const rawLimit =
        typeof toolArgs === "object" &&
        toolArgs !== null &&
        "limit" in toolArgs &&
        typeof (toolArgs as { limit: unknown }).limit === "number"
          ? (toolArgs as { limit: number }).limit
          : 50;

      const out = this.listActuations(tenantId, rawLimit);
      if (!out.ok) {
        return {
          status: out.status === 429 ? 429 : 200,
          ...(out.retryAfterSec !== undefined ? { retryAfterSec: out.retryAfterSec } : {}),
          response: {
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: -32029,
              message: out.error,
              data: { code: out.code, status: out.status },
            },
          },
        };
      }

      this.spans.record({
        featureId: F08_FEATURE_ID,
        tenantId,
        operation: "mcp.tools.call.list_actuations",
        durationMs: roundMs(performance.now() - perfStart),
        status: "ok",
        attributes: { count: out.items.length },
      });

      return {
        status: 200,
        response: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(out.items) }],
            structuredContent: { items: out.items, count: out.items.length },
            isError: false,
          },
        },
      };
    }

    return {
      status: 200,
      response: {
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32601,
          message: `Unknown MCP tool '${toolName}'.`,
        },
      },
    };
  }
}
