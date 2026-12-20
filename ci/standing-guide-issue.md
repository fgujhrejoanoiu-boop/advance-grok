# Standing Engineering Guide: 4-Layer Production Rule & CI Verification Gate

This standing issue defines the mandatory engineering standards, delivery cadence, commit/PR tracker rules, and automated CI verification requirements for `fgujhrejoanoiu-boop/advance-grok`. All contributors and autonomous agents must follow these rules on every pull request targeting `main`.

---

## 1. The 4-Layer 100% Production Completion Rule

Every feature or change merged to `main` must be **100% production-complete across all four architectural layers**. Partial vertical slices, placeholder backends, or unmounted UI components are not mergeable.

1. **Layer 1 — Persistence (SQLite Migration & Live Repository)**
   - Schema changes must ship as deterministic SQLite migrations.
   - Data access must be wired through live repository implementations backed by SQLite (never in-memory maps, static fixtures, or mocked storage in production code).
2. **Layer 2 — Core Domain & Security (Real Crypto & Domain Guards)**
   - Cryptographic operations (hashing, signing, encryption, token generation, constant-time comparisons) must use real, vetted primitives (`node:crypto` or approved libraries).
   - Business invariants, state transitions, and cross-layer boundaries (`pnpm check:layers`) must be enforced in domain guards.
3. **Layer 3 — API & Authorization (Fail-Closed Auth & Dedicated Zod Routes)**
   - Every endpoint must enforce **fail-closed** authentication and authorization (default deny when credentials, roles, or ownership checks are missing or invalid).
   - Request params, query strings, and bodies must be validated on dedicated routes using strict Zod schemas.
4. **Layer 4 — Presentation & Verification (Mounted Interactive UI & Regression Tests)**
   - User-facing capabilities must be mounted and reachable in the live interactive UI with proper loading, error, and empty states.
   - Server, security, and UI behavior must be backed by automated unit/integration/regression tests that execute cleanly with zero failures and zero skips.

---

## 2. Forbidden Shortcuts

The following shortcuts will cause immediate PR rejection or CI failure:

- **No stubs or fake implementations**: No `TODO`/`FIXME` placeholders, `not implemented` handlers, hardcoded mock responses, or in-memory fallbacks in production paths.
- **No fail-open security**: Never bypass auth checks, default to admin/authenticated state, or swallow security/validation errors in empty `catch` blocks.
- **No skipped or weakened tests**: `.skip`, `.todo`, commented-out assertions, or lowering coverage/assertions to pass CI are strictly forbidden.
- **No lint, typecheck, or layer bypasses**: Do not suppress errors with `@ts-ignore`, `@ts-expect-error`, `any` escapes, or lint-disable comments without explicit justification.
- **No unsafe command execution or secret leaks**: Never use `shell: true` or string-interpolated shell commands; never log or emit secrets in responses, events, logs, or `argv`.
- **No hand-edited build artifacts**: Never commit manual edits to `dist-server/` or other generated build outputs.

---

## 3. 5-Feature Batch Cadence

- Deliver work in focused batches of **up to 5 cohesive features per PR** (or fewer when a single feature is high-risk or large).
- Every feature in a batch must reach **100% completion across Layers 1–4** before the PR is opened.
- Do not start the next 5-feature batch until the current batch passes all CI gates, resolves all review threads, and merges cleanly into `main`.

---

## 4. `Part of #<tracker>` Commit & PR Policy

Multi-feature master tracker issues (such as `#1`, `#6`, and `#7`) remain open until all tracked items are verified complete.

- **Required**: Reference the parent tracker in PR descriptions and commits using:
  ```text
  Part of #<tracker-id>
  ```
- **Forbidden**: Never use GitHub auto-closing keywords (`Closes #<id>`, `Fixes #<id>`, `Resolves #<id>`) against multi-feature master tracker issues (`#1`, `#6`, `#7`). The `pr-evidence-gate` workflow enforces this automatically and will block merge if detected.

---

## 5. CI Evidence & Verification Requirements

Branch protection on `main` (defined in `ci/main-rules.json`) requires pull requests, linear history, conversation resolution, and both checks from `.github/workflows/advance-grok-verification-gate.yml`:

### A. `pr-evidence-gate` (PR Evidence & Tracker Policy Gate)
Runs `node scripts/ci/verify-pr-evidence.mjs --pr-body <file>` and requires:
- A `## Verification Evidence` section in the PR description.
- A valid `Part of #<issue>` reference (and zero `Closes/Fixes/Resolves` against `#1`, `#6`, or `#7`).
- Explicit documentation of all four production layers (`Layer 1`, `Layer 2`, `Layer 3`, `Layer 4`).

### B. `quality-and-regression-gate` (Quality, Typecheck, Layer & Regression Gate)
Runs on every push and pull request:
1. `pnpm lint` (`oxlint --deny-warnings`)
2. `pnpm check:layers` (enforces cross-layer import boundaries)
3. `pnpm typecheck` (strict TypeScript compilation)
4. `pnpm exec vitest run --reporter=json --outputFile=/tmp/vitest-report.json server/security/ scripts/ci/`
5. `node scripts/ci/verify-pr-evidence.mjs --test-report /tmp/vitest-report.json` — verifies `success === true`, `numPassedTests > 0`, `numFailedTests === 0`, `numPendingTests === 0`, and `numTodoTests === 0`.

### C. Required PR Evidence Block
Every PR must include in `## Verification Evidence`:
- The exact verification commands run locally.
- The Vitest JSON test report summary (`passed / total`, `0 failed`, `0 skipped`).
- A **Gap Report Confirmation** stating that all 4 layers are complete with zero remaining stubs or unverified gaps.
