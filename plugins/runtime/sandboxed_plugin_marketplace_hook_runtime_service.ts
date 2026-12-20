import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch7FeatureFlag,
  GENESIS_CHECKSUM,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch7-runtime.ts";
import { SandboxedPluginRepository } from "./sandboxed_plugin_marketplace_hook_runtime_adapter.ts";
import {
  F32_CONTRACT,
  F32_EVENT_TYPE,
  F32_FEATURE_ID,
  type ExecuteHookInput,
  type InstalledExtensionRecord,
  type InstalledExtensionView,
  type InstallPluginInput,
  type PluginCapability,
  type PluginHookName,
  type PluginStatus,
  type UpdatePluginInput,
} from "./sandboxed_plugin_marketplace_hook_runtime_schema.ts";

const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);
const COLD_START_SLA_MS = 20;

export interface AuditVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId?: string;
  expectedChecksum?: string;
  actualChecksum?: string;
}

export type ServiceOutcome<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; code: string; error: string; envelope?: Ses2ErrorEnvelope; retryAfterSec?: number };

export interface InstallPluginResult {
  extension: InstalledExtensionView;
  idempotentReplay: boolean;
  event: CloudEventEnvelope<Record<string, unknown>>;
  degradedEnvelope?: Ses2ErrorEnvelope;
}

export interface ExecuteHookResult {
  extensionId: string;
  pluginId: string;
  pluginVersion: string;
  hookName: PluginHookName;
  grantedCapabilities: PluginCapability[];
  executionMs: number;
  withinSla: boolean;
  transformedPayload: Record<string, unknown>;
  receiptHmac: string;
  event: CloudEventEnvelope<Record<string, unknown>>;
}

function findPrototypePollutionKey(value: unknown, depth = 0): string | null {
  if (depth > 8 || value === null || typeof value !== "object") {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPrototypePollutionKey(item, depth + 1);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return key;
    }
    const found = findPrototypePollutionKey(obj[key], depth + 1);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function parseCapabilities(raw: string): PluginCapability[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is PluginCapability => typeof item === "string") as PluginCapability[];
    }
    return [];
  } catch {
    return [];
  }
}

function toView(record: InstalledExtensionRecord): InstalledExtensionView {
  const payload = parseJsonObject(record.payload_json);
  const result = parseJsonObject(record.result_json);
  const capabilities = parseCapabilities(record.capabilities_json);
  const hookNameRaw = typeof payload.hookName === "string" ? payload.hookName : "onMessage";
  const hookName = (
    hookNameRaw === "onMessage" ||
    hookNameRaw === "onActuate" ||
    hookNameRaw === "onSchedule" ||
    hookNameRaw === "onAudit"
      ? hookNameRaw
      : "onMessage"
  ) as PluginHookName;
  const status = (
    record.status === "active" || record.status === "suspended" || record.status === "revoked"
      ? record.status
      : "active"
  ) as PluginStatus;
  const bundleSha256 = typeof payload.bundleSha256 === "string" ? payload.bundleSha256 : "";
  const manifestDigest = typeof result.manifestDigest === "string" ? result.manifestDigest : "";

  return {
    id: record.id,
    tenantId: record.tenant_id,
    idempotencyKey: record.idempotency_key,
    pluginId: record.plugin_id,
    pluginVersion: record.plugin_version,
    capabilities,
    hookName,
    bundleSha256,
    coldStartMs: record.cold_start_ms,
    status,
    version: record.version,
    degradedFallbackUsed: record.degraded_fallback_used === 1,
    manifestDigest,
    prevChecksum: record.prev_checksum,
    auditChecksum: record.audit_checksum,
    result,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}

function sanitizeTransformPayload(
  input: Record<string, unknown>,
  pluginId: string,
  hookName: PluginHookName,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const key of Object.keys(input).sort()) {
    const val = input[key];
    if (typeof val === "string") {
      output[key] = val.trim();
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      output[key] = val;
    } else {
      output[key] = canonicalJson(val);
    }
  }
  return {
    hookName,
    pluginId,
    sandboxed: true,
    output,
  };
}

export class SandboxedPluginService {
  private readonly db: DatabaseSync;
  private readonly repo: SandboxedPluginRepository;
  private readonly signingSecret: string;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  public readonly spanBuffer: OtelSpanRingBuffer;

