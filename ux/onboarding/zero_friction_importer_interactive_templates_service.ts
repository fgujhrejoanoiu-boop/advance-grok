import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
  evaluateBatch4FeatureFlag,
  GENESIS_CHECKSUM,
  OtelSpanRingBuffer,
  recordImmutableUsage,
  sha256Hex,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
  type CloudEventEnvelope,
  type Ses2ErrorEnvelope,
} from "../../server/prod/batch4-runtime.ts";
import {
  OnboardingProgressRepository,
  type ListOnboardingOptions,
  type ListOnboardingPage,
} from "./zero_friction_importer_interactive_templates_adapter.ts";
import {
  F19_API_BASE,
  F19_EVENT_TYPE,
  F19_FEATURE_ID,
  LCP_SLA_BUDGET_MS,
  ONBOARDING_STAGES,
  type AdvanceOnboardingStageInput,
  type CreateOnboardingSessionInput,
  type DryRunImportInput,
  type ImportedWorkflowStep,
  type InteractiveTemplateDefinition,
  type OnboardingProgressRecord,
  type OnboardingProgressResult,
  type OnboardingStage,
  type ParsedImportResult,
  type SourceFormat,
  type StageTransitionEntry,
  type TemplateId,
} from "./zero_friction_importer_interactive_templates_schema.ts";

export interface OnboardingSseFrame {
  id: string;
  event: string;
  data: unknown;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  latestChecksum: string;
  brokenRecordId?: string;
  reason?: string;
}

export interface CreateOnboardingOutcome {
  replayed: boolean;
  record: OnboardingProgressRecord;
  cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
  fallbackEnvelope?: Ses2ErrorEnvelope;
}

export interface AdvanceOnboardingOutcome {
  record: OnboardingProgressRecord;
  cloudEvent: CloudEventEnvelope<Record<string, unknown>>;
}

export interface DeleteOnboardingOutcome {
  deleted: boolean;
  id: string;
  usageLedgerImmutable: true;
}

export interface OnboardingImporterServiceDeps {
  db: DatabaseSync;
  breaker?: SlidingWindowCircuitBreaker;
  limiter?: TenantTokenBucketLimiter;
  otelBuffer?: OtelSpanRingBuffer;
  flagOverrides?: Record<string, boolean>;
}

export class OnboardingServiceError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryAfterSec?: number;
  public readonly envelope?: Ses2ErrorEnvelope;

  constructor(
    status: number,
    code: string,
    message: string,
    options?: { retryAfterSec?: number; envelope?: Ses2ErrorEnvelope },
  ) {
    super(message);
    this.name = "OnboardingServiceError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = options?.retryAfterSec;
    this.envelope = options?.envelope;
  }
}

const STAGE_COMPLETION_MAP: Readonly<Record<OnboardingStage, number>> = {
  discover: 20,
  import: 40,
  configure: 60,
  verify: 80,
  live: 100,
};

export function getStageCompletionPct(stage: OnboardingStage): number {
  return STAGE_COMPLETION_MAP[stage];
}

export function isValidStageTransition(
  currentStage: OnboardingStage,
  targetStage: OnboardingStage,
): boolean {
  const currentIdx = ONBOARDING_STAGES.indexOf(currentStage);
  const targetIdx = ONBOARDING_STAGES.indexOf(targetStage);
  return currentIdx >= 0 && targetIdx === currentIdx + 1;
}

