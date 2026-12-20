export const F59_FEATURE_ID = "R15-F59";
export const F59_API_BASE = "/api/v2/advance_grok/sovereign-local-vlm-browser-appliance";
export const F59_ALIAS_BASE = "/api/v2/r15-f59";
export const F59_EVENT_TYPE = "com.advancegrok.r15.f59.sovereign_local_vlm";
export const F59_TABLE_NAME = "advance_grok_sovereign_local_vlm_f59";

export const F59_WEBARENA_SLA_TARGET = 0.82;
export const F59_LOW_VRAM_THRESHOLD_GB = 24;
export const F59_HIGH_VRAM_THRESHOLD_GB = 64;

export type F59ModelTier = "qwen-vl-72b-fp8" | "qwen-vl-32b-awq" | "qwen-vl-7b-int4";
export type F59InferenceBackend = "ollama" | "vllm";
export type F59RunStatus = "verified" | "completed" | "degraded" | "superseded";

export const VALID_MODEL_TIERS: readonly F59ModelTier[] = [
  "qwen-vl-72b-fp8",
  "qwen-vl-32b-awq",
  "qwen-vl-7b-int4",
];

export const VALID_INFERENCE_BACKENDS: readonly F59InferenceBackend[] = ["ollama", "vllm"];

export const VALID_RUN_STATUSES: readonly F59RunStatus[] = [
  "verified",
  "completed",
  "degraded",
  "superseded",
];

export interface SovereignVlmRunInput {
  applianceId: string;
  inferenceEndpoint: string;
  backend: F59InferenceBackend;
  availableVramGb: number;
  taskPrompt: string;
  targetUrl: string;
  requestedModelTier?: F59ModelTier;
  webArenaScore?: number;
  firecrackerKernelSha256?: string;
  ociImageDigest?: string;
  metadata?: Record<string, unknown>;
}

export interface SovereignVlmUpdateInput {
  expectedVersion: number;
  status?: F59RunStatus;
  webArenaScore?: number;
  taskPrompt?: string;
}

export interface SovereignVlmReceiptVerifyInput {
  id: string;
  receiptHmac: string;
}

export interface VlmTierSelection {
  modelTier: F59ModelTier;
  requestedModelTier: F59ModelTier;
  degradedFallbackUsed: boolean;
  downgradeReason: string | null;
}

export interface SovereignVlmAttestation {
  applianceId: string;
  backend: F59InferenceBackend;
  modelTier: F59ModelTier;
  airGappedVerified: boolean;
  egressBlockedCount: number;
  ociImageDigest: string;
  firecrackerKernelSha256: string;
  runtimeAttestationDigest: string;
  attestedAt: string;
}

export interface SovereignVlmResult {
  inferenceEndpoint: string;
  backend: F59InferenceBackend;
  modelTier: F59ModelTier;
  requestedModelTier: F59ModelTier;
  availableVramGb: number;
  airGappedVerified: boolean;
  webArenaScore: number;
  webArenaSlaTarget: number;
  webArenaSlaMet: boolean;
  degradedFallbackUsed: boolean;
  downgradeReason: string | null;
  attestation: SovereignVlmAttestation;
  executedSteps: number;
  actionSummary: string;
}

export interface SovereignVlmRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  appliance_id: string;
  model_tier: string;
  air_gapped_verified: number;
  webarena_score: number;
  vlm_receipt_hmac: string;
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

export interface AirGapCheckResult {
  allowed: boolean;
  reason: string;
  normalizedEndpoint: string;
}

export type ValidationOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isModelTier(value: unknown): value is F59ModelTier {
  return typeof value === "string" && (VALID_MODEL_TIERS as readonly string[]).includes(value);
}

function isInferenceBackend(value: unknown): value is F59InferenceBackend {
  return (
    typeof value === "string" && (VALID_INFERENCE_BACKENDS as readonly string[]).includes(value)
  );
}

function isRunStatus(value: unknown): value is F59RunStatus {
  return typeof value === "string" && (VALID_RUN_STATUSES as readonly string[]).includes(value);
}

/**
 * Enforces 100% air-gapped inference endpoints.
 * Allowed: unix:// sockets, localhost, 127.0.0.1, [::1], *.local, *.internal.
 */
