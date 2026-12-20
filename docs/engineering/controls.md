# Security & Operational Controls

Repository: `fgujhrejoanoiu-boop/advance-grok`  
Scope: Mandatory runtime, cryptographic, architectural, and repository hygiene controls enforced across server, client, desktop, and CI pipelines.

---

## 1. Fail-Closed Tenant Auth Guard

All protected HTTP routes must authenticate and authorize requests through `verifyTenantAuth()` in `server/security/tenant-auth-guard.ts`.

- **Default Deny**: Requests without a valid API key, verified session, or explicitly server-bound loopback-owner principal fail closed with HTTP `401 UNAUTHENTICATED`.
- **Spoofable Identity Header Rejection**: Any incoming request containing `x-tenant-id`, `x-actor-id`, `x-actor-roles`, or `x-actor-permissions` is rejected immediately with HTTP `403 SPOOFABLE_IDENTITY_HEADER_REJECTED`.
- **Role & Permission Enforcement**: `verifyTenantAuth()` evaluates `requiredRoles` (`403 FORBIDDEN_ROLE`) and `requiredPermissions` (`403 FORBIDDEN_PERMISSION`) against database-backed or session-backed claims before any handler logic executes.
- **Validated Environment Secrets**: Required runtime secrets must be loaded via `requireValidatedEnvSecret(envName, minLength = 32)`, which throws on missing values, short secrets, or insecure placeholders (`changeme`, `secret`, `default`, `test`, `dev`, `placeholder`, `123456`).

## 2. API-Key SHA-256 Storage & Timing-Safe Verification

Raw API keys are never stored in SQLite or logged after issuance.

- **Key Provisioning (`provisionApiKey`)**: Generates high-entropy keys (`agk_` + 24 random bytes hex via `crypto.randomBytes`), computes `hashApiKey(rawKey)` using `SHA-256`, and stores only `key_hash` in the `api_keys` table alongside `tenant_id`, `actor_id`, `roles_json`, `permissions_json`, `expires_at`, and `revoked_at`.
- **Timing-Safe Verification (`timingSafeHexEqual`)**: Incoming `x-api-key` or `Authorization: Bearer <token>` credentials are hashed with SHA-256, queried by `key_hash`, and verified using `crypto.timingSafeEqual` on equal-length buffers.
- **Lifecycle Controls**: Revoked keys (`revoked_at IS NOT NULL`) return `401 REVOKED_API_KEY`; expired keys (`expires_at <= now`) return `401 EXPIRED_API_KEY`; revocation (`revokeApiKey`) is strictly scoped by `id` and `tenant_id`.

## 3. AES-256-GCM Secret Encryption at Rest

All persisted third-party credentials, webhook signing secrets, OAuth refresh tokens, and bridge keys stored in SQLite must be encrypted at rest using Node's `node:crypto` **AES-256-GCM** (`aes-256-gcm`).

- Derive or load a 32-byte encryption key from a validated environment variable (`requireValidatedEnvSecret`).
- Generate a fresh cryptographically random 96-bit (12-byte) IV (`randomBytes(12)`) per encryption operation—never reuse an IV/nonce with the same key.
- Store the IV, ciphertext, and 128-bit GCM authentication tag together (and bind tenant/record context via Additional Authenticated Data where applicable) so tampering or cross-tenant ciphertext swapping fails decryption immediately.

## 4. Authenticated Response Cache Controls (`Cache-Control: no-store`)

Every authenticated response must prevent browser, proxy, and intermediary caching of tenant data.

- `applyNoStoreHeaders(res)` in `server/security/tenant-auth-guard.ts` is invoked unconditionally on every `verifyTenantAuth()` call and sets:
  - `Cache-Control: no-store, no-cache, must-revalidate, private`
  - `Pragma: no-cache`
  - `X-Content-Type-Options: nosniff`
- Route handlers must not override or strip `Cache-Control: no-store` on authenticated API responses.

## 5. Cross-Layer Import Ratchet (`src->server: 0`)

Architectural isolation between `src/`, `server/`, `electron/`, and `companion/` is enforced by `scripts/check-layer-imports.mjs` (`pnpm check:layers`).

- **Strict Zero-Coupling Boundaries (Ceiling = `0`)**:
  - `src->server: 0` (frontend UI must communicate with backend exclusively over HTTP/WebSocket APIs, never via direct relative imports)
  - `src->companion: 0`
  - `electron->server: 0`, `electron->src: 0`, `electron->companion: 0`
  - `companion->electron: 0`, `companion->server: 0`, `companion->src: 0`
- **Legacy Ratchet Ceilings (May Only Decrease)**:
  - `server->companion: 9`
  - `server->src: 40`
  - `server->electron: 53`
  - `src->electron: 178`
- Shared pure types and utilities must live in `shared/` or `packages/` rather than introducing new cross-layer relative imports.

## 6. `erasableSyntaxOnly` & NodeNext TypeScript Compliance

Server, companion, enterprise, and connector TypeScript code runs directly under Node.js >=24 with `--experimental-strip-types` and is checked via `tsconfig.server.json`:

- `"module": "NodeNext"` and `"moduleResolution": "NodeNext"` with `"allowImportingTsExtensions": true`: relative imports in server TypeScript must use explicit `.ts` extensions and `import type` for type-only imports.
- `"erasableSyntaxOnly": true`: TypeScript constructs that require code emit rather than pure type stripping—specifically **`enum`**, **`namespace`**, and **constructor parameter properties** (`constructor(private x: string)`)—are forbidden. Use `as const` objects / union types and explicit class field declarations instead.
- `"strict": true`, `"noUnusedLocals": true`, `"noUnusedParameters": true`, and `"noFallthroughCasesInSwitch": true` are mandatory and verified by `tsc -p tsconfig.server.json --noEmit`.

## 7. Zero-Secret-in-Repo Policy

No real or reusable credentials may ever be committed to Git history, fixtures, documentation, or workflow files.

- **Prohibited Material**: API keys (`agk_*`, provider keys, PATs), private keys/certificates, OAuth client secrets, webhook signing secrets, `.env` files with live values, and hardcoded fallback secrets.
- **Test Fixtures**: Automated tests must generate ephemeral secrets at runtime using `crypto.randomBytes` or `provisionApiKey()` against isolated temporary/in-memory `DatabaseSync` instances.
- **Incident Response**: If a secret is ever committed, rotate and revoke the credential immediately before scrubbing or amending history, and record the incident in `docs/engineering/incidents.md`.