const INTERACTIVE_TEMPLATES: readonly InteractiveTemplateDefinition[] = [
  {
    templateId: "saas-browser-bot",
    name: "SaaS Browser Automation Bot",
    category: "browser-automation",
    description: "Zero-friction authenticated browser workflow with session vault and selector self-healing.",
    estimatedSetupSeconds: 65,
    schema: {
      type: "object",
      required: ["targetUrl", "authMode"],
      properties: {
        targetUrl: { type: "string", format: "uri" },
        authMode: { type: "string", enum: ["session-cookie", "oauth2", "api-key"] },
        headless: { type: "boolean", default: true },
      },
    },
    defaultSteps: [
      {
        id: "step-1",
        order: 1,
        name: "Navigate to SaaS Portal",
        action: "browser.navigate",
        target: "https://app.example.com/login",
        metadata: { waitUntil: "networkidle" },
      },
      {
        id: "step-2",
        order: 2,
        name: "Inject Vault Credentials",
        action: "vault.fill",
        target: "#login-form",
        metadata: { zeroKnowledge: true },
      },
      {
        id: "step-3",
        order: 3,
        name: "Extract Dashboard Metrics",
        action: "dom.extract",
        target: "[data-testid='kpi-summary']",
        metadata: { retryable: true },
      },
    ],
    checklistItems: ["select-template", "verify-vault-binding", "run-dry-smoke-test"],
  },
  {
    templateId: "invoice-ocr-pipeline",
    name: "Invoice OCR & ERP Extraction Pipeline",
    category: "document-intelligence",
    description: "Ingests PDF/image invoices, extracts line items with schema validation, and syncs to ERP.",
    estimatedSetupSeconds: 85,
    schema: {
      type: "object",
      required: ["sourceBucket", "erpWebhookUrl"],
      properties: {
        sourceBucket: { type: "string" },
        erpWebhookUrl: { type: "string", format: "uri" },
        confidenceFloor: { type: "number", minimum: 0.5, maximum: 1, default: 0.92 },
      },
    },
    defaultSteps: [
      {
        id: "step-1",
        order: 1,
        name: "Fetch Incoming Invoice",
        action: "storage.fetch",
        target: "s3://invoices-inbound/",
        metadata: { mimeType: "application/pdf" },
      },
      {
        id: "step-2",
        order: 2,
        name: "Run Structured OCR",
        action: "ocr.parse",
        target: "invoice.v1",
        metadata: { confidenceFloor: 0.92 },
      },
      {
        id: "step-3",
        order: 3,
        name: "Dispatch to ERP Webhook",
        action: "http.post",
        target: "https://erp.example.com/api/v1/invoices",
        metadata: { idempotent: true },
      },
    ],
    checklistItems: ["connect-storage", "validate-ocr-schema", "verify-erp-webhook"],
  },
  {
    templateId: "support-triage-agent",
    name: "Customer Support Triage Agent",
    category: "customer-ops",
    description: "Classifies inbound tickets, retrieves policy context, and drafts SLA-compliant replies.",
    estimatedSetupSeconds: 70,
    schema: {
      type: "object",
      required: ["helpdeskProvider", "escalationQueue"],
      properties: {
        helpdeskProvider: { type: "string", enum: ["zendesk", "intercom", "linear"] },
        escalationQueue: { type: "string" },
        dlpRedaction: { type: "boolean", default: true },
      },
    },
    defaultSteps: [
      {
        id: "step-1",
        order: 1,
        name: "Ingest Inbound Ticket",
        action: "webhook.receive",
        target: "/hooks/helpdesk/ticket",
        metadata: { verifyHmac: true },
      },
      {
        id: "step-2",
        order: 2,
        name: "Classify Intent & Priority",
        action: "ai.classify",
        target: "support-triage-v1",
        metadata: { dlpEnabled: true },
      },
      {
        id: "step-3",
        order: 3,
        name: "Route or Draft Reply",
        action: "helpdesk.update",
        target: "ticket.reply",
        metadata: { humanApprovalOnP0: true },
      },
    ],
    checklistItems: ["connect-helpdesk", "enable-dlp-guardrail", "test-escalation-rule"],
  },
  {
    templateId: "compliance-audit-flow",
    name: "Compliance & Evidence Audit Flow",
    category: "governance",
    description: "Collects tamper-evident SHA-256 audit snapshots and verifies policy compliance on schedule.",
    estimatedSetupSeconds: 95,
    schema: {
      type: "object",
      required: ["framework", "evidenceTarget"],
      properties: {
        framework: { type: "string", enum: ["soc2", "iso27001", "hipaa", "gdpr"] },
        evidenceTarget: { type: "string" },
        retentionDays: { type: "integer", minimum: 30, maximum: 3650, default: 365 },
      },
    },
    defaultSteps: [
      {
        id: "step-1",
        order: 1,
        name: "Snapshot Access Policies",
        action: "policy.snapshot",
        target: "rebac.tuples",
        metadata: { signed: true },
      },
      {
        id: "step-2",
        order: 2,
        name: "Verify Audit Hash Chain",
        action: "audit.verify",
        target: "ledger.sha256",
        metadata: { failClosed: true },
      },
      {
        id: "step-3",
        order: 3,
        name: "Archive Signed Evidence Bundle",
        action: "archive.write",
        target: "vault://compliance-evidence",
        metadata: { immutable: true },
      },
    ],
    checklistItems: ["select-framework", "verify-hash-chain", "confirm-retention-policy"],
  },
  {
    templateId: "custom-import",
    name: "Custom Zero-Friction Imported Workflow",
    category: "custom",
    description: "Imports existing JSON, CSV, HAR, or OpenAPI definitions directly into executable steps.",
    estimatedSetupSeconds: 45,
    schema: {
      type: "object",
      required: ["sourceFormat"],
      properties: {
        sourceFormat: { type: "string", enum: ["json", "csv", "har", "openapi"] },
        strictValidation: { type: "boolean", default: true },
      },
    },
    defaultSteps: [
      {
        id: "step-1",
        order: 1,
        name: "Initialize Custom Workflow",
        action: "workflow.init",
        target: "custom.pipeline",
        metadata: { imported: true },
      },
    ],
    checklistItems: ["upload-source-artifact", "review-parsed-steps", "activate-workflow"],
  },
];

