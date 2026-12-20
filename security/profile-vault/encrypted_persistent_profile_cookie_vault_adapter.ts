import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  buildCloudEvent,
  canonicalJson,
  hmacSha256Hex,
  sha256Hex,
  verifyHmacSha256Hex,
} from "../../server/prod/batch11-runtime.ts";
import {
  F52_API_BASE,
  F52_EVENT_TYPE,
  F52_FEATURE_ID,
  F52_HYDRATE_SLA_MS,
  type CookieEntry,
  type DecryptedVaultSecretPayload,
  type EncryptedCookieEnvelope,
  type ProfileVaultResultData,
  type ProfileVaultStatus,
  type ScrubbedCookieMetadata,
  type ScrubbedProfileVaultPayload,
} from "./encrypted_persistent_profile_cookie_vault_schema.ts";

const SENSITIVE_KEY_PATTERN = /(cookie|token|secret|password|auth|session|bearer|credential|key)/i;

export function deriveTenantKmsKey(
  signingSecret: string,
  tenantId: string,
  kmsKeyId: string,
): Buffer {
  return createHmac("sha256", signingSecret)
    .update(`${tenantId}:${kmsKeyId}`, "utf8")
    .digest();
}

export function buildVaultAad(tenantId: string, kmsKeyId: string): Buffer {
  return Buffer.from(`${tenantId}|${kmsKeyId}|${F52_FEATURE_ID}`, "utf8");
}

export function encryptProfileVaultPayload(
  signingSecret: string,
  tenantId: string,
  kmsKeyId: string,
  plaintextPayload: DecryptedVaultSecretPayload,
): { vaultCiphertextB64: string; envelope: EncryptedCookieEnvelope } {
  const key = deriveTenantKmsKey(signingSecret, tenantId, kmsKeyId);
  const iv = randomBytes(12);
  const aad = buildVaultAad(tenantId, kmsKeyId);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const serialized = JSON.stringify(plaintextPayload);
  const encrypted = Buffer.concat([cipher.update(serialized, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope: EncryptedCookieEnvelope = {
    version: "aes-256-gcm.v1",
    kmsKeyId,
    ivB64: iv.toString("base64"),
    tagB64: tag.toString("base64"),
    ciphertextB64: encrypted.toString("base64"),
    keyFingerprint: sha256Hex(key).slice(0, 16),
    aadHash: sha256Hex(aad).slice(0, 16),
  };
  const vaultCiphertextB64 = Buffer.from(JSON.stringify(envelope), "utf8").toString("base64");
  return { vaultCiphertextB64, envelope };
}

export function decryptProfileVaultPayload(
  signingSecret: string,
  tenantId: string,
  kmsKeyId: string,
  vaultCiphertextB64: string,
): DecryptedVaultSecretPayload {
  const rawEnvelope = Buffer.from(vaultCiphertextB64, "base64").toString("utf8");
  const envelope = JSON.parse(rawEnvelope) as EncryptedCookieEnvelope;
  if (envelope.version !== "aes-256-gcm.v1") {
    throw new Error(`Unsupported vault envelope version: ${String(envelope.version)}`);
  }
  const key = deriveTenantKmsKey(signingSecret, tenantId, kmsKeyId);
  const aad = buildVaultAad(tenantId, kmsKeyId);
  const iv = Buffer.from(envelope.ivB64, "base64");
  const tag = Buffer.from(envelope.tagB64, "base64");
  const ciphertext = Buffer.from(envelope.ciphertextB64, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString("utf8")) as DecryptedVaultSecretPayload;
}

export function detectStaleCookies(
  cookies: readonly CookieEntry[],
  staleAfterSeconds: number,
  nowMs: number,
): { staleCookieNames: string[]; reauthHookTriggered: boolean } {
  const maxAgeMs = staleAfterSeconds * 1000;
  const staleCookieNames: string[] = [];
  for (const cookie of cookies) {
    let isStale = false;
    if (cookie.expiresAt) {
      const expiresMs = Date.parse(cookie.expiresAt);
      if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
        isStale = true;
      }
    }
    if (!isStale && cookie.lastRefreshedAt) {
      const refreshedMs = Date.parse(cookie.lastRefreshedAt);
      if (Number.isFinite(refreshedMs) && nowMs - refreshedMs >= maxAgeMs) {
        isStale = true;
      }
    }
    if (isStale) {
      staleCookieNames.push(cookie.name);
    }
  }
  return {
    staleCookieNames,
    reauthHookTriggered: staleCookieNames.length > 0,
  };
}

function scrubMetadataRecord(input: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!input) {
    return {};
  }
  const scrubbed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      scrubbed[key] = "[REDACTED]";
    } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
      scrubbed[key] = value;
    } else {
      scrubbed[key] = "[OMITTED]";
    }
  }
  return scrubbed;
}

