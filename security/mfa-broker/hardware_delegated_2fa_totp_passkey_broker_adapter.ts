import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
} from "node:crypto";
import type {
  BrokerExecutionResult,
  BrokerStatus,
  HardwareMfaBrokerRequest,
  MfaMethod,
} from "./hardware_delegated_2fa_totp_passkey_broker_schema.ts";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function decodeBase32(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, "");
  if (cleaned.length === 0) {
    throw new Error("Empty Base32 secret");
  }
  let bits = 0;
  let value = 0;
  const output: number[] = [];

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned.charAt(i);
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error(`Invalid Base32 character: ${ch}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

export interface TotpGenerationOutput {
  code: string;
  counter: number;
  stepSeconds: number;
  windowExpiresAt: string;
}

export function generateRfc6238Totp(
  seedBase32: string,
  timestampSeconds?: number,
  stepSeconds = 30,
  digits = 6,
): TotpGenerationOutput {
  const key = decodeBase32(seedBase32);
  const nowSec = timestampSeconds !== undefined ? Math.floor(timestampSeconds) : Math.floor(Date.now() / 1000);
  const counter = Math.floor(nowSec / stepSeconds);

  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter), 0);

  const digest = createHmac("sha1", key).update(counterBuf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  const mod = 10 ** digits;
  const code = String(binary % mod).padStart(digits, "0");
  const windowExpiresAt = new Date((counter + 1) * stepSeconds * 1000).toISOString();

  return {
    code,
    counter,
    stepSeconds,
    windowExpiresAt,
  };
}

function deriveAes256Key(signingSecret: string, tenantId: string): Buffer {
  return createHash("sha256")
    .update("r15-f58:aes-256-gcm:v1:")
    .update(signingSecret)
    .update(":")
    .update(tenantId)
    .digest();
}

export function encryptTotpSeedAes256Gcm(
  rawSeed: string,
  signingSecret: string,
  tenantId: string,
): string {
  const key = deriveAes256Key(signingSecret, tenantId);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(tenantId, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(rawSeed, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, ciphertext]).toString("base64");
}

export function decryptTotpSeedAes256Gcm(
  seedCiphertextB64: string,
  signingSecret: string,
  tenantId: string,
): string {
  const packed = Buffer.from(seedCiphertextB64, "base64");
  if (packed.length < 29) {
    throw new Error("Invalid AES-256-GCM ciphertext envelope");
  }
  const iv = packed.subarray(0, 12);
  const authTag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);
  const key = deriveAes256Key(signingSecret, tenantId);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(tenantId, "utf8"));
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}

export function createWebAuthnEd25519Assertion(input: {
  rpId: string;
  origin: string;
  challengeBase64Url: string;
  signCount: number;
}): NonNullable<BrokerExecutionResult["webauthnAssertion"]> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rpIdHash = createHash("sha256").update(input.rpId, "utf8").digest();
  // Flags: UP (0x01) | UV (0x04) = 0x05
  const flags = Buffer.from([0x05]);
  const signCountBuf = Buffer.alloc(4);
  signCountBuf.writeUInt32BE(input.signCount, 0);
  const authenticatorData = Buffer.concat([rpIdHash, flags, signCountBuf]);

  const clientDataObj = {
    type: "webauthn.get",
    challenge: input.challengeBase64Url,
    origin: input.origin,
    crossOrigin: false,
  };
  const clientDataJson = Buffer.from(JSON.stringify(clientDataObj), "utf8");
  const clientDataHash = createHash("sha256").update(clientDataJson).digest();

  const signatureInput = Buffer.concat([authenticatorData, clientDataHash]);
  const signature = sign(null, signatureInput, privateKey);
  const publicKeySpkiPem = publicKey.export({ type: "spki", format: "pem" }).toString();

  return {
    rpId: input.rpId,
    origin: input.origin,
    challengeBase64Url: input.challengeBase64Url,
    authenticatorDataBase64Url: authenticatorData.toString("base64url"),
    clientDataJsonBase64Url: clientDataJson.toString("base64url"),
    signatureBase64Url: signature.toString("base64url"),
    publicKeySpkiPem,
    signCount: input.signCount,
    algorithm: "Ed25519",
  };
}

export function computeMfaReceiptHmac(
  signingSecret: string,
  input: {
    tenantId: string;
    recordId: string;
    accountRef: string;
    mfaMethod: MfaMethod;
    status: BrokerStatus;
    version: number;
    auditChecksum: string;
  },
): string {
  const canonical = [
    "R15-F58",
    input.tenantId,
    input.recordId,
    input.accountRef,
    input.mfaMethod,
    input.status,
    String(input.version),
    input.auditChecksum,
  ].join("|");
  return createHmac("sha256", signingSecret).update(canonical, "utf8").digest("hex");
}

export function verifyHmacHexConstantTime(expectedHex: string, providedHex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(expectedHex) || !/^[0-9a-f]+$/i.test(providedHex)) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "hex");
  const providedBuf = Buffer.from(providedHex.toLowerCase(), "hex");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

export function computePayloadHash(payload: Record<string, unknown>): string {
  const sorted = stableStringify(payload);
  return createHash("sha256").update(sorted, "utf8").digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`);
  return `{${pairs.join(",")}}`;
}