export function listTemplates(): readonly InteractiveTemplateDefinition[] {
  return INTERACTIVE_TEMPLATES;
}

export function getTemplateById(templateId: TemplateId): InteractiveTemplateDefinition {
  const found = INTERACTIVE_TEMPLATES.find((tpl) => tpl.templateId === templateId);
  if (!found) {
    throw new OnboardingServiceError(400, "UNKNOWN_TEMPLATE", `Unknown templateId: ${templateId}`);
  }
  return found;
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (line[i + 1] === "\"") {
          current += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === "\"") {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function toStringOrDefault(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

function parseJsonPayload(rawPayload: string): { steps: ImportedWorkflowStep[]; warnings: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "Invalid JSON payload.");
  }

  let rawItems: unknown[] = [];
  const warnings: string[] = [];

  if (Array.isArray(parsed)) {
    rawItems = parsed;
  } else if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as Record<string, unknown>;
    if (Array.isArray(record.steps)) {
      rawItems = record.steps;
    } else if (Array.isArray(record.workflows)) {
      rawItems = record.workflows;
    } else if (Array.isArray(record.items)) {
      rawItems = record.items;
    } else {
      rawItems = [record];
      warnings.push("Single JSON object wrapped as a one-step workflow.");
    }
  } else {
    throw new OnboardingServiceError(
      400,
      "IMPORT_PARSE_ERROR",
      "JSON import payload must be an object or array of step definitions.",
    );
  }

  if (rawItems.length === 0) {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "JSON import payload contains zero steps.");
  }

  const steps: ImportedWorkflowStep[] = rawItems.slice(0, 100).map((item, idx) => {
    const obj =
      typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
    const order = idx + 1;
    const id = toStringOrDefault(obj.id, `json-step-${order}`);
    const name = toStringOrDefault(obj.name ?? obj.title ?? obj.label, `JSON Step ${order}`);
    const action = toStringOrDefault(obj.action ?? obj.type ?? obj.method, "workflow.execute");
    const target = toStringOrDefault(obj.target ?? obj.url ?? obj.endpoint, "default");

    return {
      id,
      order,
      name,
      action,
      target,
      metadata: {
        sourceFormat: "json",
        fieldCount: Object.keys(obj).length,
      },
    };
  });

  return { steps, warnings };
}

