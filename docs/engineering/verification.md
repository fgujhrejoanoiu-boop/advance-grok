# Production Verification Standard (4-Layer Gate)

Repository: `fgujhrejoanoiu-boop/advance-grok`  
Branch policy: Every feature PR and hardening PR must satisfy **100% of all four production verification layers** before merge. Partial prototypes, mock-only endpoints, or unmounted UI components are rejected by CI and code review.

## 1. The 4-Layer Production Verification Standard

### Layer 1 — Persistent Data & SQLite Migrations (`node:sqlite`)

All stateful production features must persist directly to SQLite using Node's built-in `node:sqlite` (`DatabaseSync`) rather than volatile process memory.

- **Idempotent SQL Migrations**: Schema definitions live under `/db/migrations/` and use `CREATE TABLE IF NOT EXISTS` and `CREATE INDEX IF NOT EXISTS` so repeated startup or test runs are safe.
- **Tenant-Scoped Indexing**: Every multi-tenant table includes a non-null `tenant_id TEXT NOT NULL` column and composite indexes leading with `tenant_id` (for example, `(tenant_id, id)` or `(tenant_id, created_at)`) to enforce isolation and predictable query plans.
- **Optimistic Concurrency Column**: Mutable entity tables include an integer `version INTEGER NOT NULL DEFAULT 1` column incremented on every write.
- **Live Repository Layer**: Route handlers must delegate to live DB repository modules backed by `DatabaseSync` prepared statements.
- **Zero Volatile Production Stores**: Module-level `Map`, `Set`, or in-memory array registries are strictly forbidden as primary data stores in production routes.

### Layer 2 — Cryptographic Primitives, Resilience & Domain Integrity

Core business logic and security boundaries must use real Node.js `node:crypto` primitives and deterministic concurrency/resilience controls.

- **Real Node Crypto (`node:crypto`)**:
  - **HMAC-SHA256** (`createHmac("sha256", ...)`) for webhook signatures, signed tokens, and request integrity checks.
  - **AES-256-GCM** (`createCipheriv("aes-256-gcm", ...)` / `createDecipheriv("aes-256-gcm", ...)`) with unique random IVs and authenticated tags for encrypting secrets and sensitive credentials at rest.
  - **SHA-256** (`createHash("sha256")`) for one-way hashing of API keys, idempotency payloads, and content digests.
  - **Constant-Time Comparisons** (`timingSafeEqual`) for all secret, hash, and signature checks to prevent timing side-channel leaks.
- **Strict Tenant Isolation**: Every read, update, and delete query filters by `tenant_id = ?` derived exclusively from the verified auth principal. Cross-tenant access must fail closed with `403` or `404`.
- **Circuit Breakers**: External providers, outbound webhooks, and unstable upstream calls must be wrapped in bounded circuit breakers (closed/open/half-open transitions with explicit failure thresholds and cooldown windows).
- **Token-Bucket Rate Limiters**: High-cost, mutating, and authentication-adjacent routes must enforce per-tenant or per-principal token-bucket rate limiting returning `429 Too Many Requests` when exhausted.
- **Idempotency-Key Deduplication**: State-mutating POST/PUT/PATCH endpoints (especially billing, credits, ledger writes, and job creation) must honor the `Idempotency-Key` header, persist the response fingerprint per tenant, and return the original result on safe retries without duplicating side effects.
- **Optimistic Locking (`409 Conflict`)**: Updates to versioned records must validate `WHERE id = ? AND tenant_id = ? AND version = ?` and return HTTP `409 Conflict` when a stale `version` is supplied.
- **Immutable Usage Ledgers**: Billing, credit consumption, metering, and audit trails must be append-only ledgers (insert-only rows with timestamps, actor/tenant metadata, and delta values; never in-place mutation or hard deletion of settled entries).

### Layer 3 — Centralized Auth Guard & Validated REST API Surface

Every HTTP route must pass through centralized fail-closed authentication and strict schema validation.