export function isAllowedLocalInferenceEndpoint(endpoint: string): AirGapCheckResult {
  const trimmed = endpoint.trim();
  if (trimmed.length === 0) {
    return {
      allowed: false,
      reason: "Inference endpoint must not be empty.",
      normalizedEndpoint: "",
    };
  }

  if (trimmed.startsWith("unix://")) {
    const socketPath = trimmed.slice("unix://".length);
    if (!socketPath.startsWith("/") || socketPath.includes("..")) {
      return {
        allowed: false,
        reason: "Unix socket inference endpoint must use an absolute path without traversal.",
        normalizedEndpoint: trimmed,
      };
    }
    return {
      allowed: true,
      reason: "Verified local Unix domain socket inference endpoint.",
      normalizedEndpoint: trimmed,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      allowed: false,
      reason: "Inference endpoint is not a valid URL or unix:// socket path.",
      normalizedEndpoint: trimmed,
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      allowed: false,
      reason: `Disallowed protocol "${parsed.protocol}" for air-gapped inference endpoint.`,
      normalizedEndpoint: trimmed,
    };
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return {
      allowed: false,
      reason: "Embedded credentials in inference endpoint URL are forbidden.",
      normalizedEndpoint: trimmed,
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const isLocalHost =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal");

  if (!isLocalHost) {
    return {
      allowed: false,
      reason: `External inference egress to "${hostname}" is forbidden in air-gapped appliance mode.`,
      normalizedEndpoint: parsed.toString(),
    };
  }

  return {
    allowed: true,
    reason: `Verified air-gapped local endpoint host "${hostname}".`,
    normalizedEndpoint: parsed.toString(),
  };
}

/**
 * VRAM-aware model tier selector.
 * Downgrades automatically to qwen-vl-7b-int4 when availableVramGb < 24.
 */
export function selectModelTierByVram(
  availableVramGb: number,
  requestedTier?: F59ModelTier,
): VlmTierSelection {
  const defaultTier: F59ModelTier =
    availableVramGb >= F59_HIGH_VRAM_THRESHOLD_GB
      ? "qwen-vl-72b-fp8"
      : availableVramGb >= F59_LOW_VRAM_THRESHOLD_GB
        ? "qwen-vl-32b-awq"
        : "qwen-vl-7b-int4";

  const requested: F59ModelTier = requestedTier ?? defaultTier;

  if (availableVramGb < F59_LOW_VRAM_THRESHOLD_GB) {
    const downgraded = requested !== "qwen-vl-7b-int4" || availableVramGb < F59_LOW_VRAM_THRESHOLD_GB;
    return {
      modelTier: "qwen-vl-7b-int4",
      requestedModelTier: requested,
      degradedFallbackUsed: downgraded,
      downgradeReason: `Available VRAM (${availableVramGb} GB) is below ${F59_LOW_VRAM_THRESHOLD_GB} GB threshold; selected qwen-vl-7b-int4 fallback.`,
    };
  }

  if (availableVramGb < F59_HIGH_VRAM_THRESHOLD_GB && requested === "qwen-vl-72b-fp8") {
    return {
      modelTier: "qwen-vl-32b-awq",
      requestedModelTier: requested,
      degradedFallbackUsed: true,
      downgradeReason: `Available VRAM (${availableVramGb} GB) is below ${F59_HIGH_VRAM_THRESHOLD_GB} GB required for qwen-vl-72b-fp8; downgraded to qwen-vl-32b-awq.`,
    };
  }

  return {
    modelTier: requested,
    requestedModelTier: requested,
    degradedFallbackUsed: false,
    downgradeReason: null,
  };
}

export function validateSovereignVlmRunInput(
  raw: unknown,
): ValidationOutcome<SovereignVlmRunInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, code: "INVALID_INPUT", message: "Request body must be a JSON object." };
  }

  const applianceId = typeof raw.applianceId === "string" ? raw.applianceId.trim() : "";
  if (applianceId.length < 2 || applianceId.length > 128) {
    return {
      ok: false,
      code: "INVALID_APPLIANCE_ID",
      message: "applianceId must be a string between 2 and 128 characters.",
    };
  }

  const inferenceEndpoint =
    typeof raw.inferenceEndpoint === "string" ? raw.inferenceEndpoint.trim() : "";
  if (inferenceEndpoint.length === 0) {
    return {
      ok: false,
      code: "INVALID_INFERENCE_ENDPOINT",
      message: "inferenceEndpoint is required.",
    };
  }

  const backendRaw = raw.backend === undefined ? "vllm" : raw.backend;
  if (!isInferenceBackend(backendRaw)) {
    return {
      ok: false,
      code: "INVALID_BACKEND",
      message: "backend must be either \"ollama\" or \"vllm\".",
    };
  }

  const availableVramGb = raw.availableVramGb;
  if (
    typeof availableVramGb !== "number" ||
    !Number.isFinite(availableVramGb) ||
    availableVramGb <= 0 ||
    availableVramGb > 2048
  ) {
    return {
      ok: false,
      code: "INVALID_VRAM",
      message: "availableVramGb must be a finite number between 0 and 2048.",
    };
  }

  const taskPrompt = typeof raw.taskPrompt === "string" ? raw.taskPrompt.trim() : "";
  if (taskPrompt.length < 3 || taskPrompt.length > 4000) {
    return {
      ok: false,
      code: "INVALID_TASK_PROMPT",
      message: "taskPrompt must be a string between 3 and 4000 characters.",
    };
  }

  const targetUrl = typeof raw.targetUrl === "string" ? raw.targetUrl.trim() : "";
  if (targetUrl.length === 0) {
    return {
      ok: false,
      code: "INVALID_TARGET_URL",
      message: "targetUrl is required.",
    };
  }

  const value: SovereignVlmRunInput = {
    applianceId,
    inferenceEndpoint,
    backend: backendRaw,
    availableVramGb,
    taskPrompt,
    targetUrl,
  };

  if (raw.requestedModelTier !== undefined) {
    if (!isModelTier(raw.requestedModelTier)) {
      return {
        ok: false,
        code: "INVALID_MODEL_TIER",
        message: "requestedModelTier must be qwen-vl-72b-fp8, qwen-vl-32b-awq, or qwen-vl-7b-int4.",
      };
    }
    value.requestedModelTier = raw.requestedModelTier;
  }

  if (raw.webArenaScore !== undefined) {
    if (
      typeof raw.webArenaScore !== "number" ||
      !Number.isFinite(raw.webArenaScore) ||
      raw.webArenaScore < 0 ||
      raw.webArenaScore > 1
    ) {
      return {
        ok: false,
        code: "INVALID_WEBARENA_SCORE",
        message: "webArenaScore must be a finite number between 0 and 1.",
      };
    }
    value.webArenaScore = raw.webArenaScore;
  }

  if (raw.firecrackerKernelSha256 !== undefined) {
    if (typeof raw.firecrackerKernelSha256 !== "string" || raw.firecrackerKernelSha256.trim().length === 0) {
      return {
        ok: false,
        code: "INVALID_KERNEL_DIGEST",
        message: "firecrackerKernelSha256 must be a non-empty string.",
      };
    }
    value.firecrackerKernelSha256 = raw.firecrackerKernelSha256.trim();
  }

  if (raw.ociImageDigest !== undefined) {
    if (typeof raw.ociImageDigest !== "string" || raw.ociImageDigest.trim().length === 0) {
      return {
        ok: false,
        code: "INVALID_OCI_DIGEST",
        message: "ociImageDigest must be a non-empty string.",
      };
    }
    value.ociImageDigest = raw.ociImageDigest.trim();
  }

  if (raw.metadata !== undefined) {
    if (!isPlainObject(raw.metadata)) {
      return {
        ok: false,
        code: "INVALID_METADATA",
        message: "metadata must be a JSON object.",
      };
    }
    value.metadata = raw.metadata;
  }

  return { ok: true, value };
}

