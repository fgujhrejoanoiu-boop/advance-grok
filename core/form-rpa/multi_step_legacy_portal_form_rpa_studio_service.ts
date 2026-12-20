import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch14FeatureFlag,
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  getValidatedSigningSecret,
  hmacSha256Hex,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  SCHEMA_VERSION,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  verifyHmacSha256Hex,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch14-runtime.ts";
import { LegacyFormRpaRepository } from "./multi_step_legacy_portal_form_rpa_studio_adapter.ts";
import {
  F68_FEATURE_ID,
  type CreateLegacyFormRpaInput,
  type FormStepInput,
  type LegacyFormRpaRecord,
} from "./multi_step_legacy_portal_form_rpa_studio_schema.ts";

const PII_PLACEHOLDER = "[R08_VAULT_SEALED]";

export interface LegacyFormRpaOutcome {
  status: 200 | 201;
  replayed: boolean;
  record: LegacyFormRpaRecord;
  event: CloudEventEnvelope;
}

export interface LegacyFormRpaErrorOutcome {
  status: 400 | 404 | 409 | 429 | 503;
  error: string;
  ses2?: Ses2ErrorEnvelope;
}

interface InlineErrorHint {
  stepIndex: number;
  pageTitle: string;
  rawMessage: string;
  category: "required" | "format" | "length" | "mismatch" | "duplicate" | "auth_or_expired" | "general";
  remediationHint: string;
}

interface SealedPiiEntry {
  stepIndex: number;
  semanticKey: string;
  selector: string;
  value: string;
}

function classifyInlineError(rawMessage: string): {
  category: InlineErrorHint["category"];
  remediationHint: string;
} {
  const lower = rawMessage.toLowerCase();
  if (lower.includes("required") || lower.includes("missing") || lower.includes("cannot be blank")) {
    return {
      category: "required",
      remediationHint: "Populate mandatory field from R08 vault or prompt operator before resubmission.",
    };
  }
  if (
    lower.includes("format") ||
    lower.includes("invalid email") ||
    lower.includes("invalid date") ||
    lower.includes("phone") ||
    lower.includes("pattern")
  ) {
    return {
      category: "format",
      remediationHint: "Normalize value to portal-expected format (e.g. ISO date, E.164 phone, trimmed email).",
    };
  }
  if (lower.includes("too short") || lower.includes("too long") || lower.includes("characters") || lower.includes("length")) {
    return {
      category: "length",
      remediationHint: "Adjust field length to satisfy portal min/max character constraints.",
    };
  }
  if (lower.includes("match") || lower.includes("mismatch") || lower.includes("confirm")) {
    return {
      category: "mismatch",
      remediationHint: "Verify paired confirmation fields resolve to identical canonical values.",
    };
  }
  if (lower.includes("already exists") || lower.includes("duplicate")) {
    return {
      category: "duplicate",
      remediationHint: "Deduplicate submission against existing portal record before retrying.",
    };
  }
  if (lower.includes("expired") || lower.includes("session") || lower.includes("unauthorized") || lower.includes("csrf")) {
    return {
      category: "auth_or_expired",
      remediationHint: "Re-authenticate portal session and refresh CSRF token before replaying step.",
    };
  }
  return {
    category: "general",
    remediationHint: "Inspect inline DOM error near step controls and escalate to operator if persistent.",
  };
}

function parseInlineValidationErrors(steps: FormStepInput[]): InlineErrorHint[] {
  const hints: InlineErrorHint[] = [];
  for (const step of steps) {
    for (const err of step.inlineValidationErrors ?? []) {
      const classified = classifyInlineError(err);
      hints.push({
        stepIndex: step.stepIndex,
        pageTitle: step.pageTitle,
        rawMessage: err,
        category: classified.category,
        remediationHint: classified.remediationHint,
      });
    }
  }
  return hints;
}

export class LegacyFormRpaService {
  private readonly db: DatabaseSync;
  private readonly repo: LegacyFormRpaRepository;
  private readonly signingSecret: string;
  private readonly aesKey: Buffer;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly spans: OtelSpanRingBuffer;

  constructor(
    db: DatabaseSync,
    opts?: {
      env?: Record<string, string | undefined>;
      rateLimitCapacity?: number;
      rateLimitRefillPerSec?: number;
    },
  ) {
    this.db = db;
    this.repo = new LegacyFormRpaRepository(db);
    this.signingSecret = getValidatedSigningSecret(
      "ADVANCE_GROK_SIGNING_SECRET",
      opts?.env ?? process.env,
    );
    this.aesKey = createHash("sha256").update(this.signingSecret).digest();
    this.limiter = new TenantTokenBucketLimiter(
      opts?.rateLimitCapacity ?? 30,
      opts?.rateLimitRefillPerSec ?? 10,
    );
    this.breaker = new SlidingWindowCircuitBreaker(5, 30_000);
    this.spans = new OtelSpanRingBuffer(128);
  }

