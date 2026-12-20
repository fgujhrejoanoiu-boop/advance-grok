import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GENESIS_CHECKSUM,
  getTenantUsageTotal,
  openBatch2Db,
  SlidingWindowCircuitBreaker,
  TenantTokenBucketLimiter,
} from "../../server/prod/batch2-runtime.ts";
import { PASS, type RouteContext, type RouteHandler } from "../../server/routes/pass.ts";
import { createRebacTenantIsolationRoute } from "../../server/routes/r22-authzed-rebac-tenant-isolation.ts";
import { provisionApiKey } from "../../server/security/tenant-auth-guard.ts";
import {
  F09_ALIAS_BASE,
  F09_API_BASE,
  F09_EVENT_TYPE,
  F09_FEATURE_ID,
} from "./r22_authzed_rebac_tenant_isolation_schema.ts";

interface MockResponseState {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
  bodyJson: unknown;
}

function createMockRequest(headers: Record<string, string>, body?: unknown): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage;
  emitter.headers = headers;
  const serialized = body === undefined ? "" : JSON.stringify(body);
  queueMicrotask(() => {
    if (serialized.length > 0) {
      emitter.emit("data", Buffer.from(serialized, "utf8"));
    }
    emitter.emit("end");
  });
  return emitter;
}

function createMockResponse(): { res: ServerResponse; state: MockResponseState } {
  const state: MockResponseState = {
    status: 0,
    headers: {},
    bodyText: "",
    bodyJson: undefined,
  };

  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      state.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
      return this;
    },
    getHeader(name: string) {
      return state.headers[name.toLowerCase()];
    },
    writeHead(statusCode: number, hdrs?: Record<string, string>) {
      state.status = statusCode;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          state.headers[k.toLowerCase()] = v;
        }
      }
      (this as unknown as { headersSent: boolean }).headersSent = true;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        state.bodyText += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      if (state.bodyText.length > 0) {
        try {
          state.bodyJson = JSON.parse(state.bodyText);
        } catch {
          state.bodyJson = state.bodyText;
        }
      }
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  return { res, state };
}

async function invokeRoute(
  handler: RouteHandler,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ passed: boolean; state: MockResponseState }> {
  const req = createMockRequest(options.headers ?? {}, options.body);
  const { res, state } = createMockResponse();
  const url = new URL(`http://127.0.0.1${options.path}`);

  const ctx: RouteContext = {
    req,
    res,
    url,
    path: url.pathname,
    method: options.method,
    auth: { kind: "loopback", scopes: ["client"] },
    json(targetRes: ServerResponse, status: number, payload: unknown) {
      targetRes.writeHead(status, { "content-type": "application/json" });
      targetRes.end(JSON.stringify(payload));
    },
    async readBody() {
      return options.body ?? {};
    },
  };

  const out = await handler(ctx);
  return { passed: out === PASS, state };
}