function parseCsvPayload(rawPayload: string): { steps: ImportedWorkflowStep[]; warnings: string[] } {
  const lines = rawPayload
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2) {
    throw new OnboardingServiceError(
      400,
      "IMPORT_PARSE_ERROR",
      "CSV import payload must contain a header row and at least one data row.",
    );
  }

  const headers = parseCsvLine(lines[0] ?? "").map((h) => h.toLowerCase());
  if (headers.every((h) => h.length === 0)) {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "CSV header row is empty.");
  }

  const warnings: string[] = [];
  const steps: ImportedWorkflowStep[] = [];

  for (let rowIndex = 1; rowIndex < lines.length && steps.length < 100; rowIndex += 1) {
    const values = parseCsvLine(lines[rowIndex] ?? "");
    if (values.length !== headers.length) {
      warnings.push(`Row ${rowIndex + 1} column count (${values.length}) differed from header (${headers.length}).`);
    }
    const rowMap: Record<string, string> = {};
    for (let col = 0; col < headers.length; col += 1) {
      const key = headers[col];
      if (key) {
        rowMap[key] = values[col] ?? "";
      }
    }

    const order = steps.length + 1;
    const name = toStringOrDefault(
      rowMap.name ?? rowMap.title ?? rowMap.step,
      `CSV Row ${order}`,
    );
    const action = toStringOrDefault(
      rowMap.action ?? rowMap.method ?? rowMap.type,
      "csv.row.process",
    );
    const target = toStringOrDefault(
      rowMap.target ?? rowMap.url ?? rowMap.endpoint ?? rowMap.resource,
      `row:${order}`,
    );

    steps.push({
      id: toStringOrDefault(rowMap.id, `csv-step-${order}`),
      order,
      name,
      action,
      target,
      metadata: {
        sourceFormat: "csv",
        columnCount: headers.length,
      },
    });
  }

  if (steps.length === 0) {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "CSV payload produced zero workflow steps.");
  }

  return { steps, warnings };
}

function parseHarPayload(rawPayload: string): { steps: ImportedWorkflowStep[]; warnings: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "Invalid HAR JSON payload.");
  }

  if (typeof parsed !== "object" || parsed === null || !("log" in parsed)) {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "HAR payload missing top-level 'log' object.");
  }

  const logObj = (parsed as { log: unknown }).log;
  if (typeof logObj !== "object" || logObj === null || !("entries" in logObj)) {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "HAR payload missing 'log.entries' array.");
  }

  const entries = (logObj as { entries: unknown }).entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "HAR 'log.entries' must be a non-empty array.");
  }

  const warnings: string[] = [];
  const steps: ImportedWorkflowStep[] = [];

  for (let i = 0; i < entries.length && steps.length < 100; i += 1) {
    const entry = entries[i];
    if (typeof entry !== "object" || entry === null || !("request" in entry)) {
      warnings.push(`Skipped HAR entry ${i + 1} without request object.`);
      continue;
    }
    const reqObj = (entry as { request: unknown }).request;
    if (typeof reqObj !== "object" || reqObj === null) {
      warnings.push(`Skipped HAR entry ${i + 1} with invalid request object.`);
      continue;
    }
    const reqRecord = reqObj as Record<string, unknown>;
    const method = toStringOrDefault(reqRecord.method, "GET").toUpperCase();
    const url = toStringOrDefault(reqRecord.url, "");
    if (!url) {
      warnings.push(`Skipped HAR entry ${i + 1} with empty request URL.`);
      continue;
    }

    const order = steps.length + 1;
    const headersCount = Array.isArray(reqRecord.headers) ? reqRecord.headers.length : 0;
    steps.push({
      id: `har-step-${order}`,
      order,
      name: `${method} ${url}`,
      action: `http.${method.toLowerCase()}`,
      target: url,
      metadata: {
        sourceFormat: "har",
        httpMethod: method,
        headerCount: headersCount,
      },
    });
  }

  if (steps.length === 0) {
    throw new OnboardingServiceError(
      400,
      "IMPORT_PARSE_ERROR",
      "HAR payload contained no valid HTTP request entries.",
    );
  }

  return { steps, warnings };
}

const OPENAPI_HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const;

