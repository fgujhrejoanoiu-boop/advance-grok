import type { IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  provisionApiKey,
  requireValidatedEnvSecret,
  revokeApiKey,
  verifyTenantAuth,
} from "./tenant-auth-guard.ts";

function makeReq(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function makeRes(): { res: ServerResponse; headers: Map<string, string> } {
  const headers = new Map<string, string>();
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
  } as unknown as ServerResponse;
  return { res, headers };
}

describe("tenant-auth-guard", () => {
  it("authenticates a valid DB-backed API key and sets Cache-Control: no-store", () => {
    const db = new DatabaseSync(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant_alpha",
      actorId: "user_1",
      roles: ["operator"],
      permissions: ["r15:execute", "r15:read"],
    });
    const { res, headers } = makeRes();
    const result = verifyTenantAuth({
      db,
      req: makeReq({ authorization: `Bearer ${key.rawKey}` }),
      res,
      requiredPermissions: ["r15:execute"],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.principal.tenantId).toBe("tenant_alpha");
      expect(result.principal.actorId).toBe("user_1");
      expect(result.principal.authMethod).toBe("api-key");
    }
    expect(headers.get("cache-control")).toContain("no-store");
    db.close();
  });

  it("fails closed with 401 when unauthenticated", () => {
    const db = new DatabaseSync(":memory:");
    const { res } = makeRes();
    const result = verifyTenantAuth({ db, req: makeReq(), res });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.code).toBe("UNAUTHENTICATED");
    }
    db.close();
  });

  it("rejects spoofable identity headers even when a valid API key is present", () => {
    const db = new DatabaseSync(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant_alpha",
      actorId: "user_1",
      roles: ["admin"],
      permissions: ["*"],
    });
    const { res } = makeRes();
    const result = verifyTenantAuth({
      db,
      req: makeReq({
        authorization: `Bearer ${key.rawKey}`,
        "x-tenant-id": "tenant_victim",
      }),
      res,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.code).toBe("SPOOFABLE_IDENTITY_HEADER_REJECTED");
    }
    db.close();
  });

  it("rejects revoked and expired API keys", () => {
    const db = new DatabaseSync(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant_alpha",
      actorId: "user_1",
      roles: ["operator"],
      permissions: ["r15:read"],
    });
    expect(revokeApiKey(db, key.id, "tenant_alpha")).toBe(true);
    const { res: res1 } = makeRes();
    const revoked = verifyTenantAuth({
      db,
      req: makeReq({ "x-api-key": key.rawKey }),
      res: res1,
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.code).toBe("REVOKED_API_KEY");

    const expiredKey = provisionApiKey(db, {
      tenantId: "tenant_alpha",
      actorId: "user_2",
      roles: ["operator"],
      permissions: ["r15:read"],
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    const { res: res2 } = makeRes();
    const expired = verifyTenantAuth({
      db,
      req: makeReq({ "x-api-key": expiredKey.rawKey }),
      res: res2,
    });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe("EXPIRED_API_KEY");
    db.close();
  });

  it("enforces RBAC permissions and rejects missing env secrets", () => {
    const db = new DatabaseSync(":memory:");
    const key = provisionApiKey(db, {
      tenantId: "tenant_alpha",
      actorId: "viewer_1",
      roles: ["viewer"],
      permissions: ["r15:read"],
    });
    const { res } = makeRes();
    const denied = verifyTenantAuth({
      db,
      req: makeReq({ "x-api-key": key.rawKey }),
      res,
      requiredPermissions: ["r15:write"],
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.status).toBe(403);
      expect(denied.code).toBe("FORBIDDEN_PERMISSION");
    }

    expect(() => requireValidatedEnvSecret("ADVANCE_GROK_MASTER_KEY", 32, {})).toThrow();
    expect(() =>
      requireValidatedEnvSecret("ADVANCE_GROK_MASTER_KEY", 32, {
        ADVANCE_GROK_MASTER_KEY: "changeme-00000000000000000000000000000",
      }),
    ).toThrow();
    const validSecret = "9f4b8c1d7e2a6f0b3c5d8e9a1b2c3d4e5f6a7b8c9d0e1f2a";
    expect(
      requireValidatedEnvSecret("ADVANCE_GROK_MASTER_KEY", 32, {
        ADVANCE_GROK_MASTER_KEY: validSecret,
      }),
    ).toBe(validSecret);
    db.close();
  });
});