  private signReceipt(tenantId: string, portalName: string, dagSha256: string): string {
    return hmacSha256Hex(
      this.signingSecret,
      canonicalJson({ featureId: F68_FEATURE_ID, tenantId, portalName, dagSha256 }),
    );
  }

  private sealPiiAesGcm(entries: SealedPiiEntry[]): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.aesKey, iv);
    const plaintext = Buffer.from(JSON.stringify(entries), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.from(
      JSON.stringify({
        alg: "aes-256-gcm",
        vault: "R08",
        iv: iv.toString("base64"),
        tag: authTag.toString("base64"),
        ct: ciphertext.toString("base64"),
      }),
      "utf8",
    ).toString("base64");
  }

  verifyReceipt(
    tenantId: string,
    portalName: string,
    dagSha256: string,
    providedHmac: string,
  ): boolean {
    const expected = this.signReceipt(tenantId, portalName, dagSha256);
    return (
      verifyHmacSha256Hex(
        this.signingSecret,
        canonicalJson({ featureId: F68_FEATURE_ID, tenantId, portalName, dagSha256 }),
        providedHmac,
      ) && expected.length === providedHmac.length
    );
  }

  compileWorkflow(
    tenantId: string,
    input: CreateLegacyFormRpaInput,
  ): LegacyFormRpaOutcome | LegacyFormRpaErrorOutcome {
    const startMs = performance.now();

    if (!evaluateBatch14FeatureFlag("r15.f68.legacy_portal_form_rpa")) {
      return { status: 503, error: "FEATURE_FLAG_DISABLED" };
    }

    if (!this.limiter.consume(tenantId).allowed) {
      return { status: 429, error: "RATE_LIMIT_EXCEEDED" };
    }

    if (!this.breaker.allowRequest()) {
      return {
        status: 503,
        error: "CIRCUIT_BREAKER_OPEN",
        ses2: buildSes2ErrorEnvelope("CIRCUIT_BREAKER_OPEN", "Legacy portal form-RPA compiler temporarily tripped", { retryable: true }),
      };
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
        event: buildCloudEvent({
          source: `/advance-grok/${F68_FEATURE_ID.toLowerCase()}`,
          type: "ai.advancegrok.legacy_form_rpa.replayed",
          subject: existing.id,
          tenantId,
          data: {
            id: existing.id,
            portalName: existing.portalName,
            stepCount: existing.stepCount,
            dagSha256: existing.dagSha256,
          },
        }),
      };
    }

    const orderedSteps = [...input.steps].sort((a, b) => a.stepIndex - b.stepIndex);
    const piiEntries: SealedPiiEntry[] = [];
    const redactedSteps = orderedSteps.map((step) => ({
      stepIndex: step.stepIndex,
      pageTitle: step.pageTitle,
      inlineValidationErrors: step.inlineValidationErrors ?? [],
      fields: step.fields.map((field) => {
        if (field.isPii) {
          piiEntries.push({
            stepIndex: step.stepIndex,
            semanticKey: field.semanticKey,
            selector: field.selector,
            value: field.value,
          });
          return {
            selector: field.selector,
            label: field.label,
            semanticKey: field.semanticKey,
            value: PII_PLACEHOLDER,
            isPii: true,
          };
        }
        return {
          selector: field.selector,
          label: field.label,
          semanticKey: field.semanticKey,
          value: field.value,
          isPii: false,
        };
      }),
    }));

    const piiCiphertextB64 = this.sealPiiAesGcm(piiEntries);
    const errorHints = parseInlineValidationErrors(orderedSteps);
    const inlineErrorsParsed = errorHints.length;

    const dagNodes = redactedSteps.map((step, idx) => ({
      nodeId: `f42-step-${step.stepIndex}`,
      order: idx,
      kind: "portal_form_step",
      pageTitle: step.pageTitle,
      fieldCount: step.fields.length,
      selectors: step.fields.map((f) => f.selector),
      piiFieldCount: step.fields.filter((f) => f.isPii).length,
      hasInlineErrors: step.inlineValidationErrors.length > 0,
    }));
    const dagEdges = dagNodes.slice(0, -1).map((node, idx) => ({
      from: node.nodeId,
      to: dagNodes[idx + 1].nodeId,
      condition: "on_step_validated",
    }));
    const f42Dag = {
      engine: "F42",
      portalName: input.portalName,
      portalUrl: input.portalUrl,
      entryNodeId: dagNodes[0]?.nodeId ?? null,
      terminalNodeId: dagNodes[dagNodes.length - 1]?.nodeId ?? null,
      nodes: dagNodes,
      edges: dagEdges,
    };

    const dagSha256 = sha256Hex(canonicalJson(f42Dag));
    const r03Topic = input.r03TriggerTopic ?? "r03.form_rpa.workflow_compiled";
    const r03Trigger = {
      engine: "R03",
      topic: r03Topic,
      source: `/advance-grok/${F68_FEATURE_ID.toLowerCase()}`,
      eventType: "ai.advancegrok.legacy_form_rpa.compiled",
      dagSha256,
    };

    const redactedPayload: Record<string, unknown> = {
      idempotencyKey: input.idempotencyKey,
      portalName: input.portalName,
      portalUrl: input.portalUrl,
      r03TriggerTopic: r03Topic,
      steps: redactedSteps,
    };

    const status = inlineErrorsParsed > 0 ? "paused_validation" : "compiled";
    const id = `rpa68_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = new Date().toISOString();
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const rpaReceiptHmac = this.signReceipt(tenantId, input.portalName, dagSha256);

    const latencyMs = Number((performance.now() - startMs).toFixed(2));
    const result: Record<string, unknown> = {
      schemaVersion: SCHEMA_VERSION,
      featureId: F68_FEATURE_ID,
      f42Dag,
      r03Trigger,
      piiSealedCount: piiEntries.length,
      piiVaultScheme: "R08-AES-256-GCM",
      inlineErrorsParsed,
      remediationHints: errorHints,
      dagSha256,
      compileLatencyMs: latencyMs,
    };

    const auditChecksum = computeAuditChecksum(prevChecksum, {
      id,
      tenantId,
      portalName: input.portalName,
      stepCount: orderedSteps.length,
      dagSha256,
      inlineErrorsParsed,
      payloadHash,
      createdAt: now,
    });

    const record: LegacyFormRpaRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      portalName: input.portalName,
      stepCount: orderedSteps.length,
      piiCiphertextB64,
      inlineErrorsParsed,
      dagSha256,
      rpaReceiptHmac,
      status,
      version: 1,
      payload: redactedPayload,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    this.breaker.recordSuccess();

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F68_FEATURE_ID,
      operation: "compile_legacy_form_rpa",
      units: Math.max(1, orderedSteps.length),
      latencyMs,
    });

    this.spans.record({
      traceId: randomUUID().replace(/-/g, ""),
      spanId: randomUUID().replace(/-/g, "").slice(0, 16),
      name: "r15.f68.compile_legacy_form_rpa",
      tenantId,
      durationMs: latencyMs,
      status: "ok",
      attributes: {
        stepCount: orderedSteps.length,
        piiSealedCount: piiEntries.length,
        inlineErrorsParsed,
      },
      timestamp: now,
    });

    const event = buildCloudEvent({
      source: r03Trigger.source,
      type: r03Trigger.eventType,
      subject: record.id,
      tenantId,
      data: {
        id: record.id,
        portalName: record.portalName,
        stepCount: record.stepCount,
        dagSha256,
        piiSealedCount: piiEntries.length,
        inlineErrorsParsed,
        r03TriggerTopic: r03Topic,
      },
    });

    return { status: 201, replayed: false, record, event };
  }

  getById(tenantId: string, id: string): LegacyFormRpaRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(tenantId: string, limit = 20, cursor?: string) {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    notes?: string,
  ): { record: LegacyFormRpaRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    }
    const updatedResult: Record<string, unknown> = {
      ...existing.result,
      ...(notes ? { notes } : {}),
    };
    const updated = this.repo.updateStatusWithVersion(
      tenantId,
      id,
      expectedVersion,
      status,
      updatedResult,
      new Date().toISOString(),
    );
    if (!updated) return { status: 409, error: "OPTIMISTIC_LOCK_CONFLICT" };
    return { record: updated };
  }

  deleteById(tenantId: string, id: string): boolean {
    return this.repo.deleteById(tenantId, id);
  }

  verifyAuditChain(tenantId: string): {
    valid: boolean;
    checkedCount: number;
    brokenAtId: string | null;
  } {
    const rows = this.repo.listChronologicalByTenant(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;
    for (const row of rows) {
      if (row.prevChecksum !== expectedPrev) {
        return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
      }
      const recomputed = computeAuditChecksum(row.prevChecksum, {
        id: row.id,
        tenantId: row.tenantId,
        portalName: row.portalName,
        stepCount: row.stepCount,
        dagSha256: row.dagSha256,
        inlineErrorsParsed: row.inlineErrorsParsed,
        payloadHash: row.payloadHash,
        createdAt: row.createdAt,
      });
      if (recomputed !== row.auditChecksum) {
        return { valid: false, checkedCount: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, checkedCount: rows.length, brokenAtId: null };
  }

  getHealth() {
    return {
      featureId: F68_FEATURE_ID,
      status: "healthy",
      circuitBreakerState: this.breaker.getState(),
      recentSpans: this.spans.snapshot(5),
    };
  }

  getTenantUsage(tenantId: string): number {
    return getTenantUsageTotal(this.db, tenantId, F68_FEATURE_ID);
  }
}
