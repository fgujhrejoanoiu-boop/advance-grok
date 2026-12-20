import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { bearerToken, ownerOrAdmin, type RequestAuth } from "../request-auth.ts";

export const SPOOFABLE_IDENTITY_HEADERS = [
  "x-tenant-id",
  "x-actor-id",
  "x-actor-roles",
  "x-actor-permissions",
] as const;

export interface VerifiedPrincipal {
  tenantId: string;
  actorId: string;
  roles: readonly string[];
  permissions: readonly string[];
  authMethod: "api-key" | "session" | "loopback-owner";
  keyId?: string;
}

export interface TenantAuthOptions {
  db: DatabaseSync;
  req: IncomingMessage;
  res: ServerResponse;
  requestAuth?: RequestAuth | null;
  requiredPermissions?: readonly string[];
  requiredRoles?: readonly string[];
  allowLoopbackOwner?: boolean;
  defaultLoopbackTenantId?: string;
}

export type TenantAuthOutcome =
  | { ok: true; principal: VerifiedPrincipal }
  | { ok: false; status: 401 | 403; error: string; code: string };

export const API_KEYS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    roles_json TEXT NOT NULL DEFAULT '["member"]',
    permissions_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    expires_at TEXT,
    revoked_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON api_keys(tenant_id);
  CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
