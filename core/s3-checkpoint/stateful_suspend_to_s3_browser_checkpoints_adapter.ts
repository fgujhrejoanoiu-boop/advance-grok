import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  F60_WAKE_SLA_MS,
  buildTenantS3ObjectKey,
  type CheckpointStatus,
} from "./stateful_suspend_to_s3_browser_checkpoints_schema.ts";

export interface EncryptedSnapshotEnvelope {
  algorithm: "aes-256-gcm";
  ciphertextB64: string;
  ivHex: string;
  authTagHex: string;
}

export interface SnapshotPlaintextPayload {
  tenantId: string;
  vmId: string;
  checkpointId: string;
  memorySnapshotB64: string;
  sessionTokens: Record<string, string>;
  pageUrl: string;
  capturedAt: string;
}

export interface WakeEvaluationResult {
  s3ObjectKey: string;
  wakeLatencyMs: number;
  wakeSlaMs: number;
  wakeSlaMet: boolean;
  authRefreshHookTriggered: boolean;
  status: CheckpointStatus;
  degradedFallbackUsed: boolean;
}

function deriveAes256Key(signingSecret: string, tenantId: string): Buffer {
  return createHash("sha256")
    .update(`${signingSecret}:f60:aes-256-gcm:${tenantId}`)
    .digest();
}

export class S3BrowserCheckpointAdapter {
  private readonly signingSecret: string;

  constructor(signingSecret: string) {
    this.signingSecret = signingSecret;
  }

  encryptSnapshot(payload: SnapshotPlaintextPayload): EncryptedSnapshotEnvelope {
    const key = deriveAes256Key(this.signingSecret, payload.tenantId);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const combined = Buffer.concat([iv, authTag, encrypted]);
    return {
      algorithm: "aes-256-gcm",
      ciphertextB64: combined.toString("base64"),
      ivHex: iv.toString("hex"),
      authTagHex: authTag.toString("hex"),
    };
  }

  decryptSnapshot(tenantId: string, ciphertextB64: string): SnapshotPlaintextPayload {
    const key = deriveAes256Key(this.signingSecret, tenantId);
    const combined = Buffer.from(ciphertextB64, "base64");
    const iv = combined.subarray(0, 12);
    const authTag = combined.subarray(12, 28);
    const encrypted = combined.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return JSON.parse(plaintext.toString("utf8")) as SnapshotPlaintextPayload;
  }

  evaluateSuspendAndWake(params: {
    tenantId: string;
    vmId: string;
    checkpointId: string;
    wakeLatencyMs: number;
    authExpiresAtMs?: number;
    authExpired?: boolean;
    nowMs: number;
    simulateS3Failure?: boolean;
  }): WakeEvaluationResult {
    const s3ObjectKey = buildTenantS3ObjectKey(
      params.tenantId,
      params.vmId,
      params.checkpointId,
    );
    if (params.simulateS3Failure === true) {
      throw new Error("Simulated S3 checkpoint store failure");
    }
    const isExpiredByTimestamp =
      typeof params.authExpiresAtMs === "number" && params.authExpiresAtMs <= params.nowMs;
    const authRefreshHookTriggered = params.authExpired === true || isExpiredByTimestamp;
    const wakeSlaMet = params.wakeLatencyMs < F60_WAKE_SLA_MS;
    const status: CheckpointStatus = authRefreshHookTriggered
      ? "resumed_auth_refresh"
      : "suspended";
    return {
      s3ObjectKey,
      wakeLatencyMs: params.wakeLatencyMs,
      wakeSlaMs: F60_WAKE_SLA_MS,
      wakeSlaMet,
      authRefreshHookTriggered,
      status,
      degradedFallbackUsed: false,
    };
  }
}