- **Fail-Closed Tenant Auth Guard**: All protected routes must invoke `verifyTenantAuth()` from `server/security/tenant-auth-guard.ts`.
  - Resolves principals via real SQLite `api_keys` SHA-256 hash lookup (`hashApiKey` + `timingSafeHexEqual`) with revocation (`revoked_at`) and expiry (`expires_at`) enforcement, or verified session / server-bound loopback-owner context.
  - Validates required server secrets at startup/use via `requireValidatedEnvSecret()` (minimum length and placeholder rejection).
  - Applies `Cache-Control: no-store, no-cache, must-revalidate, private`, `Pragma: no-cache`, and `X-Content-Type-Options: nosniff` on every authenticated response.
- **Zero Spoofable Identity Headers**: Requests carrying `x-tenant-id`, `x-actor-id`, `x-actor-roles`, or `x-actor-permissions` are rejected immediately with `403 SPOOFABLE_IDENTITY_HEADER_REJECTED`. Route handlers must never read identity or authorization claims from untrusted request headers.
- **Dedicated Zod-Validated Route Per Feature**: Each feature exposes **1 dedicated REST route module** validated with `zod` (`safeParse` / strict schemas returning `400` with structured validation errors on malformed input). Multiplexing unrelated features behind a single generic action-dispatch endpoint is prohibited.
- **Exact Roadmap Slug Alias**: Every feature route must mount both its canonical resource path and its exact roadmap slug alias so automation, UI clients, and roadmap verification probes resolve consistently.

### Layer 4 — Mounted Interactive UI & Regression Test Coverage

Backend-only features or orphaned React components do not satisfy production readiness.

- **Mounted Interactive CRUD UI**: Every user-facing feature must be mounted and reachable inside `src/App.tsx` (navigation/view switcher or designated workspace panel) and provide real interactive create, read, update, and delete/state-transition flows.
- **Authenticated `fetch()` Wiring**: Frontend components must communicate with Layer 3 REST routes using authenticated `fetch()` calls (never hardcoded mock arrays or direct imports from `server/`).
- **Positive & Negative Regression Tests**: Each feature requires automated Vitest coverage exercising:
  - Positive happy paths (persisted SQLite CRUD, valid API key/session auth, idempotent replay, expected UI/API contract).
  - Negative security & concurrency paths (unauthenticated `401`, spoofed `x-tenant-id`/`x-actor-*` header `403`, cross-tenant isolation denial, invalid Zod payload `400`, stale optimistic-lock version `409`, rate-limit exhaustion `429`, and revoked/expired API keys `401`).
  - Zero skipped, pending, or todo tests (`0 failed`, `0 skipped`).

## 2. Mandatory Local & CI Verification Commands

Run all four verification gates locally before opening or updating a PR. CI executes the same checks as merge-blocking gates:

```bash
# 1. Lint with zero warnings allowed (oxlint --deny-warnings .)
pnpm lint

# 2. Server TypeScript typecheck (NodeNext + erasableSyntaxOnly)
tsc -p tsconfig.server.json --noEmit

# 3. Architectural layer-import boundary ratchet (src->server: 0, etc.)
node scripts/check-layer-imports.mjs

# 4. Run Vitest with JSON reporter and validate test evidence (0 failed, 0 skipped)
pnpm exec vitest run --reporter=json --outputFile=vitest-report.json
node scripts/ci/verify-pr-evidence.mjs --test-report vitest-report.json
```

### PR Description Evidence Gate

Every PR body is additionally validated by `scripts/ci/verify-pr-evidence.mjs`:

```bash
node scripts/ci/verify-pr-evidence.mjs --pr-body <pr-body-file.md> --test-report vitest-report.json
```

The script enforces:
1. Presence of a `## Verification Evidence` section in the PR description.
2. Presence of a `Part of #<issue>` tracker reference.
3. Prohibition of `Closes`, `Fixes`, or `Resolves` targeting multi-feature master tracker issues (`#1`, `#6`, or `#7`).
4. Explicit documentation of **Layer 1**, **Layer 2**, **Layer 3**, and **Layer 4** verification results.
5. Vitest JSON report confirmation that `success === true`, `numTotalTests > 0`, `numPassedTests > 0`, `numFailedTests === 0`, `numPendingTests === 0`, and `numTodoTests === 0`.