  constructor(
    db: DatabaseSync,
    options?: {
      env?: Record<string, string | undefined>;
      rateLimitCapacity?: number;
      signingSecret?: string;
    },
  ) {
    this.db = db;
    this.repo = new SandboxedPluginRepository(db);
    this.signingSecret =
      options?.signingSecret ??
      getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", options?.env);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(3, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 30, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
  }

  public checkRateLimit(tenantId: string): { allowed: boolean; retryAfterSec: number } {
    return this.rateLimiter.consume(tenantId, 1);
  }

  public getHealth(tenantId: string): Record<string, unknown> {
    const sandboxEnabled = evaluateBatch7FeatureFlag("r15.f32.capability_sandbox");
    return {
      status: this.circuitBreaker.getState() === "open" ? "degraded" : "ok",
      featureId: F32_FEATURE_ID,
      contract: F32_CONTRACT,
      tenantId,
      sandboxEnabled,
      circuitState: this.circuitBreaker.getState(),
      coldStartSlaMs: COLD_START_SLA_MS,
      spanBufferSize: this.spanBuffer.size(),
    };
  }

  public installPlugin(
    tenantId: string,
    input: InstallPluginInput,
  ): ServiceOutcome<InstallPluginResult> {
    const started = performance.now();
    const limitCheck = this.checkRateLimit(tenantId);
    if (!limitCheck.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Rate limit exceeded for tenant.",
        retryAfterSec: limitCheck.retryAfterSec,
      };
    }

