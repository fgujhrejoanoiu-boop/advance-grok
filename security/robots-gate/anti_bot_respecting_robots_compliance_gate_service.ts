import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildCloudEvent,
  buildSes2ErrorEnvelope,
  canonicalJson,
  computeAuditChecksum,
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
} from "../../server/prod/batch11-runtime.ts";
import { RobotsComplianceGateRepository } from "./anti_bot_respecting_robots_compliance_gate_adapter.ts";
import {
  F51_CONTRACT,
  F51_EVENT_TYPE,
  F51_FEATURE_ID,
  type CreateRobotsGateInput,
  type RobotsGateRecord,
} from "./anti_bot_respecting_robots_compliance_gate_schema.ts";

export interface ParsedRobotsPolicy {
  disallowedPaths: string[];
  allowedPaths: string[];
  crawlDelaySeconds: number | null;
}

export function parseRobotsTxt(robotsTxt: string, userAgent: string): ParsedRobotsPolicy {
  const disallowedPaths: string[] = [];
  const allowedPaths: string[] = [];
  let crawlDelaySeconds: number | null = null;
  let active = false;
  const uaLower = userAgent.toLowerCase();

  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.split("#")[0].trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      const v = val.toLowerCase();
      active = v === "*" || v === uaLower;
    } else if (active && key === "disallow" && val.length > 0) {
      disallowedPaths.push(val);
    } else if (active && key === "allow" && val.length > 0) {
      allowedPaths.push(val);
    } else if (active && key === "crawl-delay") {
      const parsed = Number(val);
      if (Number.isFinite(parsed) && parsed > 0) {
        crawlDelaySeconds = parsed;
      }
    }
  }
  return { disallowedPaths, allowedPaths, crawlDelaySeconds };
}

export function isPathAllowedByRobots(path: string, policy: ParsedRobotsPolicy): boolean {
  let longestDisallow = -1;
  for (const rule of policy.disallowedPaths) {
    if (path.startsWith(rule) && rule.length > longestDisallow) {
      longestDisallow = rule.length;
    }
  }
  let longestAllow = -1;
  for (const rule of policy.allowedPaths) {
    if (path.startsWith(rule) && rule.length > longestAllow) {
      longestAllow = rule.length;
    }
  }
  if (longestDisallow === -1) return true;
  return longestAllow >= longestDisallow;
}

export class RobotsComplianceGateService {
  private readonly db: DatabaseSync;
  private readonly repo: RobotsComplianceGateRepository;
  private readonly circuitBreaker: SlidingWindowCircuitBreaker;
  private readonly rateLimiter: TenantTokenBucketLimiter;
  private readonly spanBuffer: OtelSpanRingBuffer;
  private readonly env: Record<string, string | undefined>;

  constructor(
    db: DatabaseSync,
    options?: { env?: Record<string, string | undefined>; rateLimitCapacity?: number },
  ) {
    this.db = db;
    this.repo = new RobotsComplianceGateRepository(db);
    this.circuitBreaker = new SlidingWindowCircuitBreaker(5, 30_000, 15_000);
    this.rateLimiter = new TenantTokenBucketLimiter(options?.rateLimitCapacity ?? 60, 1);
    this.spanBuffer = new OtelSpanRingBuffer(1000);
    this.env = options?.env ?? process.env;
  }

  private getSigningSecret(): string {
    return getValidatedSigningSecret("ADVANCE_GROK_SIGNING_SECRET", this.env);
  }