function parseOpenApiPayload(rawPayload: string): { steps: ImportedWorkflowStep[]; warnings: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "Invalid OpenAPI JSON payload.");
  }

  if (typeof parsed !== "object" || parsed === null || !("paths" in parsed)) {
    throw new OnboardingServiceError(
      400,
      "IMPORT_PARSE_ERROR",
      "OpenAPI payload missing top-level 'paths' object.",
    );
  }

  const pathsObj = (parsed as { paths: unknown }).paths;
  if (typeof pathsObj !== "object" || pathsObj === null || Array.isArray(pathsObj)) {
    throw new OnboardingServiceError(400, "IMPORT_PARSE_ERROR", "OpenAPI 'paths' must be an object.");
  }

  const warnings: string[] = [];
  const steps: ImportedWorkflowStep[] = [];
  const sortedPaths = Object.keys(pathsObj as Record<string, unknown>).sort();

  for (const pathKey of sortedPaths) {
    const pathItem = (pathsObj as Record<string, unknown>)[pathKey];
    if (typeof pathItem !== "object" || pathItem === null) {
      continue;
    }
    const itemRecord = pathItem as Record<string, unknown>;
    for (const method of OPENAPI_HTTP_METHODS) {
      const op = itemRecord[method];
      if (typeof op !== "object" || op === null) {
        continue;
      }
      if (steps.length >= 100) {
        break;
      }
      const opRecord = op as Record<string, unknown>;
      const order = steps.length + 1;
      const operationId = toStringOrDefault(
        opRecord.operationId,
        `${method}_${pathKey.replace(/[^a-zA-Z0-9]+/g, "_")}`,
      );
      const summary = toStringOrDefault(
        opRecord.summary ?? opRecord.operationId,
        `${method.toUpperCase()} ${pathKey}`,
      );

      steps.push({
        id: `openapi-step-${order}`,
        order,
        name: summary,
        action: `http.${method}`,
        target: pathKey,
        metadata: {
          sourceFormat: "openapi",
          httpMethod: method.toUpperCase(),
          operationId,
        },
      });
    }
  }

  if (steps.length === 0) {
    throw new OnboardingServiceError(
      400,
      "IMPORT_PARSE_ERROR",
      "OpenAPI payload contained no valid path operations.",
    );
  }

  return { steps, warnings };
}

export function parseImportPayload(
  sourceFormat: SourceFormat,
  rawPayload: string,
): ParsedImportResult {
  let extracted: { steps: ImportedWorkflowStep[]; warnings: string[] };

  switch (sourceFormat) {
    case "json":
      extracted = parseJsonPayload(rawPayload);
      break;
    case "csv":
      extracted = parseCsvPayload(rawPayload);
      break;
    case "har":
      extracted = parseHarPayload(rawPayload);
      break;
    case "openapi":
      extracted = parseOpenApiPayload(rawPayload);
      break;
  }

  const importDigest = sha256Hex(
    canonicalJson({
      sourceFormat,
      steps: extracted.steps,
    }),
  );

  return {
    sourceFormat,
    stepCount: extracted.steps.length,
    steps: extracted.steps,
    importDigest,
    warnings: extracted.warnings,
  };
}

export class OnboardingImporterService {
  private readonly db: DatabaseSync;
  private readonly repo: OnboardingProgressRepository;
  private readonly breaker: SlidingWindowCircuitBreaker;
  private readonly limiter: TenantTokenBucketLimiter;
  private readonly otelBuffer: OtelSpanRingBuffer;
  private readonly flagOverrides?: Record<string, boolean>;

  constructor(deps: OnboardingImporterServiceDeps) {
    this.db = deps.db;
    this.repo = new OnboardingProgressRepository(deps.db);
    this.breaker = deps.breaker ?? new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.limiter = deps.limiter ?? new TenantTokenBucketLimiter(30, 10);
    this.otelBuffer = deps.otelBuffer ?? new OtelSpanRingBuffer(1_000);
    this.flagOverrides = deps.flagOverrides;
  }

  private getFeatureFlags(): Record<string, boolean> {
    return {
      "r15.f19.progressive_onboarding_fsm": evaluateBatch4FeatureFlag(
        "r15.f19.progressive_onboarding_fsm",
        this.flagOverrides,
      ),
      "r15.f19.zero_friction_har_importer": evaluateBatch4FeatureFlag(
        "r15.f19.zero_friction_har_importer",
        this.flagOverrides,
      ),
    };
  }

  private enforceRateLimit(tenantId: string): void {
    const verdict = this.limiter.consume(tenantId, 1);
    if (!verdict.allowed) {
      throw new OnboardingServiceError(
        429,
        "RATE_LIMIT_EXCEEDED",
        `Rate limit exceeded for tenant ${tenantId}. Retry after ${verdict.retryAfterSec}s.`,
        { retryAfterSec: verdict.retryAfterSec },
      );
    }
  }

  public health(): Record<string, unknown> {
    const circuitState = this.breaker.getState();
    return {
      featureId: F19_FEATURE_ID,
      status: circuitState === "open" ? "degraded" : "healthy",
      circuitState,
      lcpBudgetMs: LCP_SLA_BUDGET_MS,
      templateCount: INTERACTIVE_TEMPLATES.length,
      otelSpanCount: this.otelBuffer.size(),
      otelSpanCapacity: this.otelBuffer.maxCapacity(),
      featureFlags: this.getFeatureFlags(),
    };
  }