export function buildSanitizedPayload(request: HardwareMfaBrokerRequest): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {
    accountRef: request.accountRef,
    mfaMethod: request.mfaMethod,
  };
  if (request.totpStepSeconds !== undefined) {
    sanitized["totpStepSeconds"] = request.totpStepSeconds;
  }
  if (request.totpTimestampSeconds !== undefined) {
    sanitized["totpTimestampSeconds"] = request.totpTimestampSeconds;
  }
  if (request.rpId !== undefined) {
    sanitized["rpId"] = request.rpId;
  }
  if (request.origin !== undefined) {
    sanitized["origin"] = request.origin;
  }
  if (request.challengeBase64Url !== undefined) {
    sanitized["challengeBase64Url"] = request.challengeBase64Url;
  }
  if (request.signCount !== undefined) {
    sanitized["signCount"] = request.signCount;
  }
  if (request.metadata !== undefined) {
    sanitized["metadata"] = request.metadata;
  }
  if (request.mfaMethod === "totp") {
    sanitized["seedStoredEncrypted"] = true;
    sanitized["seedCipher"] = "aes-256-gcm";
  }
  return sanitized;
}

export interface BrokerAdapterExecutionOutput {
  status: BrokerStatus;
  hitlHandoffRequired: boolean;
  seedCiphertextB64: string;
  result: BrokerExecutionResult;
}

export function executeHardwareMfaBroker(
  tenantId: string,
  request: HardwareMfaBrokerRequest,
  signingSecret: string,
  recordedAtIso: string,
): BrokerAdapterExecutionOutput {
  if (request.mfaMethod === "sms" || request.mfaMethod === "push") {
    return {
      status: "hitl_f46_handoff",
      hitlHandoffRequired: true,
      seedCiphertextB64: "",
      result: {
        mfaMethod: request.mfaMethod,
        hitlHandoffRequired: true,
        handoffTarget: "R15-F46",
        auditEvent: {
          action: "mfa_hitl_handoff_queued",
          accountRef: request.accountRef,
          mfaMethod: request.mfaMethod,
          secretMaterialStored: "none_hitl_handoff",
          recordedAt: recordedAtIso,
        },
      },
    };
  }

  if (request.mfaMethod === "totp") {
    const rawSeed = request.totpSeedBase32 ?? "";
    const seedCiphertextB64 = encryptTotpSeedAes256Gcm(rawSeed, signingSecret, tenantId);
    const decryptedSeed = decryptTotpSeedAes256Gcm(seedCiphertextB64, signingSecret, tenantId);
    const totp = generateRfc6238Totp(
      decryptedSeed,
      request.totpTimestampSeconds,
      request.totpStepSeconds ?? 30,
      6,
    );
    return {
      status: "issued",
      hitlHandoffRequired: false,
      seedCiphertextB64,
      result: {
        mfaMethod: "totp",
        hitlHandoffRequired: false,
        totpCode: totp.code,
        totpCounter: totp.counter,
        totpStepSeconds: totp.stepSeconds,
        totpWindowExpiresAt: totp.windowExpiresAt,
        auditEvent: {
          action: "totp_code_issued",
          accountRef: request.accountRef,
          mfaMethod: "totp",
          secretMaterialStored: "encrypted_aes_256_gcm",
          recordedAt: recordedAtIso,
        },
      },
    };
  }

  const challenge = request.challengeBase64Url ?? randomBytes(32).toString("base64url");
  const rpId = request.rpId ?? "auth.advancegrok.internal";
  const origin = request.origin ?? `https://${rpId}`;
  const signCount = request.signCount ?? 1;
  const assertion = createWebAuthnEd25519Assertion({
    rpId,
    origin,
    challengeBase64Url: challenge,
    signCount,
  });

  return {
    status: "issued",
    hitlHandoffRequired: false,
    seedCiphertextB64: "",
    result: {
      mfaMethod: request.mfaMethod,
      hitlHandoffRequired: false,
      webauthnAssertion: assertion,
      auditEvent: {
        action: "webauthn_assertion_signed",
        accountRef: request.accountRef,
        mfaMethod: request.mfaMethod,
        secretMaterialStored: "ephemeral_ed25519_public_only",
        recordedAt: recordedAtIso,
      },
    },
  };
}