    const deduplicatedCapabilities = Array.from(new Set(input.capabilities)).sort() as PluginCapability[];
    const normalizedPayload = {
      schemaVersion: input.schemaVersion,
      pluginId: input.pluginId,
      pluginVersion: input.pluginVersion,
      capabilities: deduplicatedCapabilities,
      hookName: input.hookName,
      bundleSha256: input.bundleSha256.toLowerCase(),
      simulateSandboxDegraded: input.simulateSandboxDegraded === true,
    };
    const payloadJson = canonicalJson(normalizedPayload);
    const payloadHash = sha256Hex(payloadJson);

    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing !== null) {
      if (existing.payload_hash !== payloadHash) {
        this.spanBuffer.record({
          featureId: F32_FEATURE_ID,
          operation: "install_plugin_conflict",
          tenantId,
          status: "error",
          durationMs: performance.now() - started,
          attributes: { pluginId: input.pluginId },
        });
        return {
          ok: false,
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          error: "Idempotency key already used with a different payload.",
        };
      }
      const view = toView(existing);
      const event = buildCloudEvent(F32_EVENT_TYPE, `urn:kestrel:${F32_FEATURE_ID}`, tenantId, {
        action: "plugin.install.replay",
        extensionId: view.id,
        pluginId: view.pluginId,
        pluginVersion: view.pluginVersion,
      });
      this.spanBuffer.record({
        featureId: F32_FEATURE_ID,
        operation: "install_plugin_replay",
        tenantId,
        status: "ok",
        durationMs: performance.now() - started,
        attributes: { extensionId: view.id, replay: true },
      });
      return {
        ok: true,
        status: 200,
        data: { extension: view, idempotentReplay: true, event },
      };
    }

    const sandboxEnabled = evaluateBatch7FeatureFlag("r15.f32.capability_sandbox");
    let degradedFallbackUsed = false;
    let degradedEnvelope: Ses2ErrorEnvelope | undefined;

    if (input.simulateSandboxDegraded === true || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      degradedFallbackUsed = true;
      degradedEnvelope = buildSes2ErrorEnvelope(
        "CORE_F32",
        "Sandbox runtime degraded; plugin registered in strict fallback quarantine mode.",
        { retryable: true, degradedFallbackUsed: true },
      );
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const manifestDigest = hmacSha256Hex(
      this.signingSecret,
      `${tenantId}|${input.pluginId}|${input.pluginVersion}|${deduplicatedCapabilities.join(",")}|${input.bundleSha256.toLowerCase()}`,
    );
    const id = `ext_${randomUUID()}`;
    const now = new Date().toISOString();
    const status: PluginStatus = degradedFallbackUsed ? "suspended" : "active";
    const coldStartMs = Math.max(0.1, Number((performance.now() - started).toFixed(3)));
    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );
    const resultJson = canonicalJson({
      manifestDigest,
      sandboxEnabled,
      degradedFallbackUsed,
      isolationMode: degradedFallbackUsed ? "quarantine" : "capability-manifest-v1",
      coldStartSlaMs: COLD_START_SLA_MS,
      withinSla: coldStartMs < COLD_START_SLA_MS,
    });

    const inserted = this.repo.insert({
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      pluginId: input.pluginId,
      pluginVersion: input.pluginVersion,
      capabilitiesJson: JSON.stringify(deduplicatedCapabilities),
      coldStartMs,
      status,
      payloadJson,
      resultJson,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: now,
      updatedAt: now,
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F32_FEATURE_ID,
      operation: degradedFallbackUsed ? "plugin_install_degraded" : "plugin_install",
      units: 1,
      latencyMs: coldStartMs,
    });

    const view = toView(inserted);
    const event = buildCloudEvent(F32_EVENT_TYPE, `urn:kestrel:${F32_FEATURE_ID}`, tenantId, {
      action: degradedFallbackUsed ? "plugin.install.degraded" : "plugin.install",
      extensionId: view.id,
      pluginId: view.pluginId,
      pluginVersion: view.pluginVersion,
      capabilities: view.capabilities,
      status: view.status,
    });

    this.spanBuffer.record({
      featureId: F32_FEATURE_ID,
      operation: "install_plugin",
      tenantId,
      status: degradedFallbackUsed ? "degraded" : "ok",
      durationMs: coldStartMs,
      attributes: {
        extensionId: view.id,
        pluginId: view.pluginId,
        degraded: degradedFallbackUsed,
      },
    });

    return {
      ok: true,
      status: 201,
      data: {
        extension: view,
        idempotentReplay: false,
        event,
        degradedEnvelope,
      },
    };
  }

  public executeHook(
    tenantId: string,
    input: ExecuteHookInput,
  ): ServiceOutcome<ExecuteHookResult> {
    const started = performance.now();
    const limitCheck = this.checkRateLimit(tenantId);
    if (!limitCheck.allowed) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        error: "Rate limit exceeded for tenant.",
        retryAfterSec: limitCheck.retryAfterSec,
      };
    }

    const pollutedKey = findPrototypePollutionKey(input.inputPayload);
    if (pollutedKey !== null) {
      this.spanBuffer.record({
        featureId: F32_FEATURE_ID,
        operation: "execute_hook_rejected_pollution",
        tenantId,
        status: "error",
        durationMs: performance.now() - started,
        attributes: { extensionId: input.extensionId, forbiddenKey: pollutedKey },
      });
      return {
        ok: false,
        status: 400,
        code: "PROTOTYPE_POLLUTION_REJECTED",
        error: `Forbidden prototype key rejected: ${pollutedKey}`,
      };
    }

    const record = this.repo.findById(tenantId, input.extensionId);
    if (!record) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Installed extension not found for tenant.",
      };
    }

    const view = toView(record);
    if (view.status !== "active") {
      this.spanBuffer.record({
        featureId: F32_FEATURE_ID,
        operation: "execute_hook_denied_status",
        tenantId,
        status: "error",
        durationMs: performance.now() - started,
        attributes: { extensionId: view.id, status: view.status },
      });
      return {
        ok: false,
        status: 403,
        code: "CAPABILITY_DENIED",
        error: `Extension is ${view.status} and cannot execute hooks.`,
      };
    }

    const allowedSet = new Set<string>(view.capabilities);
    for (const cap of input.requestedCapabilities) {
      if (!allowedSet.has(cap)) {
        this.spanBuffer.record({
          featureId: F32_FEATURE_ID,
          operation: "execute_hook_denied_capability",
          tenantId,
          status: "error",
          durationMs: performance.now() - started,
          attributes: { extensionId: view.id, deniedCapability: cap },
        });
        return {
          ok: false,
          status: 403,
          code: "CAPABILITY_DENIED",
          error: `Requested capability '${cap}' is not declared in plugin manifest.`,
        };
      }
    }

    const transformedPayload = sanitizeTransformPayload(
      input.inputPayload,
      view.pluginId,
      view.hookName,
    );
    const executionMs = Math.max(0.05, Number((performance.now() - started).toFixed(3)));
    const withinSla = executionMs < COLD_START_SLA_MS;
    const receiptHmac = hmacSha256Hex(
      this.signingSecret,
      `${tenantId}|${view.id}|${view.pluginId}|${canonicalJson(input.requestedCapabilities)}|${canonicalJson(transformedPayload)}`,
    );

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F32_FEATURE_ID,
      operation: "hook_execute",
      units: 1,
      latencyMs: executionMs,
    });

    const event = buildCloudEvent(F32_EVENT_TYPE, `urn:kestrel:${F32_FEATURE_ID}`, tenantId, {
      action: "plugin.hook.executed",
      extensionId: view.id,
      pluginId: view.pluginId,
      hookName: view.hookName,
      executionMs,
      withinSla,
    });

    this.spanBuffer.record({
      featureId: F32_FEATURE_ID,
      operation: "execute_hook",
      tenantId,
      status: "ok",
      durationMs: executionMs,
      attributes: {
        extensionId: view.id,
        pluginId: view.pluginId,
        withinSla,
      },
    });

    return {
      ok: true,
      status: 200,
      data: {
        extensionId: view.id,
        pluginId: view.pluginId,
        pluginVersion: view.pluginVersion,
        hookName: view.hookName,
        grantedCapabilities: [...input.requestedCapabilities],
        executionMs,
        withinSla,
        transformedPayload,
        receiptHmac,
        event,
      },
    };
  }

  public listPlugins(tenantId: string, limit = 50): InstalledExtensionView[] {
    return this.repo.listByTenant(tenantId, limit).map((row) => toView(row));
  }

  public getPlugin(tenantId: string, id: string): InstalledExtensionView | null {
    const row = this.repo.findById(tenantId, id);
    return row ? toView(row) : null;
  }

  public updatePlugin(
    tenantId: string,
    id: string,
    input: UpdatePluginInput,
  ): ServiceOutcome<{ extension: InstalledExtensionView; event: CloudEventEnvelope<Record<string, unknown>> }> {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Installed extension not found for tenant.",
      };
    }

    if (existing.version !== input.expectedVersion) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: `Version mismatch: expected ${input.expectedVersion}, current is ${existing.version}.`,
      };
    }

    const updatedAt = new Date().toISOString();
    const auditChecksum = computeAuditChecksum(
      existing.prev_checksum,
      tenantId,
      existing.idempotency_key,
      existing.payload_hash,
      input.status,
    );
    const currentResult = parseJsonObject(existing.result_json);
    const nextResultJson = canonicalJson({
      manifestDigest: currentResult.manifestDigest ?? "",
      sandboxEnabled: currentResult.sandboxEnabled ?? true,
      degradedFallbackUsed: currentResult.degradedFallbackUsed ?? false,
      isolationMode: input.status === "active" ? "capability-manifest-v1" : "quarantine",
      coldStartSlaMs: COLD_START_SLA_MS,
      withinSla: currentResult.withinSla ?? true,
      lastStatusTransitionAt: updatedAt,
    });

    const updated = this.repo.updateWithOptimisticLock({
      id,
      tenantId,
      expectedVersion: input.expectedVersion,
      status: input.status,
      resultJson: nextResultJson,
      auditChecksum,
      updatedAt,
    });

    if (!updated) {
      return {
        ok: false,
        status: 409,
        code: "OPTIMISTIC_LOCK_CONFLICT",
        error: "Concurrent update detected.",
      };
    }

    const view = toView(updated);
    const event = buildCloudEvent(F32_EVENT_TYPE, `urn:kestrel:${F32_FEATURE_ID}`, tenantId, {
      action: "plugin.status.updated",
      extensionId: view.id,
      pluginId: view.pluginId,
      status: view.status,
      version: view.version,
    });

    return { ok: true, status: 200, data: { extension: view, event } };
  }

  public deletePlugin(tenantId: string, id: string): ServiceOutcome<{ deleted: true; id: string }> {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Installed extension not found for tenant.",
      };
    }
    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        error: "Installed extension not found for tenant.",
      };
    }
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F32_FEATURE_ID,
      operation: "plugin_uninstall",
      units: 1,
      latencyMs: 0.1,
    });
    return { ok: true, status: 200, data: { deleted: true, id } };
  }

  public verifyAuditChain(tenantId: string): AuditVerificationResult {
    const rows = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prev_checksum !== expectedPrev) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          expectedChecksum: expectedPrev,
          actualChecksum: row.prev_checksum,
        };
      }
      const computed = computeAuditChecksum(
        row.prev_checksum,
        row.tenant_id,
        row.idempotency_key,
        row.payload_hash,
        row.status,
      );
      if (row.audit_checksum !== computed) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtId: row.id,
          expectedChecksum: computed,
          actualChecksum: row.audit_checksum,
        };
      }
      expectedPrev = row.audit_checksum;
    }
    return { valid: true, checkedCount: rows.length };
  }
}