export function validateSovereignVlmUpdateInput(
  raw: unknown,
): ValidationOutcome<SovereignVlmUpdateInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, code: "INVALID_INPUT", message: "Request body must be a JSON object." };
  }

  const expectedVersion = raw.expectedVersion;
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return {
      ok: false,
      code: "INVALID_EXPECTED_VERSION",
      message: "expectedVersion must be a positive integer.",
    };
  }

  const value: SovereignVlmUpdateInput = { expectedVersion };

  if (raw.status !== undefined) {
    if (!isRunStatus(raw.status)) {
      return {
        ok: false,
        code: "INVALID_STATUS",
        message: "status must be verified, completed, degraded, or superseded.",
      };
    }
    value.status = raw.status;
  }

  if (raw.webArenaScore !== undefined) {
    if (
      typeof raw.webArenaScore !== "number" ||
      !Number.isFinite(raw.webArenaScore) ||
      raw.webArenaScore < 0 ||
      raw.webArenaScore > 1
    ) {
      return {
        ok: false,
        code: "INVALID_WEBARENA_SCORE",
        message: "webArenaScore must be a finite number between 0 and 1.",
      };
    }
    value.webArenaScore = raw.webArenaScore;
  }

  if (raw.taskPrompt !== undefined) {
    if (typeof raw.taskPrompt !== "string" || raw.taskPrompt.trim().length < 3) {
      return {
        ok: false,
        code: "INVALID_TASK_PROMPT",
        message: "taskPrompt must be at least 3 characters.",
      };
    }
    value.taskPrompt = raw.taskPrompt.trim();
  }

  return { ok: true, value };
}

export function validateReceiptVerifyInput(
  raw: unknown,
): ValidationOutcome<SovereignVlmReceiptVerifyInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, code: "INVALID_INPUT", message: "Request body must be a JSON object." };
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (id.length === 0) {
    return { ok: false, code: "INVALID_ID", message: "id is required." };
  }

  const hmacRaw =
    typeof raw.receiptHmac === "string"
      ? raw.receiptHmac
      : typeof raw.vlmReceiptHmac === "string"
        ? raw.vlmReceiptHmac
        : "";
  const receiptHmac = hmacRaw.trim();
  if (receiptHmac.length === 0) {
    return {
      ok: false,
      code: "INVALID_RECEIPT_HMAC",
      message: "receiptHmac (or vlmReceiptHmac) is required.",
    };
  }

  return { ok: true, value: { id, receiptHmac } };
}
