import { z } from "zod";

export const F39_FEATURE_ID = "R15-F39";
export const F39_CONTRACT = "contracts.desktop.shell.v1";
export const F39_EVENT_TYPE = "com.kestrel.r15.standalone_desktop_application.v1";
export const F39_API_BASE = "/api/v2/advance_grok/standalone-desktop-application";
export const F39_ALIAS_BASE = "/api/v2/r15-f39";

export const PlatformOsSchema = z.enum(["macos", "windows", "linux"]);
export type PlatformOs = z.infer<typeof PlatformOsSchema>;

export const DesktopProfileStatusSchema = z.enum([
  "active",
  "kill_switched",
  "offline_queued",
  "revoked",
]);
export type DesktopProfileStatus = z.infer<typeof DesktopProfileStatusSchema>;

export const CreateDesktopProfileSchema = z
  .object({
    schemaVersion: z.literal("internal.core.v1").default("internal.core.v1"),
    idempotencyKey: z.string().min(1).max(128),
    platformOs: PlatformOsSchema,
    deviceId: z.string().min(2).max(128),
    airGappedMode: z.boolean().default(false),
    killSwitchHotkey: z.string().min(3).max(64).default("CmdOrCtrl+Shift+Escape"),
    watchedFolders: z.array(z.string().min(1).max(256)).max(20).default([]),
    browserProfileSecret: z.string().min(4).max(2048),
    appVersion: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/)
      .default("2.0.0"),
    simulateUpdaterDegraded: z.boolean().optional(),
  })
  .strict();

export type CreateDesktopProfileInput = z.input<typeof CreateDesktopProfileSchema>;
export type ParsedCreateDesktopProfile = z.output<typeof CreateDesktopProfileSchema>;

export const UpdateDesktopProfileSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    status: DesktopProfileStatusSchema,
  })
  .strict();

export type UpdateDesktopProfileInput = z.output<typeof UpdateDesktopProfileSchema>;

export const VerifyUpdaterSchema = z
  .object({
    platformOs: PlatformOsSchema,
    appVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    updaterSignatureHmac: z.string().min(16).max(128),
  })
  .strict();

export type VerifyUpdaterInput = z.output<typeof VerifyUpdaterSchema>;

export interface TauriNativeCapabilities {
  keychainBackend: "apple_keychain" | "windows_credential_manager" | "freedesktop_libsecret";
  systemTrayEnabled: boolean;
  globalKillSwitchHotkey: string;
  updaterChannel: "stable" | "airgapped-local";
  fsWatchScopes: string[];
  sandboxIsolation: "tauri-v2-acl-strict";
}

export interface OfflineReconciliationState {
  mode: "online_sync" | "air_gapped_local_only";
  syncVectorClock: number;
  pendingDeltaCount: number;
  lastReconciledAt: string;
  conflictResolutionPolicy: "last_writer_wins_with_audit";
}

export interface UpdaterManifest {
  featureId: typeof F39_FEATURE_ID;
  contract: typeof F39_CONTRACT;
  platformOs: PlatformOs;
  appVersion: string;
  channel: "stable" | "airgapped-local";
  signatureAlg: "hmac-sha256";
  updaterSignatureHmac: string;
  degradedFallbackUsed: boolean;
}

export interface DesktopProfileRecord {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  platformOs: PlatformOs;
  deviceId: string;
  airGappedMode: boolean;
  vaultCiphertextB64: string;
  updaterSignatureHmac: string;
  status: DesktopProfileStatus;
  version: number;
  capabilities: TauriNativeCapabilities;
  offlineReconciliation: OfflineReconciliationState;
  redactedSecretPreview: string;
  secretFingerprint: string;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DesktopProfileRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  payload_hash: string;
  platform_os: string;
  device_id: string;
  air_gapped_mode: number;
  vault_ciphertext_b64: string;
  updater_signature_hmac: string;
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
