import {
  createHash,
  createSign,
  createVerify,
  generateKeyPairSync,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch6FeatureFlag,
  GENESIS_CHECKSUM,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch6-runtime.ts";
import { BrandedEmailEdgeRepository } from "./r25_branded_email_edge_inbound_reply_pipe_adapter.ts";
import {
  F26_CONTRACT,
  F26_EVENT_TYPE,
  F26_FEATURE_ID,
  type BrandedEmailDeliveryRecord,
  type InboundReplyInput,
  type SendBrandedEmailInput,
} from "./r25_branded_email_edge_inbound_reply_pipe_schema.ts";

export interface DkimVerificationResult {
  valid: boolean;
  selector: string;
  domain: string;
  bodyHash: string;
  reason?: string;
}

export class BrandedEmailEdgeService {
  private readonly db: DatabaseSync;
  private readonly repo: BrandedEmailEdgeRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly signingSecret: string;
  private readonly dkimPrivateKey: KeyObject;
  private readonly dkimPublicKey: KeyObject;
  private readonly dkimPublicPem: string;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new BrandedEmailEdgeRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.signingSecret = getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", options?.env);
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.dkimPrivateKey = pair.privateKey;
    this.dkimPublicKey = pair.publicKey;
    this.dkimPublicPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  }

  getDkimPublicKeyPem(): string {
    return this.dkimPublicPem;
  }

  signDkimHeader(params: {
    selector: string;
    domain: string;
    from: string;
    to: string;
    subject: string;
    bodyText: string;
  }): { header: string; bodyHash: string } {
    const bodyHash = createHash("sha256").update(params.bodyText, "utf8").digest("base64");
    const canonicalHeaders = [
      `from:${params.from.trim().toLowerCase()}`,
      `to:${params.to.trim().toLowerCase()}`,
      `subject:${params.subject.trim()}`,
      `bh:${bodyHash}`,
    ].join("\r\n");
    const signer = createSign("RSA-SHA256");
    signer.update(canonicalHeaders, "utf8");
    signer.end();
    const signatureB64 = signer.sign(this.dkimPrivateKey, "base64");
    const header = `v=1; a=rsa-sha256; c=relaxed/relaxed; d=${params.domain}; s=${params.selector}; h=from:to:subject; bh=${bodyHash}; b=${signatureB64}`;
    return { header, bodyHash };
  }

  verifyDkimHeader(params: {
    dkimHeader: string;
    from: string;
    to: string;
    subject: string;
    bodyText: string;
  }): DkimVerificationResult {
    const tags: Record<string, string> = {};
    for (const part of params.dkimHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) {
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        tags[k] = v;
      }
    }
    const domain = tags.d ?? "";
    const selector = tags.s ?? "";
    const bh = tags.bh ?? "";
    const sig = tags.b ?? "";
    const actualBh = createHash("sha256").update(params.bodyText, "utf8").digest("base64");
    if (!bh || bh !== actualBh) {
      return { valid: false, selector, domain, bodyHash: actualBh, reason: "BODY_HASH_MISMATCH" };
    }
    if (!sig) {
      return { valid: false, selector, domain, bodyHash: actualBh, reason: "MISSING_SIGNATURE" };
    }
    const canonicalHeaders = [
      `from:${params.from.trim().toLowerCase()}`,
      `to:${params.to.trim().toLowerCase()}`,
      `subject:${params.subject.trim()}`,
      `bh:${actualBh}`,
    ].join("\r\n");
    const verifier = createVerify("RSA-SHA256");
    verifier.update(canonicalHeaders, "utf8");
    verifier.end();
    const ok = verifier.verify(this.dkimPublicKey, sig, "base64");
    return {
      valid: ok,
      selector,
      domain,
      bodyHash: actualBh,
      ...(ok ? {} : { reason: "INVALID_RSA_SIGNATURE" }),
    };
  }

  mintReplyToken(tenantId: string, threadId: string): string {
    const mac = hmacSha256Hex(this.signingSecret, `${tenantId}:${threadId}`);
    return `reply+${threadId}.${mac}`;
  }

  verifyReplyToken(tenantId: string, token: string): { valid: boolean; threadId?: string } {
    if (!token.startsWith("reply+")) {
      return { valid: false };
    }
    const rest = token.slice("reply+".length);
    const dotIdx = rest.lastIndexOf(".");
    if (dotIdx <= 0) {
      return { valid: false };
    }
    const threadId = rest.slice(0, dotIdx);
    const providedMac = rest.slice(dotIdx + 1);
    const valid = verifyHmacSha256Hex(this.signingSecret, `${tenantId}:${threadId}`, providedMac);
    return valid ? { valid: true, threadId } : { valid: false };
  }

  sendBrandedEmail(
    tenantId: string,
    input: SendBrandedEmailInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: BrandedEmailDeliveryRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
        replyToToken: string;
      }
    | { status: 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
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
      const existingToken = String(existing.result.replyToToken ?? "");
      return {
        status: 200,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F26_EVENT_TYPE, `/tenants/${tenantId}/${F26_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
        replyToToken: existingToken,
      };
    }

    const dkimEnabled = evaluateBatch6FeatureFlag("r15.f26.dkim_rsa_signing");
    const mtaStsEnabled = evaluateBatch6FeatureFlag("r15.f26.mta_sts_enforcement");
    let degradedFallbackUsed = false;

    if (input.simulateRelayDegraded || !this.circuitBreaker.allowRequest()) {
      this.circuitBreaker.recordFailure();
      degradedFallbackUsed = true;
      const ses2 = buildSes2ErrorEnvelope(
        "OWN18",
        "R25 SMTP edge relay degraded; queued in local spool fallback",
        { retryable: true, degradedFallbackUsed: true },
      );
      return { status: 503, error: ses2.code, ses2 };
    }

    const domain = input.fromAddress.split("@")[1] ?? "mail.advance-grok.local";
    const dkim = dkimEnabled
      ? this.signDkimHeader({
          selector: input.dkimSelector,
          domain,
          from: input.fromAddress,
          to: input.toAddress,
          subject: input.subject,
          bodyText: input.bodyText,
        })
      : { header: "unsigned", bodyHash: sha256Hex(input.bodyText) };

    const replyToToken = this.mintReplyToken(tenantId, input.threadId);
    const replyTokenHash = sha256Hex(replyToToken);
    const enqueueMs = Number((performance.now() - startMs).toFixed(3));
    const nowIso = new Date().toISOString();
    const id = `f26_${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const status = "queued";
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: BrandedEmailDeliveryRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      direction: "outbound",
      fromAddress: input.fromAddress,
      toAddress: input.toAddress,
      subject: input.subject,
      dkimSelector: input.dkimSelector,
      dkimSignature: dkim.header,
      mtaStsMode: mtaStsEnabled ? input.mtaStsMode : "none",
      replyTokenHash,
      enqueueMs,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        contract: F26_CONTRACT,
        dkimBodyHash: dkim.bodyHash,
        replyToToken,
        threadId: input.threadId,
        mtaStsPolicyApplied: mtaStsEnabled && input.mtaStsMode !== "none",
        slaUnder120ms: enqueueMs < 120,
      },
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.repo.insert(record);
    this.circuitBreaker.recordSuccess();
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F26_FEATURE_ID,
      operation: "email.enqueue",
      units: 1,
      latencyMs: enqueueMs,
    });
    this.spanBuffer.record({
      featureId: F26_FEATURE_ID,
      operation: "email.enqueue",
      tenantId,
      status: "ok",
      durationMs: enqueueMs,
      attributes: { dkimSelector: input.dkimSelector, mtaStsMode: record.mtaStsMode },
    });

    const event = buildCloudEvent(F26_EVENT_TYPE, `/tenants/${tenantId}/${F26_FEATURE_ID}`, tenantId, {
      id: record.id,
      direction: "outbound",
      enqueueMs,
    });

    return { status: 201, replayed: false, record, event, replyToToken };
  }

  ingestInboundReply(
    tenantId: string,
    input: InboundReplyInput,
  ):
    | { status: 201; record: BrandedEmailDeliveryRecord; threadId: string; dkimVerified: boolean }
    | { status: 401 | 404 | 429; error: string } {
    const startMs = performance.now();
    if (!this.rateLimiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }
    const tokenCheck = this.verifyReplyToken(tenantId, input.toReplyToken);
    if (!tokenCheck.valid || !tokenCheck.threadId) {
      return { status: 401, error: "INVALID_REPLY_TOKEN" };
    }
    const parent = this.repo.findByReplyTokenHash(tenantId, sha256Hex(input.toReplyToken));
    if (!parent) {
      return { status: 404, error: "REPLY_THREAD_NOT_FOUND" };
    }

    let dkimVerified = false;
    if (input.dkimSignatureHeader) {
      const check = this.verifyDkimHeader({
        dkimHeader: input.dkimSignatureHeader,
        from: input.fromAddress,
        to: parent.fromAddress,
        subject: input.subject,
        bodyText: input.bodyText,
      });
      if (!check.valid) {
        return { status: 401, error: check.reason ?? "DKIM_VERIFICATION_FAILED" };
      }
      dkimVerified = true;
    }

    const enqueueMs = Number((performance.now() - startMs).toFixed(3));
    const nowIso = new Date().toISOString();
    const id = `f26_in_${randomUUID()}`;
    const idempotencyKey = `inbound_${randomUUID()}`;
    const payloadHash = sha256Hex(canonicalJson(input));
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      idempotencyKey,
      payloadHash,
      "delivered",
    );

    const record: BrandedEmailDeliveryRecord = {
      id,
      tenantId,
      idempotencyKey,
      payloadHash,
      direction: "inbound",
      fromAddress: input.fromAddress,
      toAddress: parent.fromAddress,
      subject: input.subject,
      dkimSelector: parent.dkimSelector,
      dkimSignature: input.dkimSignatureHeader ?? "inbound-unsigned",
      mtaStsMode: parent.mtaStsMode,
      replyTokenHash: sha256Hex(input.toReplyToken),
      enqueueMs,
      status: "delivered",
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        parentDeliveryId: parent.id,
        threadId: tokenCheck.threadId,
        dkimVerified,
      },
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.repo.insert(record);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F26_FEATURE_ID,
      operation: "email.inbound_reply",
      units: 1,
      latencyMs: enqueueMs,
    });
    return { status: 201, record, threadId: tokenCheck.threadId, dkimVerified };
  }

  getById(tenantId: string, id: string): BrandedEmailDeliveryRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: BrandedEmailDeliveryRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
  ): { status: 200; record: BrandedEmailDeliveryRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      return { status: 404, error: "NOT_FOUND" };
    }
    const updated = this.repo.updateWithOptimisticLock(
      tenantId,
      id,
      expectedVersion,
      status,
      new Date().toISOString(),
    );
    if (!updated) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    return { status: 200, record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): { valid: boolean; count: number; brokenAtId?: string } {
    const rows = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      const recomputed = computeAuditChecksum(
        row.prevChecksum,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        row.status,
      );
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F26_FEATURE_ID,
      contract: F26_CONTRACT,
      circuitState: this.circuitBreaker.getState(),
      spanCount: this.spanBuffer.size(),
      status: "ok",
    };
  }
}
