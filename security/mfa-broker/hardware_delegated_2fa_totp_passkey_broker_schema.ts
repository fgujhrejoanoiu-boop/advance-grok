export const F58_API_BASE = "/api/v2/advance_grok/hardware-delegated-2fa-totp-passkey-broker";
export const F58_ALIAS_BASE = "/api/v2/r15-f58";
export const F58_FEATURE_ID = "R15-F58";
export const F58_EVENT_TYPE = "com.advancegrok.r15.f58.hardware_mfa_broker";
export const F58_TABLE_NAME = "advance_grok_hardware_mfa_brokers_f58";

export type MfaMethod = "totp" | "webauthn" | "passkey" | "sms" | "push";

export type BrokerStatus =
  | "issued"
  | "hitl_f46_handoff"
  | "revoked"
  | "failed";

export interface HardwareMfaBrokerRequest {
  idempotencyKey: string;
  accountRef: string;
  mfaMethod: MfaMethod;
  totpSeedBase32?: string;
  totpStepSeconds?: number;
  totpTimestampSeconds?: number;
  rpId?: string;
  origin?: string;
  challengeBase64Url?: string;
  signCount?: number;
  metadata?: Record<string, string | number | boolean>;
}

export interface HardwareMfaBrokerPatchRequest {
  expectedVersion: number;
  status?: BrokerStatus;
  accountRef?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface ReceiptVerifyRequest {
  recordId: string;
  receiptHmac: string;
}

export interface BrokerExecutionResult {
  mfaMethod: MfaMethod;
  hitlHandoffRequired: boolean;
  handoffTarget?: "R15-F46";
  totpCode?: string;
  totpCounter?: number;
  totpStepSeconds?: number;
  totpWindowExpiresAt?: string;
  webauthnAssertion?: {
    rpId: string;
    origin: string;
    challengeBase64Url: string;
    authenticatorDataBase64Url: string;
    clientDataJsonBase64Url: string;
    signatureBase64Url: string;
    publicKeySpkiPem: string;
    signCount: number;
    algorithm: "Ed25519";
  };
  auditEvent: {
    action: string;
    accountRef: string;
    mfaMethod: MfaMethod;
    secretMaterialStored: "encrypted_aes_256_gcm" | "none_hitl_handoff" | "ephemeral_ed25519_public_only";
    recordedAt: string;
  };
}

export interface HardwareMfaBrokerRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  accountRef: string;
  mfaMethod: MfaMethod;
  seedCiphertextB64: string;
  hitlHandoffRequired: boolean;
  mfaReceiptHmac: string;
  status: BrokerStatus;
  version: number;
  payload: Record<string, unknown>;
  result: BrokerExecutionResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HardwareMfaBrokerRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  account_ref: string;
  mfa_method: string;
  seed_ciphertext_b64: string;
  hitl_handoff_required: number;
  mfa_receipt_hmac: string;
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

export interface AuditVerificationResult {
  tenantId: string;
  valid: boolean;
  checkedCount: number;
  brokenAtId?: string;
  reason?: string;
}

export interface ReceiptVerificationResult {
  valid: boolean;
  recordId: string;
  tenantId: string;
  verifiedAt: string;
}

const VALID_MFA_METHODS: ReadonlySet<string> = new Set([
  "totp",
  "webauthn",
  "passkey",
  "sms",
  "push",
]);

const VALID_STATUSES: ReadonlySet<string> = new Set([
  "issued",
  "hitl_f46_handoff",
  "revoked",
  "failed",
]);

export function isMfaMethod(value: unknown): value is MfaMethod {
  return typeof value === "string" && VALID_MFA_METHODS.has(value);
}

export function isBrokerStatus(value: unknown): value is BrokerStatus {
  return typeof value === "string" && VALID_STATUSES.has(value);
}

export interface ValidationOutcome<T> {
  ok: true;
  value: T;
}

export interface ValidationFailure {
  ok: false;
  error: string;
}

export function validateCreateRequest(
  raw: unknown,
): ValidationOutcome<HardwareMfaBrokerRequest> | ValidationFailure {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  const idempotencyKey = obj["idempotencyKey"];
  const accountRef = obj["accountRef"];
  const mfaMethod = obj["mfaMethod"];

  if (typeof idempotencyKey !== "string" || idempotencyKey.trim().length < 3 || idempotencyKey.trim().length > 128) {
    return { ok: false, error: "idempotencyKey must be a string between 3 and 128 characters" };
  }
  if (typeof accountRef !== "string" || accountRef.trim().length < 2 || accountRef.trim().length > 256) {
    return { ok: false, error: "accountRef must be a string between 2 and 256 characters" };
  }
  if (!isMfaMethod(mfaMethod)) {
    return { ok: false, error: "mfaMethod must be one of: totp, webauthn, passkey, sms, push" };
  }

  const result: HardwareMfaBrokerRequest = {
    idempotencyKey: idempotencyKey.trim(),
    accountRef: accountRef.trim(),
    mfaMethod,
  };

  if (mfaMethod === "totp") {
    const seed = obj["totpSeedBase32"];
    if (typeof seed !== "string" || seed.replace(/\s+/g, "").length < 8) {
      return { ok: false, error: "totpSeedBase32 must be a base32 string of at least 8 characters for totp" };
    }
    result.totpSeedBase32 = seed.trim();
    if (obj["totpStepSeconds"] !== undefined) {
      const step = obj["totpStepSeconds"];
      if (typeof step !== "number" || !Number.isInteger(step) || step < 15 || step > 120) {
        return { ok: false, error: "totpStepSeconds must be an integer between 15 and 120" };
      }
      result.totpStepSeconds = step;
    }
    if (obj["totpTimestampSeconds"] !== undefined) {
      const ts = obj["totpTimestampSeconds"];
      if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0) {
        return { ok: false, error: "totpTimestampSeconds must be a non-negative number" };
      }
      result.totpTimestampSeconds = Math.floor(ts);
    }
  }

