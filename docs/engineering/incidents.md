# Engineering Incidents, Audit Findings & Integration Risk Register

Repository: `fgujhrejoanoiu-boop/advance-grok`  
Audit Snapshot: Live GitHub API snapshot of `main` @ `263ebb92bb3c1628ac5f4a024a47a2211f9a7439`

---

## 1. Postmortem: Legacy 40-Feature Batch Gap

### Incident Summary

A baseline audit against `main` (`263ebb92bb3c1628ac5f4a024a47a2211f9a7439`) revealed that approximately **40–50% of prototypes** delivered during the legacy 40-feature batch failed production-readiness criteria. While individual feature branches demonstrated happy-path behavior in isolated demos, they systematically bypassed persistence, security, routing, and UI-integration guarantees.

### Root Causes Identified

1. **Volatile In-Memory `Map` Stores**:
   - Numerous backend modules persisted tenant state, jobs, or billing balances inside module-scoped JavaScript `Map` instances rather than `node:sqlite` tables.
   - Restarting the server wiped all operational state, prevented multi-request durability testing, and broke cross-module queries.
2. **Spoofable Identity Headers (`x-tenant-id` / `x-actor-*`)**:
   - Several endpoints trusted client-supplied `x-tenant-id`, `x-actor-id`, `x-actor-roles`, or `x-actor-permissions` headers directly without cryptographic or database-backed credential verification.
   - Any caller able to reach the HTTP listener could impersonate arbitrary tenants or elevate privileges to `admin`.
3. **Unmounted UI Components**:
   - Frontend panels were written under `src/` but never wired into `src/App.tsx`, leaving them unreachable in the live application shell and untested against real authenticated `fetch()` calls.
4. **Multiplexed Generic Routes**:
   - Multiple distinct roadmap features were collapsed into shared catch-all or action-switching route handlers without per-feature Zod schemas or exact roadmap slug aliases, complicating authorization, telemetry, and regression isolation.
5. **Missing SQLite Migrations & Indexes**:
   - Schema creation was omitted from `/db/migrations/` or lacked `IF NOT EXISTS` guards, composite `tenant_id` indexes, and optimistic-locking `version` columns, causing startup races and unindexed table scans.

### Corrective Actions Enforced

- Introduced centralized fail-closed authentication in `server/security/tenant-auth-guard.ts` rejecting spoofable identity headers with `403 SPOOFABLE_IDENTITY_HEADER_REJECTED`.
- Codified the 4-Layer Production Verification Standard (`docs/engineering/verification.md`) and security controls (`docs/engineering/controls.md`).
- Added automated PR and test-report verification (`scripts/ci/verify-pr-evidence.mjs`) plus layer-import ratcheting (`scripts/check-layer-imports.mjs`) as merge-blocking gates.

---

## 2. Open PR Merge-Conflict & Integration Risk Catalog

Snapshot baseline: `main` @ `263ebb92bb3c1628ac5f4a024a47a2211f9a7439`. All open PRs listed below must be rebased against updated `main` and audited against the 4-Layer standard prior to merge.

| PR | Branch | Primary Conflict / Integration Surface | Risk Level | Required Remediation Before Merge |
| --- | --- | --- | --- | --- |
| **#2** | `feat/issue-1-credit-wallet-billing` | Touches central route registration in `server/routes/table.ts`; high conflict probability with any PR adding routes or auth middleware. | **High** | Rebase on `main`, resolve `server/routes/table.ts` merge conflicts carefully, verify immutable credit usage ledger, `Idempotency-Key` dedupe, optimistic locking (`409`), and `tenant-auth-guard.ts` wiring. |
| **#3** | `feature/business-analyst` | Adds analytics/reporting endpoints and UI surfaces; risks introducing unmounted UI, unindexed SQLite queries, or `src->server` coupling. | **Medium** | Verify `src->server: 0` via `node scripts/check-layer-imports.mjs`, confirm `src/App.tsx` mount with authenticated `fetch()`, and ensure all routes use Zod validation + `verifyTenantAuth()`. |
| **#4** | `feature/growth-autopilots` | Background automation / outbound execution paths; risks missing circuit breakers, token-bucket rate limits, or idempotency protection on triggered runs. | **High** | Audit for Layer 1 `node:sqlite` migrations (no in-memory `Map` queues), Layer 2 circuit breakers + rate limiters + `Idempotency-Key`, and negative cross-tenant/auth regression tests. |
| **#5** | `feature/white-label-desktop` | Broad blast radius (**59 files** touched across desktop/Electron, server, and UI layers); high likelihood of `electron/` and `src/App.tsx` merge conflicts and layer-boundary regressions. | **Critical** | Split or sequentially rebase after foundational CI/auth merges; run full `node scripts/check-layer-imports.mjs` ratchet check, `pnpm lint`, `tsc -p tsconfig.server.json --noEmit`, and verify zero secret/branding leakage across tenants. |
| **#8** | `feature/browser-idle-sync` (`R15-F67`) | Touches browser/client synchronization state (`R15-F67`); risks stale-write race conditions and unauthenticated sync callbacks. | **Medium** | Verify optimistic locking (`version` column returning `409 Conflict`), exact roadmap slug alias for `R15-F67`, fail-closed auth guard, and positive/negative Vitest coverage. |
| **#9** | `feature/mobile-chat-bridge` | Bridges external mobile/chat transport into server routes; high security sensitivity around webhook/bridge signatures, secret storage, and session/API-key auth. | **High** | Enforce HMAC-SHA256 + `timingSafeEqual` signature verification, AES-256-GCM encryption at rest for bridge tokens, `Cache-Control: no-store`, and rejection of spoofable `x-tenant-id`/`x-actor-*` headers. |

### Recommended Merge Sequencing

1. Land engineering standards, CI verification gates, and `server/security/tenant-auth-guard.ts` first so all open PRs rebase onto a single enforcement baseline.
2. Rebase and merge **PR #2** (`feat/issue-1-credit-wallet-billing`) early to stabilize `server/routes/table.ts` and the billing ledger schema before dependent PRs rebase.
3. Rebase **PR #3**, **PR #4**, **PR #8** (`R15-F67`), and **PR #9** individually against updated `main`, requiring full 4-layer Vitest JSON evidence (`0 failed`, `0 skipped`).
4. Rebase **PR #5** (`feature/white-label-desktop`, 59 files) last—or decompose it into smaller scoped PRs—to avoid cascading conflicts across `src/App.tsx` and Electron/desktop packaging files.