describe("R15-F09 R22 Authzed ReBAC & Tenant Isolation", () => {
  let db: DatabaseSync;
  let route: RouteHandler;
  let tenantAKey: string;
  let tenantBKey: string;
  let readOnlyKey: string;

  beforeEach(() => {
    db = openBatch2Db(":memory:");
    route = createRebacTenantIsolationRoute({
      db,
      breaker: new SlidingWindowCircuitBreaker(2, 30_000, 15_000),
      limiter: new TenantTokenBucketLimiter(50, 10),
    });

    tenantAKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "actor-alpha",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    tenantBKey = provisionApiKey(db, {
      tenantId: "tenant-beta",
      actorId: "actor-beta",
      roles: ["operator"],
      permissions: ["r15:read", "r15:write"],
    }).rawKey;

    readOnlyKey = provisionApiKey(db, {
      tenantId: "tenant-alpha",
      actorId: "viewer-alpha",
      roles: ["member"],
      permissions: ["r15:read"],
    }).rawKey;
  });

  afterEach(() => {
    db.close();
  });

  it("supports live SQLite CRUD lifecycle, SHA-256 audit checksum chain, and CloudEvent envelope", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-crud-0001",
        objectType: "workspace",
        objectId: "ws-101",
        relation: "operator",
        subjectType: "user",
        subjectId: "alice",
      },
    });

    expect(createRes.passed).toBe(false);
    expect(createRes.state.status).toBe(201);
    const created = createRes.state.bodyJson as {
      replayed: boolean;
      record: {
        id: string;
        tupleKey: string;
        decision: string;
        status: string;
        version: number;
        prevChecksum: string;
        auditChecksum: string;
      };
      event: { specversion: string; type: string; subject: string };
    };
    expect(created.replayed).toBe(false);
    expect(created.record.tupleKey).toBe("workspace:ws-101#operator@user:alice");
    expect(created.record.decision).toBe("allow");
    expect(created.record.status).toBe("active");
    expect(created.record.version).toBe(1);
    expect(created.record.prevChecksum).toBe(GENESIS_CHECKSUM);
    expect(created.record.auditChecksum).toMatch(/^[a-f0-9]{64}$/);
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F09_EVENT_TYPE);
    expect(created.event.subject).toBe("tenant/tenant-alpha");

    const listRes = await invokeRoute(route, {
      method: "GET",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listRes.state.status).toBe(200);
    const listed = listRes.state.bodyJson as { records: Array<{ id: string }> };
    expect(listed.records).toHaveLength(1);
    expect(listed.records[0]?.id).toBe(created.record.id);

    const getRes = await invokeRoute(route, {
      method: "GET",
      path: `${F09_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(getRes.state.status).toBe(200);

    const patchRes = await invokeRoute(route, {
      method: "PATCH",
      path: `${F09_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
      body: {
        expectedVersion: 1,
        decision: "revoked",
        status: "revoked",
      },
    });
    expect(patchRes.state.status).toBe(200);
    const patched = patchRes.state.bodyJson as {
      record: { version: number; decision: string; status: string; prevChecksum: string; auditChecksum: string };
    };
    expect(patched.record.version).toBe(2);
    expect(patched.record.decision).toBe("revoked");
    expect(patched.record.status).toBe("revoked");
    expect(patched.record.prevChecksum).toBe(created.record.auditChecksum);
    expect(patched.record.auditChecksum).not.toBe(created.record.auditChecksum);

    const delRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F09_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(delRes.state.status).toBe(200);

    const afterDelRes = await invokeRoute(route, {
      method: "GET",
      path: `${F09_API_BASE}/${created.record.id}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(afterDelRes.state.status).toBe(404);
  });

  it("enforces fail-closed cross-tenant denial when subjectId references another tenant namespace", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-xtenant-0001",
        objectType: "vault",
        objectId: "secret-prod-1",
        relation: "owner",
        subjectType: "service_account",
        subjectId: "tenant-beta:svc-exfil",
      },
    });

    expect(res.state.status).toBe(201);
    const body = res.state.bodyJson as {
      record: {
        tupleKey: string;
        decision: string;
        result: {
          crossTenantAttemptDetected: boolean;
          tenantBoundaryVerified: boolean;
          referencedTenant: string | null;
        };
      };
    };
    expect(body.record.tupleKey).toBe("vault:secret-prod-1#owner@service_account:tenant-beta:svc-exfil");
    expect(body.record.decision).toBe("deny");
    expect(body.record.result.crossTenantAttemptDetected).toBe(true);
    expect(body.record.result.tenantBoundaryVerified).toBe(false);
    expect(body.record.result.referencedTenant).toBe("tenant-beta");
  });

  it("replays identical idempotencyKey with 200 and rejects mutated payload with 409", async () => {
    const payload = {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "rebac-idem-0001",
      objectType: "bot",
      objectId: "bot-77",
      relation: "editor",
      subjectType: "team",
      subjectId: "core-eng",
    };

    const first = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(first.state.status).toBe(201);
    const firstId = (first.state.bodyJson as { record: { id: string } }).record.id;

    const replay = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: payload,
    });
    expect(replay.state.status).toBe(200);
    const replayBody = replay.state.bodyJson as { replayed: boolean; record: { id: string } };
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.record.id).toBe(firstId);

    const conflict = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        ...payload,
        relation: "owner",
      },
    });
    expect(conflict.state.status).toBe(409);
    expect((conflict.state.bodyJson as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces optimistic locking with 409 on stale expectedVersion", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-optlock-0001",
        objectType: "billing",
        objectId: "acct-9",
        relation: "viewer",
        subjectType: "user",
        subjectId: "bob",
      },
    });
    const recordId = (createRes.state.bodyJson as { record: { id: string } }).record.id;

    const firstPatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F09_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "resolved" },
    });
    expect(firstPatch.state.status).toBe(200);

    const stalePatch = await invokeRoute(route, {
      method: "PATCH",
      path: `${F09_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
      body: { expectedVersion: 1, status: "revoked" },
    });
    expect(stalePatch.state.status).toBe(409);
    expect((stalePatch.state.bodyJson as { code: string }).code).toBe("OPTIMISTIC_LOCK_CONFLICT");
  });

  it("blocks cross-tenant IDOR on GET, PATCH, DELETE with 404 and isolates tenant listings", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-idor-0001",
        objectType: "workspace",
        objectId: "ws-private",
        relation: "owner",
        subjectType: "user",
        subjectId: "alice",
      },
    });
    const recordId = (createRes.state.bodyJson as { record: { id: string } }).record.id;

    const getOther = await invokeRoute(route, {
      method: "GET",
      path: `${F09_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(getOther.state.status).toBe(404);

    const patchOther = await invokeRoute(route, {
      method: "PATCH",
      path: `${F09_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantBKey },
      body: { expectedVersion: 1, decision: "revoked" },
    });
    expect(patchOther.state.status).toBe(404);

    const deleteOther = await invokeRoute(route, {
      method: "DELETE",
      path: `${F09_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantBKey },
    });
    expect(deleteOther.state.status).toBe(404);

    const listOther = await invokeRoute(route, {
      method: "GET",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantBKey },
    });
    expect(listOther.state.status).toBe(200);
    expect((listOther.state.bodyJson as { records: unknown[] }).records).toHaveLength(0);
  });

  it("rejects spoofed identity headers with 403", async () => {
    const res = await invokeRoute(route, {
      method: "GET",
      path: F09_API_BASE,
      headers: {
        "x-api-key": tenantAKey,
        "x-tenant-id": "tenant-beta",
      },
    });
    expect(res.state.status).toBe(403);
    expect((res.state.bodyJson as { code: string }).code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
  });

  it("rejects unauthenticated requests with 401", async () => {
    const res = await invokeRoute(route, {
      method: "GET",
      path: `${F09_API_BASE}/health`,
    });
    expect(res.state.status).toBe(401);
    expect((res.state.bodyJson as { code: string }).code).toBe("UNAUTHENTICATED");
  });

  it("rejects read-only principal on write endpoint with 403", async () => {
    const res = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": readOnlyKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-perm-0001",
        objectType: "bot",
        objectId: "bot-1",
        relation: "viewer",
        subjectType: "user",
        subjectId: "viewer-1",
      },
    });
    expect(res.state.status).toBe(403);
    expect((res.state.bodyJson as { code: string }).code).toBe("FORBIDDEN_PERMISSION");
  });

  it("enforces per-tenant token-bucket rate limiting with 429 and Retry-After header", async () => {
    const tightRoute = createRebacTenantIsolationRoute({
      db,
      limiter: new TenantTokenBucketLimiter(2, 0.1),
    });

    const r1 = await invokeRoute(tightRoute, {
      method: "GET",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    const r2 = await invokeRoute(tightRoute, {
      method: "GET",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    const r3 = await invokeRoute(tightRoute, {
      method: "GET",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
    });

    expect(r1.state.status).toBe(200);
    expect(r2.state.status).toBe(200);
    expect(r3.state.status).toBe(429);
    expect(r3.state.headers["retry-after"]).toBeDefined();

    // Tenant B has its own isolated bucket and is not throttled.
    const tenantBRes = await invokeRoute(tightRoute, {
      method: "GET",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantBKey },
    });
    expect(tenantBRes.state.status).toBe(200);
  });

  it("applies sliding-window circuit breaker fail-closed fallback on degraded pool", async () => {
    const firstDegraded = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-deg-0001",
        objectType: "vault",
        objectId: "vault-1",
        relation: "viewer",
        subjectType: "user",
        subjectId: "alice",
        simulatePoolDegraded: true,
      },
    });
    expect(firstDegraded.state.status).toBe(201);
    const firstBody = firstDegraded.state.bodyJson as {
      record: {
        decision: string;
        degradedFallbackUsed: boolean;
        result: { errorEnvelope?: { code: string; degraded_fallback_used: boolean } };
      };
    };
    expect(firstBody.record.decision).toBe("deny");
    expect(firstBody.record.degradedFallbackUsed).toBe(true);
    expect(firstBody.record.result.errorEnvelope?.code).toBe("OWN19_PROVIDER_UNAVAILABLE");
    expect(firstBody.record.result.errorEnvelope?.degraded_fallback_used).toBe(true);

    const secondDegraded = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-deg-0002",
        objectType: "vault",
        objectId: "vault-2",
        relation: "viewer",
        subjectType: "user",
        subjectId: "alice",
        simulatePoolDegraded: true,
      },
    });
    expect(secondDegraded.state.status).toBe(201);

    // Circuit is now open; even a normal request must fail-closed via fallback.
    const whileOpen = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-deg-0003",
        objectType: "workspace",
        objectId: "ws-open",
        relation: "viewer",
        subjectType: "user",
        subjectId: "alice",
      },
    });
    expect(whileOpen.state.status).toBe(201);
    const openBody = whileOpen.state.bodyJson as {
      record: {
        decision: string;
        degradedFallbackUsed: boolean;
        result: { errorEnvelope?: { code: string } };
      };
    };
    expect(openBody.record.decision).toBe("deny");
    expect(openBody.record.degradedFallbackUsed).toBe(true);
    expect(openBody.record.result.errorEnvelope?.code).toBe("OWN19_PROVIDER_UNAVAILABLE");

    const healthRes = await invokeRoute(route, {
      method: "GET",
      path: `${F09_API_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(healthRes.state.status).toBe(200);
    const healthBody = healthRes.state.bodyJson as { status: string; circuitState: string };
    expect(healthBody.status).toBe("degraded");
    expect(healthBody.circuitState).toBe("open");
  });

  it("retains immutable usage ledger entries even after DELETE", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-ledger-0001",
        objectType: "workspace",
        objectId: "ws-ledger",
        relation: "editor",
        subjectType: "user",
        subjectId: "carol",
      },
    });
    const recordId = (createRes.state.bodyJson as { record: { id: string } }).record.id;
    expect(getTenantUsageTotal(db, "tenant-alpha", F09_FEATURE_ID)).toBe(1);

    const delRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F09_API_BASE}/${recordId}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(delRes.state.status).toBe(200);

    // Usage ledger is append-only and retains both create and delete usage units.
    expect(getTenantUsageTotal(db, "tenant-alpha", F09_FEATURE_ID)).toBe(2);
  });

  it("supports alias base /api/v2/r15-f09 and returns PASS for unmatched paths or methods", async () => {
    const healthRes = await invokeRoute(route, {
      method: "GET",
      path: `${F09_ALIAS_BASE}/health`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(healthRes.passed).toBe(false);
    expect(healthRes.state.status).toBe(200);
    expect((healthRes.state.bodyJson as { featureId: string }).featureId).toBe(F09_FEATURE_ID);

    const createAliasRes = await invokeRoute(route, {
      method: "POST",
      path: F09_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "internal.core.v1",
        idempotencyKey: "rebac-alias-0001",
        objectType: "bot",
        objectId: "bot-alias",
        relation: "operator",
        subjectType: "service_account",
        subjectId: "tenant-alpha:svc-runner",
      },
    });
    expect(createAliasRes.passed).toBe(false);
    expect(createAliasRes.state.status).toBe(201);
    expect((createAliasRes.state.bodyJson as { record: { decision: string } }).record.decision).toBe("allow");

    const wrongPath = await invokeRoute(route, {
      method: "GET",
      path: "/api/v2/unmatched-route",
      headers: { "x-api-key": tenantAKey },
    });
    expect(wrongPath.passed).toBe(true);

    const wrongMethod = await invokeRoute(route, {
      method: "PUT",
      path: F09_ALIAS_BASE,
      headers: { "x-api-key": tenantAKey },
    });
    expect(wrongMethod.passed).toBe(true);
  });

  it("accepts OWN-19 contracts.auth.rebac.grpc.v1 schemaVersion explicitly and as default", async () => {
    const explicitRes = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "contracts.auth.rebac.grpc.v1",
        idempotencyKey: "rebac-own19-0001",
        objectType: "workspace",
        objectId: "ws-own19",
        relation: "viewer",
        subjectType: "user",
        subjectId: "alice",
      },
    });
    expect(explicitRes.state.status).toBe(201);
    const explicitBody = explicitRes.state.bodyJson as {
      record: { payload: { schemaVersion: string }; decision: string };
    };
    expect(explicitBody.record.payload.schemaVersion).toBe("contracts.auth.rebac.grpc.v1");
    expect(explicitBody.record.decision).toBe("allow");

    const defaultRes = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        idempotencyKey: "rebac-own19-0002",
        objectType: "vault",
        objectId: "vault-own19",
        relation: "editor",
        subjectType: "user",
        subjectId: "bob",
      },
    });
    expect(defaultRes.state.status).toBe(201);
    const defaultBody = defaultRes.state.bodyJson as {
      record: { payload: { schemaVersion: string } };
    };
    expect(defaultBody.record.payload.schemaVersion).toBe("contracts.auth.rebac.grpc.v1");
  });

  it("supports real ReBAC tuple grant/revoke, transitive group inheritance, role hierarchy, and ZedToken freshness", async () => {
    // 1. Grant owner on workspace:ws-hier -> should imply editor and viewer
    const grantOwner = await invokeRoute(route, {
      method: "POST",
      path: `${F09_API_BASE}/tuples`,
      headers: { "x-api-key": tenantAKey },
      body: {
        objectType: "workspace",
        objectId: "ws-hier",
        relation: "owner",
        subjectType: "user",
        subjectId: "alice",
      },
    });
    expect(grantOwner.state.status).toBe(201);
    const ownerBody = grantOwner.state.bodyJson as { zedToken: number; tupleKey: string };
    expect(ownerBody.zedToken).toBe(1);
    expect(ownerBody.tupleKey).toBe("workspace:ws-hier#owner@user:alice");

    // Check inherited viewer via requireStoredTuple on POST /
    const checkInheritedViewer = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "contracts.auth.rebac.grpc.v1",
        idempotencyKey: "rebac-hier-viewer-0001",
        objectType: "workspace",
        objectId: "ws-hier",
        relation: "viewer",
        subjectType: "user",
        subjectId: "alice",
        requireStoredTuple: true,
        minZedToken: 1,
      },
    });
    expect(checkInheritedViewer.state.status).toBe(201);
    const hierBody = checkInheritedViewer.state.bodyJson as {
      record: { decision: string; result: { matchedPath?: string[]; zedToken?: number } };
    };
    expect(hierBody.record.decision).toBe("allow");
    expect(hierBody.record.result.zedToken).toBe(1);
    expect(hierBody.record.result.matchedPath).toContain("implies:owner->viewer");

    // 2. Grant transitive group membership: group:eng#member@user:bob + doc:spec-1#viewer@group:eng
    const grantGroupMember = await invokeRoute(route, {
      method: "POST",
      path: `${F09_API_BASE}/tuples`,
      headers: { "x-api-key": tenantAKey },
      body: {
        objectType: "group",
        objectId: "eng",
        relation: "member",
        subjectType: "user",
        subjectId: "bob",
      },
    });
    expect(grantGroupMember.state.status).toBe(201);
    expect((grantGroupMember.state.bodyJson as { zedToken: number }).zedToken).toBe(2);

    const grantDocViewer = await invokeRoute(route, {
      method: "POST",
      path: `${F09_API_BASE}/tuples`,
      headers: { "x-api-key": tenantAKey },
      body: {
        objectType: "doc",
        objectId: "spec-1",
        relation: "viewer",
        subjectType: "group",
        subjectId: "eng",
      },
    });
    expect(grantDocViewer.state.status).toBe(201);
    expect((grantDocViewer.state.bodyJson as { zedToken: number }).zedToken).toBe(3);

    // First graph check populates 60s cache (cacheHit: false)
    const graphFirst = await invokeRoute(route, {
      method: "POST",
      path: `${F09_API_BASE}/tuples/check`,
      headers: { "x-api-key": tenantAKey },
      body: {
        objectType: "doc",
        objectId: "spec-1",
        relation: "viewer",
        subjectType: "user",
        subjectId: "bob",
        minZedToken: 3,
      },
    });
    expect(graphFirst.state.status).toBe(200);
    const graphFirstBody = graphFirst.state.bodyJson as {
      allowed: boolean;
      cacheHit: boolean;
      zedToken: number;
      matchedPath: string[];
    };
    expect(graphFirstBody.allowed).toBe(true);
    expect(graphFirstBody.cacheHit).toBe(false);
    expect(graphFirstBody.zedToken).toBe(3);
    expect(graphFirstBody.matchedPath).toEqual([
      "doc:spec-1#viewer@group:eng",
      "group:eng#member@user:bob",
    ]);

    // Second graph check with minZedToken <= cached hits 60s read cache
    const graphCached = await invokeRoute(route, {
      method: "POST",
      path: `${F09_API_BASE}/tuples/check`,
      headers: { "x-api-key": tenantAKey },
      body: {
        objectType: "doc",
        objectId: "spec-1",
        relation: "viewer",
        subjectType: "user",
        subjectId: "bob",
        minZedToken: 3,
      },
    });
    expect(graphCached.state.status).toBe(200);
    expect((graphCached.state.bodyJson as { cacheHit: boolean }).cacheHit).toBe(true);

    // Higher minZedToken forces cache bypass to query SQLite live
    const graphFresh = await invokeRoute(route, {
      method: "POST",
      path: `${F09_API_BASE}/tuples/check`,
      headers: { "x-api-key": tenantAKey },
      body: {
        objectType: "doc",
        objectId: "spec-1",
        relation: "viewer",
        subjectType: "user",
        subjectId: "bob",
        minZedToken: 4,
      },
    });
    expect(graphFresh.state.status).toBe(200);
    expect((graphFresh.state.bodyJson as { cacheHit: boolean }).cacheHit).toBe(false);

    // List tuples returns all 3 tuples for tenant A, 0 for tenant B
    const listA = await invokeRoute(route, {
      method: "GET",
      path: `${F09_ALIAS_BASE}/tuples`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(listA.state.status).toBe(200);
    const listABody = listA.state.bodyJson as { tuples: unknown[]; currentZedToken: number };
    expect(listABody.tuples).toHaveLength(3);
    expect(listABody.currentZedToken).toBe(3);

    // Revoke group membership -> invalidates cache and immediately denies bob
    const revokeRes = await invokeRoute(route, {
      method: "DELETE",
      path: `${F09_API_BASE}/tuples`,
      headers: { "x-api-key": tenantAKey },
      body: {
        objectType: "group",
        objectId: "eng",
        relation: "member",
        subjectType: "user",
        subjectId: "bob",
      },
    });
    expect(revokeRes.state.status).toBe(200);
    expect((revokeRes.state.bodyJson as { deleted: boolean }).deleted).toBe(true);

    const afterRevoke = await invokeRoute(route, {
      method: "POST",
      path: `${F09_API_BASE}/tuples/check`,
      headers: { "x-api-key": tenantAKey },
      body: {
        objectType: "doc",
        objectId: "spec-1",
        relation: "viewer",
        subjectType: "user",
        subjectId: "bob",
      },
    });
    expect(afterRevoke.state.status).toBe(200);
    expect((afterRevoke.state.bodyJson as { allowed: boolean }).allowed).toBe(false);
  });

  it("enqueues transactional outbox events, replays via POST .../outbox/replay, and cascades DELETE", async () => {
    const c1 = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "contracts.auth.rebac.grpc.v1",
        idempotencyKey: "rebac-outbox-0001",
        objectType: "workspace",
        objectId: "ws-outbox-1",
        relation: "viewer",
        subjectType: "user",
        subjectId: "alice",
      },
    });
    const c2 = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "contracts.auth.rebac.grpc.v1",
        idempotencyKey: "rebac-outbox-0002",
        objectType: "workspace",
        objectId: "ws-outbox-2",
        relation: "editor",
        subjectType: "user",
        subjectId: "bob",
      },
    });
    const id1 = (c1.state.bodyJson as { record: { id: string } }).record.id;
    const id2 = (c2.state.bodyJson as { record: { id: string } }).record.id;

    // Deleting c2 cascades its pending outbox row via ON DELETE CASCADE
    const delC2 = await invokeRoute(route, {
      method: "DELETE",
      path: `${F09_API_BASE}/${id2}`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(delC2.state.status).toBe(200);

    const remainingOutboxRows = db
      .prepare("SELECT incident_id, status FROM advance_grok_rebac_outbox_f09 WHERE tenant_id = ?")
      .all("tenant-alpha") as Array<{ incident_id: string; status: string }>;
    expect(remainingOutboxRows).toHaveLength(1);
    expect(remainingOutboxRows[0]?.incident_id).toBe(id1);
    expect(remainingOutboxRows[0]?.status).toBe("pending");

    // Replay outbox via alias base
    const replayRes = await invokeRoute(route, {
      method: "POST",
      path: `${F09_ALIAS_BASE}/outbox/replay`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(replayRes.state.status).toBe(200);
    const replayBody = replayRes.state.bodyJson as { replayedCount: number; remainingPending: number };
    expect(replayBody.replayedCount).toBe(1);
    expect(replayBody.remainingPending).toBe(0);
  });

  it("verifies SHA-256 audit chain via GET .../audit/verify, supports /healthz, and emits OWN19_PROVIDER_UNAVAILABLE on degraded graph check", async () => {
    const createRes = await invokeRoute(route, {
      method: "POST",
      path: F09_API_BASE,
      headers: { "x-api-key": tenantAKey },
      body: {
        schemaVersion: "contracts.auth.rebac.grpc.v1",
        idempotencyKey: "rebac-audit-0001",
        objectType: "vault",
        objectId: "vault-audit",
        relation: "owner",
        subjectType: "user",
        subjectId: "alice",
      },
    });
    const recordId = (createRes.state.bodyJson as { record: { id: string } }).record.id;

    const healthzRes = await invokeRoute(route, {
      method: "GET",
      path: `${F09_ALIAS_BASE}/healthz`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(healthzRes.state.status).toBe(200);
    const healthzBody = healthzRes.state.bodyJson as {
      status: string;
      featureId: string;
      featureFlags: { zedTokenConsistency: boolean; transactionalOutbox: boolean };
    };
    expect(healthzBody.status).toBe("ok");
    expect(healthzBody.featureId).toBe(F09_FEATURE_ID);
    expect(healthzBody.featureFlags.zedTokenConsistency).toBe(true);
    expect(healthzBody.featureFlags.transactionalOutbox).toBe(true);

    const verifyClean = await invokeRoute(route, {
      method: "GET",
      path: `${F09_API_BASE}/audit/verify`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(verifyClean.state.status).toBe(200);
    const cleanBody = verifyClean.state.bodyJson as {
      valid: boolean;
      checkedCount: number;
      tamperedRecordIds: string[];
    };
    expect(cleanBody.valid).toBe(true);
    expect(cleanBody.checkedCount).toBe(1);
    expect(cleanBody.tamperedRecordIds).toEqual([]);

    // Tamper directly in SQLite and verify detection
    db.prepare("UPDATE advance_grok_reliability_incidents_f09 SET decision = 'deny' WHERE id = ?").run(recordId);

    const verifyTampered = await invokeRoute(route, {
      method: "GET",
      path: `${F09_ALIAS_BASE}/audit/verify`,
      headers: { "x-api-key": tenantAKey },
    });
    expect(verifyTampered.state.status).toBe(200);
    const tamperedBody = verifyTampered.state.bodyJson as {
      valid: boolean;
      checkedCount: number;
      tamperedRecordIds: string[];
    };
    expect(tamperedBody.valid).toBe(false);
    expect(tamperedBody.tamperedRecordIds).toContain(recordId);

    // Degraded graph check returns OWN19_PROVIDER_UNAVAILABLE error envelope
    const degradedGraph = await invokeRoute(route, {
      method: "POST",
      path: `${F09_API_BASE}/tuples/check`,
      headers: { "x-api-key": tenantAKey },
      body: {
        objectType: "doc",
        objectId: "spec-1",
        relation: "viewer",
        subjectType: "user",
        subjectId: "alice",
        simulatePoolDegraded: true,
      },
    });
    expect(degradedGraph.state.status).toBe(200);
    const degradedGraphBody = degradedGraph.state.bodyJson as {
      allowed: boolean;
      degradedFallbackUsed: boolean;
      errorEnvelope?: { code: string; retryable: boolean; degraded_fallback_used: boolean };
    };
    expect(degradedGraphBody.allowed).toBe(false);
    expect(degradedGraphBody.degradedFallbackUsed).toBe(true);
    expect(degradedGraphBody.errorEnvelope?.code).toBe("OWN19_PROVIDER_UNAVAILABLE");
    expect(degradedGraphBody.errorEnvelope?.retryable).toBe(true);
    expect(degradedGraphBody.errorEnvelope?.degraded_fallback_used).toBe(true);
  });
});