  public listTemplates(): readonly InteractiveTemplateDefinition[] {
    return listTemplates();
  }

  public previewImport(tenantId: string, input: DryRunImportInput): ParsedImportResult {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const flags = this.getFeatureFlags();
    if (input.sourceFormat === "har" && !flags["r15.f19.zero_friction_har_importer"]) {
      throw new OnboardingServiceError(
        503,
        "HAR_IMPORTER_DISABLED",
        "HAR zero-friction importer is disabled by feature flag.",
      );
    }

    const parsed = parseImportPayload(input.sourceFormat, input.rawPayload);
    const durationMs = Math.max(0, Date.now() - startedAt);

    this.otelBuffer.record({
      featureId: F19_FEATURE_ID,
      tenantId,
      operation: "import.preview",
      durationMs,
      status: "ok",
      attributes: {
        source_format: input.sourceFormat,
        step_count: parsed.stepCount,
      },
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F19_FEATURE_ID,
      operation: "import.preview",
      units: 1,
      latencyMs: durationMs,
    });

    return parsed;
  }

  public createSession(
    tenantId: string,
    actorId: string,
    input: CreateOnboardingSessionInput,
  ): CreateOnboardingOutcome {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const payloadHash = sha256Hex(canonicalJson(input));
    const existing = this.repo.findByIdempotencyKey(tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new OnboardingServiceError(
          409,
          "IDEMPOTENCY_CONFLICT",
          `Idempotency key '${input.idempotencyKey}' was already used with a different payload.`,
        );
      }

      const replayEvent = buildCloudEvent(F19_EVENT_TYPE, F19_API_BASE, tenantId, {
        eventKind: "onboarding.session.replayed",
        sessionId: existing.id,
        templateId: existing.templateId,
        currentStage: existing.currentStage,
        completionPct: existing.completionPct,
      });

      return {
        replayed: true,
        record: existing,
        cloudEvent: replayEvent,
        fallbackEnvelope: existing.result.fallbackEnvelope,
      };
    }

    const template = getTemplateById(input.templateId);
    const flags = this.getFeatureFlags();
    const lcpWithinSla = input.lcpMs < LCP_SLA_BUDGET_MS;

    let importedSteps: ImportedWorkflowStep[] = template.defaultSteps.map((step) => ({
      ...step,
      metadata: { ...step.metadata },
    }));
    let importDigest = sha256Hex(
      canonicalJson({ sourceFormat: input.sourceFormat, steps: importedSteps }),
    );
    let degradedFallbackUsed = false;
    let fallbackEnvelope: Ses2ErrorEnvelope | undefined;

    if (input.simulateImporterDegraded || !this.breaker.allowRequest()) {
      if (input.simulateImporterDegraded) {
        this.breaker.recordFailure();
      }
      degradedFallbackUsed = true;
      fallbackEnvelope = buildSes2ErrorEnvelope(
        "OWN19_UX",
        "Zero-friction importer upstream degraded; fell back to starter template default steps.",
        {
          retryable: true,
          degradedFallbackUsed: true,
        },
      );
    } else if (input.rawPayload !== undefined) {
      if (input.sourceFormat === "har" && !flags["r15.f19.zero_friction_har_importer"]) {
        throw new OnboardingServiceError(
          503,
          "HAR_IMPORTER_DISABLED",
          "HAR zero-friction importer is disabled by feature flag.",
        );
      }
      const parsed = parseImportPayload(input.sourceFormat, input.rawPayload);
      importedSteps = parsed.steps;
      importDigest = parsed.importDigest;
      this.breaker.recordSuccess();
    } else {
      this.breaker.recordSuccess();
    }

    const nowIso = new Date().toISOString();
    const initialStage: OnboardingStage = "discover";
    const initialPct = getStageCompletionPct(initialStage);
    const immutableStatus = degradedFallbackUsed ? "degraded_fallback" : "active";

    const stageHistory: StageTransitionEntry[] = [
      {
        stage: initialStage,
        completionPct: initialPct,
        transitionedAt: nowIso,
        actorId,
      },
    ];