export function scrubProfileVaultPayload(input: {
  idempotencyKey: string;
  profileKey: string;
  kmsKeyId: string;
  originDomain: string;
  cookies: readonly CookieEntry[];
  localStorageKeys: readonly string[];
  staleAfterSeconds: number;
  staleCookieNames: readonly string[];
  metadata?: Record<string, unknown>;
}): ScrubbedProfileVaultPayload {
  const staleSet = new Set(input.staleCookieNames);
  const scrubbedCookies: ScrubbedCookieMetadata[] = input.cookies.map((cookie) => ({
    name: cookie.name,
    domain: cookie.domain,
    path: cookie.path,
    expiresAt: cookie.expiresAt ?? null,
    lastRefreshedAt: cookie.lastRefreshedAt ?? null,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    stale: staleSet.has(cookie.name),
  }));
  return {
    idempotencyKey: input.idempotencyKey,
    profileKey: input.profileKey,
    kmsKeyId: input.kmsKeyId,
    originDomain: input.originDomain,
    cookieCount: scrubbedCookies.length,
    cookies: scrubbedCookies,
    localStorageKeys: [...input.localStorageKeys].sort(),
    staleAfterSeconds: input.staleAfterSeconds,
    metadata: scrubMetadataRecord(input.metadata),
  };
}

export function computeProfileVaultPayloadHash(input: {
  profileKey: string;
  kmsKeyId: string;
  originDomain: string;
  cookies: readonly CookieEntry[];
  localStorage: Record<string, string>;
  staleAfterSeconds: number;
}): string {
  const cookieDigests = input.cookies.map((cookie) => ({
    name: cookie.name,
    domain: cookie.domain,
    path: cookie.path,
    expiresAt: cookie.expiresAt ?? null,
    lastRefreshedAt: cookie.lastRefreshedAt ?? null,
    valueHash: sha256Hex(cookie.value),
  }));
  const storageDigest = sha256Hex(canonicalJson(input.localStorage));
  return sha256Hex(
    canonicalJson({
      profileKey: input.profileKey,
      kmsKeyId: input.kmsKeyId,
      originDomain: input.originDomain,
      cookies: cookieDigests,
      storageDigest,
      staleAfterSeconds: input.staleAfterSeconds,
    }),
  );
}

export interface ReceiptPayloadInput {
  recordId: string;
  tenantId: string;
  profileKey: string;
  kmsKeyId: string;
  payloadHash: string;
  status: ProfileVaultStatus;
  reauthHookTriggered: boolean;
  version: number;
}

export function signProfileVaultReceipt(
  signingSecret: string,
  input: ReceiptPayloadInput,
): string {
  const canonical = canonicalJson({
    recordId: input.recordId,
    tenantId: input.tenantId,
    profileKey: input.profileKey,
    kmsKeyId: input.kmsKeyId,
    payloadHash: input.payloadHash,
    status: input.status,
    reauthHookTriggered: input.reauthHookTriggered,
    version: input.version,
  });
  return hmacSha256Hex(signingSecret, canonical);
}

export function verifyProfileVaultReceipt(
  signingSecret: string,
  input: ReceiptPayloadInput,
  receiptHmac: string,
): boolean {
  const canonical = canonicalJson({
    recordId: input.recordId,
    tenantId: input.tenantId,
    profileKey: input.profileKey,
    kmsKeyId: input.kmsKeyId,
    payloadHash: input.payloadHash,
    status: input.status,
    reauthHookTriggered: input.reauthHookTriggered,
    version: input.version,
  });
  return verifyHmacSha256Hex(signingSecret, canonical, receiptHmac);
}

export interface SealVaultAdapterInput {
  recordId: string;
  tenantId: string;
  idempotencyKey: string;
  profileKey: string;
  kmsKeyId: string;
  originDomain: string;
  cookies: CookieEntry[];
  localStorage: Record<string, string>;
  staleAfterSeconds: number;
  payloadHash: string;
  version: number;
  nowMs: number;
  simulatedHydrateLatencyMs?: number;
  metadata?: Record<string, unknown>;
}

export interface SealVaultAdapterOutput {
  vaultCiphertextB64: string;
  hydrateLatencyMs: number;
  hydrateSlaMet: boolean;
  reauthHookTriggered: boolean;
  staleCookieNames: string[];
  status: ProfileVaultStatus;
  profileReceiptHmac: string;
  scrubbedPayload: ScrubbedProfileVaultPayload;
  result: ProfileVaultResultData;
}

export interface ProfileCookieVaultAdapterOptions {
  failureInjector?: (() => Error | null) | null;
}

export class EncryptedProfileCookieVaultAdapter {
  private readonly signingSecret: string;
  private readonly failureInjector: (() => Error | null) | null;

  constructor(signingSecret: string, options?: ProfileCookieVaultAdapterOptions) {
    this.signingSecret = signingSecret;
    this.failureInjector = options?.failureInjector ?? null;
  }