`;

export function ensureApiKeysTable(db: DatabaseSync): void {
  db.exec(API_KEYS_SCHEMA_SQL);
}

export function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface ProvisionApiKeyInput {
  id?: string;
  tenantId: string;
  actorId: string;
  roles: readonly string[];
  permissions: readonly string[];
  expiresAt?: string | null;
}

export interface ProvisionedApiKey {
  id: string;
  rawKey: string;
  keyHash: string;
  tenantId: string;
  actorId: string;
}

export function provisionApiKey(db: DatabaseSync, input: ProvisionApiKeyInput): ProvisionedApiKey {
  ensureApiKeysTable(db);
  const id = input.id ?? `key_${randomBytes(12).toString("hex")}`;
  const rawKey = `agk_${randomBytes(24).toString("hex")}`;
  const keyHash = hashApiKey(rawKey);
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO api_keys (id, tenant_id, actor_id, key_hash, roles_json, permissions_json, created_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    id,
    input.tenantId,
    input.actorId,
    keyHash,
    JSON.stringify([...input.roles]),
    JSON.stringify([...input.permissions]),
    createdAt,
    input.expiresAt ?? null,
  );
  return { id, rawKey, keyHash, tenantId: input.tenantId, actorId: input.actorId };
}

export function revokeApiKey(db: DatabaseSync, keyId: string, tenantId: string): boolean {
  ensureApiKeysTable(db);
  const result = db
    .prepare(`UPDATE api_keys SET revoked_at = ? WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL`)
    .run(new Date().toISOString(), keyId, tenantId);
  return Number(result.changes) > 0;
}

export function applyNoStoreHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

export function hasSpoofableIdentityHeaders(req: IncomingMessage): string[] {
  const found: string[] = [];
  for (const name of SPOOFABLE_IDENTITY_HEADERS) {
    const val = req.headers[name];
    if (val !== undefined && String(val).trim().length > 0) {
      found.push(name);
    }
  }
  return found;
}

export function requireValidatedEnvSecret(
  envName: string,
  minLength = 32,
  envSource: Record<string, string | undefined> = process.env,
): string {
  const value = envSource[envName]?.trim() ?? "";
  if (value.length < minLength) {
    throw new Error(`Missing or weak required secret env var ${envName} (minimum ${minLength} chars).`);
  }
  if (/^(changeme|secret|default|test|dev|placeholder|123456)/i.test(value)) {
    throw new Error(`Insecure placeholder value detected for required secret env var ${envName}.`);
  }
  return value;
}

interface ApiKeyRow {
  id: string;
  tenant_id: string;
  actor_id: string;
  key_hash: string;
  roles_json: string;
  permissions_json: string;
  expires_at: string | null;
  revoked_at: string | null;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed;
    }
    return [];
  } catch {
    return [];
  }
}

function authorizePrincipal(
  principal: VerifiedPrincipal,
  requiredRoles?: readonly string[],
  requiredPermissions?: readonly string[],
): TenantAuthOutcome {
  if (requiredRoles && requiredRoles.length > 0) {
    const hasRole = requiredRoles.some((role) => principal.roles.includes(role) || principal.roles.includes("admin"));
    if (!hasRole) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_ROLE",
        error: `Missing required role (${requiredRoles.join(" or ")}).`,
      };
    }
  }
  if (requiredPermissions && requiredPermissions.length > 0) {
    const hasAll = requiredPermissions.every(
      (perm) => principal.permissions.includes(perm) || principal.permissions.includes("*"),
    );
    if (!hasAll) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_PERMISSION",
        error: `Missing required permission (${requiredPermissions.join(", ")}).`,
      };
    }
  }
  return { ok: true, principal };
}

export function verifyTenantAuth(options: TenantAuthOptions): TenantAuthOutcome {
  const { db, req, res, requestAuth, requiredPermissions, requiredRoles } = options;
  applyNoStoreHeaders(res);

  const spoofed = hasSpoofableIdentityHeaders(req);
  if (spoofed.length > 0) {
    return {
      ok: false,
      status: 403,
      code: "SPOOFABLE_IDENTITY_HEADER_REJECTED",
      error: `Untrusted identity headers are forbidden: ${spoofed.join(", ")}.`,
    };
  }

  ensureApiKeysTable(db);

  const rawApiKey =
    (typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"].trim() : undefined) ??
    bearerToken(req.headers.authorization);

  if (rawApiKey) {
    const candidateHash = hashApiKey(rawApiKey);
    const row = db
      .prepare(
        `SELECT id, tenant_id, actor_id, key_hash, roles_json, permissions_json, expires_at, revoked_at
         FROM api_keys WHERE key_hash = ? LIMIT 1`,
      )
      .get(candidateHash) as ApiKeyRow | undefined;

    if (!row || !timingSafeHexEqual(row.key_hash, candidateHash)) {
      return {
        ok: false,
        status: 401,
        code: "INVALID_API_KEY",
        error: "Invalid API key.",
      };
    }
    if (row.revoked_at) {
      return {
        ok: false,
        status: 401,
        code: "REVOKED_API_KEY",
        error: "API key has been revoked.",
      };
    }
    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
      return {
        ok: false,
        status: 401,
        code: "EXPIRED_API_KEY",
        error: "API key has expired.",
      };
    }

    const principal: VerifiedPrincipal = {
      tenantId: row.tenant_id,
      actorId: row.actor_id,
      roles: parseJsonStringArray(row.roles_json),
      permissions: parseJsonStringArray(row.permissions_json),
      authMethod: "api-key",
      keyId: row.id,
    };
    return authorizePrincipal(principal, requiredRoles, requiredPermissions);
  }

  if (requestAuth) {
    if (requestAuth.kind === "session") {
      const session = requestAuth.session;
      const isAdmin = requestAuth.scopes.includes("admin");
      const principal: VerifiedPrincipal = {
        tenantId: `session:${session.id}`,
        actorId: session.label || session.id,
        roles: isAdmin ? ["admin", "operator"] : ["member"],
        permissions: isAdmin ? ["*"] : ["read", "execute"],
        authMethod: "session",
      };
      return authorizePrincipal(principal, requiredRoles, requiredPermissions);
    }

    if (options.allowLoopbackOwner && ownerOrAdmin(requestAuth)) {
      const tenantId = options.defaultLoopbackTenantId?.trim();
      if (!tenantId) {
        return {
          ok: false,
          status: 401,
          code: "MISSING_TENANT_CONTEXT",
          error: "Loopback owner call requires an explicit server-configured tenant binding.",
        };
      }
      const principal: VerifiedPrincipal = {
        tenantId,
        actorId: "local-owner",
        roles: ["admin", "operator"],
        permissions: ["*"],
        authMethod: "loopback-owner",
      };
      return authorizePrincipal(principal, requiredRoles, requiredPermissions);
    }
  }

  return {
    ok: false,
    status: 401,
    code: "UNAUTHENTICATED",
    error: "Authentication required. Provide a verified API key or authenticated session.",
  };
}