    const result: OnboardingProgressResult = {
      templateId: template.templateId,
      templateName: template.name,
      sourceFormat: input.sourceFormat,
      importedSteps,
      importDigest,
      completedChecklistItems: [],
      lcpMs: input.lcpMs,
      lcpBudgetMs: LCP_SLA_BUDGET_MS,
      lcpWithinSla,
      lifecycleState: "in_progress",
      stageHistory,
      degradedFallbackUsed,
      ...(fallbackEnvelope ? { fallbackEnvelope } : {}),
      featureFlags: flags,
    };

    const prevChecksum = this.repo.getLatestChecksum(tenantId);
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      immutableStatus,
    );

    const record: OnboardingProgressRecord = {
      id: `onb_${randomUUID()}`,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      templateId: template.templateId,
      currentStage: initialStage,
      completionPct: initialPct,
      status: immutableStatus,
      version: 1,
      payload: input,
      result,
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.repo.insert(record);

    const durationMs = Math.max(0, Date.now() - startedAt);
    this.otelBuffer.record({
      featureId: F19_FEATURE_ID,
      tenantId,
      operation: "onboarding.create",
      durationMs,
      status: degradedFallbackUsed ? "degraded" : "ok",
      attributes: {
        template_id: template.templateId,
        source_format: input.sourceFormat,
        lcp_ms: input.lcpMs,
        lcp_within_sla: lcpWithinSla,
        step_count: importedSteps.length,
        degraded_fallback_used: degradedFallbackUsed,
      },
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F19_FEATURE_ID,
      operation: "onboarding.create",
      units: Math.max(1, importedSteps.length),
      latencyMs: durationMs,
    });

    const cloudEvent = buildCloudEvent(F19_EVENT_TYPE, F19_API_BASE, tenantId, {
      eventKind: "onboarding.session.created",
      sessionId: record.id,
      templateId: record.templateId,
      currentStage: record.currentStage,
      completionPct: record.completionPct,
      lcpWithinSla,
      degradedFallbackUsed,
    });

    return {
      replayed: false,
      record,
      cloudEvent,
      fallbackEnvelope,
    };
  }

  public listSessions(tenantId: string, options?: ListOnboardingOptions): ListOnboardingPage {
    return this.repo.listByTenant(tenantId, options);
  }

  public getSession(tenantId: string, id: string): OnboardingProgressRecord {
    const found = this.repo.findById(tenantId, id);
    if (!found) {
      throw new OnboardingServiceError(404, "NOT_FOUND", `Onboarding session '${id}' not found.`);
    }
    return found;
  }

  public advanceStage(
    tenantId: string,
    actorId: string,
    id: string,
    input: AdvanceOnboardingStageInput,
  ): AdvanceOnboardingOutcome {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const existing = this.repo.findById(tenantId, id);
    if (!existing) {
      throw new OnboardingServiceError(404, "NOT_FOUND", `Onboarding session '${id}' not found.`);
    }

    if (existing.version !== input.expectedVersion) {
      throw new OnboardingServiceError(
        409,
        "OPTIMISTIC_LOCK_CONFLICT",
        `Version conflict for onboarding session '${id}': expected ${input.expectedVersion}, actual ${existing.version}.`,
      );
    }

    const flags = this.getFeatureFlags();
    if (
      flags["r15.f19.progressive_onboarding_fsm"] &&
      !isValidStageTransition(existing.currentStage, input.targetStage)
    ) {
      throw new OnboardingServiceError(
        409,
        "INVALID_STAGE_TRANSITION",
        `Invalid progressive stage transition from '${existing.currentStage}' to '${input.targetStage}'.`,
      );
    }

    const nextPct = getStageCompletionPct(input.targetStage);
    const nowIso = new Date().toISOString();
    const mergedChecklist = input.completedChecklistItems
      ? Array.from(new Set([...existing.result.completedChecklistItems, ...input.completedChecklistItems]))
      : existing.result.completedChecklistItems;

    const updatedResult: OnboardingProgressResult = {
      ...existing.result,
      completedChecklistItems: mergedChecklist,
      lifecycleState: input.targetStage === "live" ? "completed" : "in_progress",
      stageHistory: [
        ...existing.result.stageHistory,
        {
          stage: input.targetStage,
          completionPct: nextPct,
          transitionedAt: nowIso,
          actorId,
        },
      ],
    };

    const updated = this.repo.updateWithOptimisticLock({
      id,
      tenantId,
      expectedVersion: input.expectedVersion,
      currentStage: input.targetStage,
      completionPct: nextPct,
      result: updatedResult,
      updatedAt: nowIso,
    });

    if (!updated) {
      throw new OnboardingServiceError(
        409,
        "OPTIMISTIC_LOCK_CONFLICT",
        `Concurrent modification detected for onboarding session '${id}'.`,
      );
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    this.otelBuffer.record({
      featureId: F19_FEATURE_ID,
      tenantId,
      operation: "onboarding.advance_stage",
      durationMs,
      status: "ok",
      attributes: {
        from_stage: existing.currentStage,
        to_stage: updated.currentStage,
        completion_pct: updated.completionPct,
      },
    });

    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F19_FEATURE_ID,
      operation: "onboarding.advance_stage",
      units: 1,
      latencyMs: durationMs,
    });

    const cloudEvent = buildCloudEvent(F19_EVENT_TYPE, F19_API_BASE, tenantId, {
      eventKind: "onboarding.stage.advanced",
      sessionId: updated.id,
      fromStage: existing.currentStage,
      currentStage: updated.currentStage,
      completionPct: updated.completionPct,
      version: updated.version,
    });

    return { record: updated, cloudEvent };
  }

  public deleteSession(tenantId: string, id: string): DeleteOnboardingOutcome {
    const startedAt = Date.now();
    this.enforceRateLimit(tenantId);

    const deleted = this.repo.deleteById(tenantId, id);
    if (!deleted) {
      throw new OnboardingServiceError(404, "NOT_FOUND", `Onboarding session '${id}' not found.`);
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    this.otelBuffer.record({
      featureId: F19_FEATURE_ID,
      tenantId,
      operation: "onboarding.delete",
      durationMs,
      status: "ok",
      attributes: { session_id: id },
    });

    return {
      deleted: true,
      id,
      usageLedgerImmutable: true,
    };
  }

  public verifyAuditChain(tenantId: string): AuditChainVerificationResult {
    const startedAt = Date.now();
    const records = this.repo.listAllForAudit(tenantId);
    let expectedPrev = GENESIS_CHECKSUM;

    for (const record of records) {
      if (record.prevChecksum !== expectedPrev) {
        return {
          valid: false,
          checkedCount: records.length,
          latestChecksum: expectedPrev,
          brokenRecordId: record.id,
          reason: `prev_checksum mismatch on record ${record.id}.`,
        };
      }

      const recomputed = computeAuditChecksum(
        record.prevChecksum,
        record.tenantId,
        record.idempotencyKey,
        record.payloadHash,
        record.status,
      );

      if (recomputed !== record.auditChecksum) {
        return {
          valid: false,
          checkedCount: records.length,
          latestChecksum: expectedPrev,
          brokenRecordId: record.id,
          reason: `audit_checksum tamper detected on record ${record.id}.`,
        };
      }

      expectedPrev = record.auditChecksum;
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    this.otelBuffer.record({
      featureId: F19_FEATURE_ID,
      tenantId,
      operation: "audit.verify",
      durationMs,
      status: "ok",
      attributes: { checked_count: records.length, valid: true },
    });

    return {
      valid: true,
      checkedCount: records.length,
      latestChecksum: expectedPrev,
    };
  }

  public buildSseFrames(tenantId: string, id: string): OnboardingSseFrame[] {
    const record = this.getSession(tenantId, id);
    const frames: OnboardingSseFrame[] = record.result.stageHistory.map((entry, idx) => ({
      id: `${record.id}-stage-${idx + 1}`,
      event: "onboarding.stage",
      data: {
        sessionId: record.id,
        templateId: record.templateId,
        stage: entry.stage,
        completionPct: entry.completionPct,
        transitionedAt: entry.transitionedAt,
      },
    }));

    frames.push({
      id: `${record.id}-snapshot`,
      event: "onboarding.snapshot",
      data: {
        sessionId: record.id,
        currentStage: record.currentStage,
        completionPct: record.completionPct,
        version: record.version,
        lcpMs: record.result.lcpMs,
        lcpWithinSla: record.result.lcpWithinSla,
        lifecycleState: record.result.lifecycleState,
      },
    });

    return frames;
  }
}