  if (mfaMethod === "webauthn" || mfaMethod === "passkey") {
    const rpId = obj["rpId"];
    const origin = obj["origin"];
    const challenge = obj["challengeBase64Url"];
    if (rpId !== undefined && (typeof rpId !== "string" || rpId.trim().length < 2)) {
      return { ok: false, error: "rpId must be a non-empty string" };
    }
    if (origin !== undefined && (typeof origin !== "string" || origin.trim().length < 4)) {
      return { ok: false, error: "origin must be a non-empty string" };
    }
    if (challenge !== undefined && (typeof challenge !== "string" || challenge.trim().length < 8)) {
      return { ok: false, error: "challengeBase64Url must be a string of at least 8 characters" };
    }
    if (typeof rpId === "string") {
      result.rpId = rpId.trim();
    }
    if (typeof origin === "string") {
      result.origin = origin.trim();
    }
    if (typeof challenge === "string") {
      result.challengeBase64Url = challenge.trim();
    }
    if (obj["signCount"] !== undefined) {
      const sc = obj["signCount"];
      if (typeof sc !== "number" || !Number.isInteger(sc) || sc < 0) {
        return { ok: false, error: "signCount must be a non-negative integer" };
      }
      result.signCount = sc;
    }
  }

  if (obj["metadata"] !== undefined) {
    const meta = obj["metadata"];
    if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
      return { ok: false, error: "metadata must be a plain object" };
    }
    const cleanMeta: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(meta as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (lower.includes("seed") || lower.includes("privatekey") || lower.includes("private_key") || lower.includes("secret")) {
        return { ok: false, error: `Forbidden sensitive key in metadata: ${k}` };
      }
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        cleanMeta[k] = v;
      }
    }
    result.metadata = cleanMeta;
  }

  return { ok: true, value: result };
}

export function validatePatchRequest(
  raw: unknown,
): ValidationOutcome<HardwareMfaBrokerPatchRequest> | ValidationFailure {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  const expectedVersion = obj["expectedVersion"];
  if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    return { ok: false, error: "expectedVersion must be a positive integer" };
  }
  const patch: HardwareMfaBrokerPatchRequest = { expectedVersion };

  if (obj["status"] !== undefined) {
    if (!isBrokerStatus(obj["status"])) {
      return { ok: false, error: "status must be one of: issued, hitl_f46_handoff, revoked, failed" };
    }
    patch.status = obj["status"];
  }
  if (obj["accountRef"] !== undefined) {
    if (typeof obj["accountRef"] !== "string" || obj["accountRef"].trim().length < 2) {
      return { ok: false, error: "accountRef must be a non-empty string" };
    }
    patch.accountRef = obj["accountRef"].trim();
  }
  if (obj["metadata"] !== undefined) {
    const meta = obj["metadata"];
    if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
      return { ok: false, error: "metadata must be a plain object" };
    }
    const cleanMeta: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(meta as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (lower.includes("seed") || lower.includes("privatekey") || lower.includes("private_key") || lower.includes("secret")) {
        return { ok: false, error: `Forbidden sensitive key in metadata: ${k}` };
      }
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        cleanMeta[k] = v;
      }
    }
    patch.metadata = cleanMeta;
  }

  return { ok: true, value: patch };
}

export function validateReceiptVerifyRequest(
  raw: unknown,
): ValidationOutcome<ReceiptVerifyRequest> | ValidationFailure {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  const recordId = obj["recordId"];
  const receiptHmac = obj["receiptHmac"];
  if (typeof recordId !== "string" || recordId.trim().length < 1) {
    return { ok: false, error: "recordId is required" };
  }
  if (typeof receiptHmac !== "string" || receiptHmac.trim().length < 16) {
    return { ok: false, error: "receiptHmac is required" };
  }
  return {
    ok: true,
    value: {
      recordId: recordId.trim(),
      receiptHmac: receiptHmac.trim(),
    },
  };
}