  signReceipt(tenantId: string, targetDomain: string, targetPath: string, allowed: boolean): string {
    return hmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${targetDomain.toLowerCase()}:${targetPath}:${allowed ? "allow" : "deny"}`,
    );
  }

  verifyReceipt(
    tenantId: string,
    targetDomain: string,
    targetPath: string,
    allowed: boolean,
    receiptHex: string,
  ): boolean {
    return verifyHmacSha256Hex(
      this.getSigningSecret(),
      `${tenantId}:${targetDomain.toLowerCase()}:${targetPath}:${allowed ? "allow" : "deny"}`,
      receiptHex,
    );
  }

  evaluateGate(
    tenantId: string,
    input: CreateRobotsGateInput,
  ):
    | {
        status: 201 | 200;
        replayed: boolean;
        record: RobotsGateRecord;
        event: CloudEventEnvelope<Record<string, unknown>>;
      }
    | { status: 400 | 403 | 409 | 429 | 503; error: string; ses2?: Ses2ErrorEnvelope } {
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
        event: buildCloudEvent(F51_EVENT_TYPE, `/tenants/${tenantId}/${F51_FEATURE_ID}`, tenantId, {
          id: existing.id,
          replayed: true,
        }),
      };
    }

    if (!this.circuitBreaker.allowRequest()) {
      return {
        status: 503,
        error: "ROBOTS_GATE_CIRCUIT_OPEN",
        ses2: buildSes2ErrorEnvelope(
          "CIRCUIT_OPEN",
          "Robots compliance gate circuit breaker is open",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    if (input.simulateFailure) {
      this.circuitBreaker.recordFailure();
      return {
        status: 503,
        error: "ROBOTS_FETCH_FAILED",
        ses2: buildSes2ErrorEnvelope(
          "UPSTREAM_ERROR",
          "Simulated robots.txt policy fetch failure",
          { retryable: true, degradedFallbackUsed: true },
        ),
      };
    }

    this.circuitBreaker.recordSuccess();

    const domainLower = input.targetDomain.trim().toLowerCase();
    const authorized = input.authorizedDomains.some(
      (d) => d.trim().toLowerCase() === domainLower,
    );
    const policy = parseRobotsTxt(input.robotsTxt, F51_CONTRACT.userAgent);
    const robotsAllowed = isPathAllowedByRobots(input.targetPath, policy);
    const crawlDelayCapRps =
      policy.crawlDelaySeconds !== null ? 1 / policy.crawlDelaySeconds : F51_CONTRACT.maxDefaultRps;
    const enforcedRps = Number(
      Math.min(input.requestedRps, crawlDelayCapRps, F51_CONTRACT.maxDefaultRps).toFixed(3),
    );

    let allowed = true;
    let humanAuthRequired = false;
    let status = "allowed";
    let blockReason: string | null = null;

    if (!authorized) {
      allowed = false;
      humanAuthRequired = true;
      status = "blocked_unauthorized_domain";
      blockReason = "DOMAIN_NOT_AUTHORIZED";
    } else if (!input.tosAutomatedAccessAllowed) {
      allowed = false;
      humanAuthRequired = true;
      status = "human_auth_required";
      blockReason = "TOS_AUTOMATED_ACCESS_DISALLOWED";
    } else if (!robotsAllowed) {
      allowed = false;
      humanAuthRequired = true;
      status = "blocked_robots";
      blockReason = "ROBOTS_TXT_DISALLOWED";
    }

    const durationMs = Math.max(0.1, Number((performance.now() - startMs).toFixed(2)));
    const gateReceiptHmac = this.signReceipt(tenantId, domainLower, input.targetPath, allowed);
    const now = new Date().toISOString();
    const id = `f51-${randomUUID()}`;
    const prevChecksum = this.repo.getLatestChecksum(tenantId) ?? GENESIS_CHECKSUM;
    const auditChecksum = computeAuditChecksum(
      prevChecksum,
      tenantId,
      input.idempotencyKey,
      payloadHash,
      status,
    );

    const record: RobotsGateRecord = {
      id,
      tenantId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      targetDomain: domainLower,
      targetPath: input.targetPath,
      allowed,
      enforcedRps,
      humanAuthRequired,
      gateReceiptHmac,
      status,
      version: 1,
      payload: input as unknown as Record<string, unknown>,
      result: {
        authorizedDomain: authorized,
        robotsAllowed,
        tosAutomatedAccessAllowed: input.tosAutomatedAccessAllowed,
        crawlDelaySeconds: policy.crawlDelaySeconds,
        enforcedRps,
        humanAuthRequired,
        blockReason,
        initialStatus: status,
      },
      prevChecksum,
      auditChecksum,
      degradedFallbackUsed: false,
      createdAt: now,
      updatedAt: now,
    };

    this.repo.insert(record);
    recordImmutableUsage(this.db, {
      tenantId,
      featureId: F51_FEATURE_ID,
      operation: "r15.f51.robots_gate.evaluate",
      units: 1,
      latencyMs: durationMs,
    });
    this.spanBuffer.record({
      featureId: F51_FEATURE_ID,
      operation: "r15.f51.robots_gate.evaluate",
      tenantId,
      status: "ok",
      durationMs,
      attributes: { targetDomain: domainLower, allowed, enforcedRps },
    });

    return {
      status: 201,
      replayed: false,
      record,
      event: buildCloudEvent(F51_EVENT_TYPE, `/tenants/${tenantId}/${F51_FEATURE_ID}`, tenantId, {
        id,
        targetDomain: domainLower,
        allowed,
        status,
      }),
    };
  }

  getById(tenantId: string, id: string): RobotsGateRecord | null {
    return this.repo.findById(tenantId, id);
  }

  listByTenant(
    tenantId: string,
    limit: number,
    cursor?: string,
  ): { items: RobotsGateRecord[]; nextCursor: string | null } {
    return this.repo.listByTenant(tenantId, limit, cursor);
  }

  updateStatus(
    tenantId: string,
    id: string,
    expectedVersion: number,
    status: string,
    complianceNotes?: string,
  ): { record: RobotsGateRecord } | { status: 404 | 409; error: string } {
    const existing = this.repo.findById(tenantId, id);
    if (!existing) return { status: 404, error: "NOT_FOUND" };
    if (existing.version !== expectedVersion) {
      return { status: 409, error: "VERSION_CONFLICT" };
    }
    const nextResult: Record<string, unknown> = {
      ...existing.result,
      ...(complianceNotes !== undefined ? { complianceNotes } : {}),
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
        typeof row.result.initialStatus === "string" ? row.result.initialStatus : row.status;
      const recomputed = computeAuditChecksum(
        expectedPrev,
        row.tenantId,
        row.idempotencyKey,
        row.payloadHash,
        initialStatus,
      );
      if (recomputed !== row.auditChecksum) {
        return { valid: false, count: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.auditChecksum;
    }
    return { valid: true, count: rows.length, brokenAtId: null };
  }

  getHealth(): Record<string, unknown> {
    return {
      featureId: F51_FEATURE_ID,
      status: "ok",
      maxDefaultRps: F51_CONTRACT.maxDefaultRps,
      circuitBreakerOpen: !this.circuitBreaker.allowRequest(),
      recentSpans: this.spanBuffer.snapshot(5).length,
    };
  }
}
