import {
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch10-runtime.ts";
import { SignedActionProofRepository } from "./signed_action_proof_replay_verifier_adapter.ts";
import {
  F47_CONTRACT,
  F47_EVENT_TYPE,
  F47_FEATURE_ID,
  type ActionProofStatus,
  type CreateActionProofInput,
  type SignedActionProofRecord,
} from "./signed_action_proof_replay_verifier_schema.ts";

export interface MerkleTreeSummary {
  root: string;
  depth: number;
  leafCount: number;
}

export function buildBinaryMerkleRoot(leafDigests: readonly string[]): MerkleTreeSummary {
  if (leafDigests.length === 0) {
    return { root: sha256Hex("empty-merkle-tree"), depth: 0, leafCount: 0 };
  }

  let level: string[] = leafDigests.map((digest) => sha256Hex(`leaf:${digest.toLowerCase()}`));
  let depth = 0;

  while (level.length > 1) {
    const nextLevel: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : left;
      nextLevel.push(sha256Hex(`node:${left}:${right}`));
    }
    level = nextLevel;
    depth += 1;
  }

  return {
    root: level[0],
    depth,
    leafCount: leafDigests.length,
  };
}

export function verifyEd25519ActionProof(
  merkleRootSha256: string,
  ed25519SignatureB64: string,
  publicKeySpkiB64: string,
): boolean {
  try {
    const publicKeyDer = Buffer.from(publicKeySpkiB64, "base64");
    const signature = Buffer.from(ed25519SignatureB64, "base64");
    if (publicKeyDer.length === 0 || signature.length === 0) {
      return false;
    }
    const publicKey = createPublicKey({
      key: publicKeyDer,
      format: "der",
      type: "spki",
    });
    if (publicKey.asymmetricKeyType !== "ed25519") {
      return false;
    }
    return verify(
      null,
      Buffer.from(merkleRootSha256.toLowerCase(), "utf8"),
      publicKey,
      signature,
    );
  } catch {
    return false;
  }
}

export class SignedActionProofService {
  private readonly db: DatabaseSync;
  private readonly repo: SignedActionProofRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly privateKey: KeyObject;
  private readonly publicKeySpkiB64: string;

  constructor(
    db: DatabaseSync,
    options?: {
      rateLimitCapacity?: number;
      keyPair?: { privateKey: KeyObject; publicKey: KeyObject };
    },
  ) {
    this.db = db;
    this.repo = new SignedActionProofRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    const pair = options?.keyPair ?? generateKeyPairSync("ed25519");
    this.privateKey = pair.privateKey;
    this.publicKeySpkiB64 = pair.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64");
  }

  getPublicKeySpkiB64(): string {
    return this.publicKeySpkiB64;
  }

  signMerkleRoot(merkleRootSha256: string): string {
    return sign(
      null,
      Buffer.from(merkleRootSha256.toLowerCase(), "utf8"),
      this.privateKey,
    ).toString("base64");
  }

  verifyProof(
    merkleRootSha256: string,
    ed25519SignatureB64: string,
    publicKeySpkiB64: string,
  ): boolean {
    return verifyEd25519ActionProof(merkleRootSha256, ed25519SignatureB64, publicKeySpkiB64);
  }

  createProof(
    tenantId: string,
    input: CreateActionProofInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: SignedActionProofRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return { status: 409, error: "IDEMPOTENCY_KEY_CONFLICT" };
      }
      return {
        status: 200,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F47_EVENT_TYPE, `/tenants/${tenantId}/${F47_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "ACTION_PROOF_SIGNER_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope("CIRCUIT_OPEN", "Ed25519 action-proof signer circuit breaker is open", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "ACTION_PROOF_SIGNING_FAILED",
        ses2: buildSes2ErrorEnvelope("UPSTREAM_ERROR", "Simulated Ed25519 signing or Merkle packaging failure", { retryable: true, degradedFallbackUsed: true }),
      };
    }

    this.circuitBreaker.recordSuccess();

    const combinedLeaves: string[] = [];
    for (const h of input.keyframeHashes) {
      combinedLeaves.push(`keyframe:${h.toLowerCase()}`);
    }
    for (const h of input.harDigests) {
      combinedLeaves.push(`har:${h.toLowerCase()}`);
    }
    for (const h of input.rrwebEventHashes) {
      combinedLeaves.push(`rrweb:${h.toLowerCase()}`);
    }

    const merkle = buildBinaryMerkleRoot(combinedLeaves);
    const ed25519SignatureB64 = this.signMerkleRoot(merkle.root);
    const publicKeySpkiB64 = this.publicKeySpkiB64;
    const keyframeCount = input.keyframeHashes.length;
    const status: ActionProofStatus = "verified";
    const now = new Date().toISOString();
    const id = `f47-${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;

    const result: Record<string, unknown> = {
      algorithm: F47_CONTRACT.signatureAlgorithm,
      hashAlgorithm: F47_CONTRACT.hashAlgorithm,
      merkleDepth: merkle.depth,
      merkleLeafCount: merkle.leafCount,
      keyframeCount,
      harDigestCount: input.harDigests.length,
      rrwebEventCount: input.rrwebEventHashes.length,
      rawVideoBytesDropped: input.rawVideoBytesDropped,
      wormImmutableFields: [
        "merkleRootSha256",
        "ed25519SignatureB64",
        "publicKeySpkiB64",
      ],
      initialStatus: status,
      selfVerified: verifyEd25519ActionProof(
        merkle.root,
        ed25519SignatureB64,
        publicKeySpkiB64,
      ),
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, tenantId, input.idempotencyKey, payloadHash, status);

    const record: SignedActionProofRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      runId: input.runId,
      merkleRootSha256: merkle.root,
      ed25519SignatureB64,
      publicKeySpkiB64,
      keyframeCount,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    const durationMs = Number((performance.now() - startMs).toFixed(2));
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F47_FEATURE_ID,
      operation: "r15.f47.action_proof.sign",
      units: 1,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F47_FEATURE_ID,
      operation: "r15.f47.action_proof.sign",
      tenantId,
      status: "ok",
      durationMs: durationMs,
      attributes: { runId: input.runId, keyframeCount },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F47_EVENT_TYPE, `/tenants/${tenantId}/${F47_FEATURE_ID}`, tenantId, {
        id,
        runId: input.runId,
        merkleRootSha256: merkle.root,
        status,
      }),
    };
  }

  getById(tenantId: string, id: string): SignedActionProofRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: SignedActionProofRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: ActionProofStatus,
    verificationNotes?: string,
  ): { record: SignedActionProofRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = {
      ...existing.result,
      lastStatusTransition: status,
      ...(verificationNotes !== undefined ? { verificationNotes } : {}),
    };
    const updated = this.repo.updateStatusWithVersion(
      tenantId,
      id,
      expectedVersion,
      status,
      nextResult,
      new Date().toISOString(),
    );
    if (!updated) return { status: 409, error: "VERSION_CONFLICT" };
    return { record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenAtId: string | null } {
    const rows = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      const initialStatus =
        typeof row.result.initialStatus === "string" ? row.result.initialStatus : "verified";
      const recomputed = computeAuditChecksum(expectedPrev, row.tenantId, row.idempotencyKey, row.payloadHash, initialStatus);
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length, brokenAtId: null };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F47_FEATURE_ID,
      status: "ok",
      signatureAlgorithm: F47_CONTRACT.signatureAlgorithm,
      hashAlgorithm: F47_CONTRACT.hashAlgorithm,
      publicKeySpkiB64: this.publicKeySpkiB64,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