  public sealVault(input: SealVaultAdapterInput): SealVaultAdapterOutput {
    if (this.failureInjector) {
      const injected = this.failureInjector();
      if (injected) {
        throw injected;
      }
    }

    const startMs = performance.now();
    const { staleCookieNames, reauthHookTriggered } = detectStaleCookies(
      input.cookies,
      input.staleAfterSeconds,
      input.nowMs,
    );

    const secretPayload: DecryptedVaultSecretPayload = {
      profileKey: input.profileKey,
      originDomain: input.originDomain,
      cookies: input.cookies,
      localStorage: input.localStorage,
    };

    const { vaultCiphertextB64, envelope } = encryptProfileVaultPayload(
      this.signingSecret,
      input.tenantId,
      input.kmsKeyId,
      secretPayload,
    );

    const measuredMs = performance.now() - startMs;
    const hydrateLatencyMs = Number(
      (input.simulatedHydrateLatencyMs !== undefined
        ? input.simulatedHydrateLatencyMs
        : measuredMs
      ).toFixed(3),
    );
    const hydrateSlaMet = hydrateLatencyMs < F52_HYDRATE_SLA_MS;

    const status: ProfileVaultStatus = reauthHookTriggered ? "reauth_required" : "active";

    const profileReceiptHmac = signProfileVaultReceipt(this.signingSecret, {
      recordId: input.recordId,
      tenantId: input.tenantId,
      profileKey: input.profileKey,
      kmsKeyId: input.kmsKeyId,
      payloadHash: input.payloadHash,
      status,
      reauthHookTriggered,
      version: input.version,
    });

    const localStorageKeys = Object.keys(input.localStorage).sort();
    const scrubbedPayload = scrubProfileVaultPayload({
      idempotencyKey: input.idempotencyKey,
      profileKey: input.profileKey,
      kmsKeyId: input.kmsKeyId,
      originDomain: input.originDomain,
      cookies: input.cookies,
      localStorageKeys,
      staleAfterSeconds: input.staleAfterSeconds,
      staleCookieNames,
      metadata: input.metadata,
    });

    const cloudEvent = buildCloudEvent(F52_EVENT_TYPE, F52_API_BASE, input.tenantId, {
      recordId: input.recordId,
      profileKey: input.profileKey,
      kmsKeyId: input.kmsKeyId,
      status,
      reauthHookTriggered,
      hydrateSlaMet,
      hydrateLatencyMs,
      cookieCount: input.cookies.length,
    });

    const result: ProfileVaultResultData = {
      profileKey: input.profileKey,
      kmsKeyId: input.kmsKeyId,
      cipherAlgorithm: "aes-256-gcm",
      keyFingerprint: envelope.keyFingerprint,
      cookieCount: input.cookies.length,
      localStorageKeyCount: localStorageKeys.length,
      hydrateLatencyMs,
      hydrateSlaMs: F52_HYDRATE_SLA_MS,
      hydrateSlaMet,
      reauthHookTriggered,
      staleCookieNames,
      profileReceiptHmac,
      degradedFallbackUsed: false,
      cloudEvent,
    };

    return {
      vaultCiphertextB64,
      hydrateLatencyMs,
      hydrateSlaMet,
      reauthHookTriggered,
      staleCookieNames,
      status,
      profileReceiptHmac,
      scrubbedPayload,
      result,
    };
  }

  public hydrateVault(input: {
    tenantId: string;
    kmsKeyId: string;
    vaultCiphertextB64: string;
    staleAfterSeconds: number;
    nowMs: number;
    simulatedHydrateLatencyMs?: number;
  }): {
    secret: DecryptedVaultSecretPayload;
    hydrateLatencyMs: number;
    hydrateSlaMet: boolean;
    staleCookieNames: string[];
    reauthHookTriggered: boolean;
  } {
    if (this.failureInjector) {
      const injected = this.failureInjector();
      if (injected) {
        throw injected;
      }
    }

    const startMs = performance.now();
    const secret = decryptProfileVaultPayload(
      this.signingSecret,
      input.tenantId,
      input.kmsKeyId,
      input.vaultCiphertextB64,
    );
    const { staleCookieNames, reauthHookTriggered } = detectStaleCookies(
      secret.cookies,
      input.staleAfterSeconds,
      input.nowMs,
    );
    const measuredMs = performance.now() - startMs;
    const hydrateLatencyMs = Number(
      (input.simulatedHydrateLatencyMs !== undefined
        ? input.simulatedHydrateLatencyMs
        : measuredMs
      ).toFixed(3),
    );
    const hydrateSlaMet = hydrateLatencyMs < F52_HYDRATE_SLA_MS;

    return {
      secret,
      hydrateLatencyMs,
      hydrateSlaMet,
      staleCookieNames,
      reauthHookTriggered,
    };
  }

  public verifyReceipt(
    input: ReceiptPayloadInput,
    receiptHmac: string,
  ): boolean {
    return verifyProfileVaultReceipt(this.signingSecret, input, receiptHmac);
  }
}
