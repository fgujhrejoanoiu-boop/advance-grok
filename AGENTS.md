# Advance Grok agent notes

Before claiming a server or conversation change works, follow
[`docs/verification/README.md`](docs/verification/README.md). Always launch an
isolated fixture; never verify mutations against the user's live app or data.

UI changes follow [`DESIGN.md`](DESIGN.md).

## Comments

Write a comment only for what the code cannot say:

- a license or attribution notice;
- a fact forced by something outside this code (a vendor, CLI, OS, browser,
  Electron or protocol behaviour), with its version when it has one;
- the doc comment of a public contract: the wire types in `shared/`, the
  driver interface, the preload bridge, `config.json` fields people edit;
- a link to an upstream issue;
- a security invariant or a known open risk.

Do not narrate what the next line does, restate a name, record history ("used
to", "no longer", PR or issue numbers, plan or slice names: git has it), point
at other files, draw banners or leave commented-out code. When our own code
needs a paragraph to explain a surprise, change the code instead: a better
name, a type, an extracted function, one shared helper. A rule ("never X",
"must match Y") belongs in a type, a test or a lint rule. Never suppress a lint
rule that guards correctness; fix the code.

More specific `AGENTS.md` files override this note within their directories.

## Exact 100% 4-Layer Production Completion Standard

Every feature batch in `advance-grok` MUST satisfy all 4 production layers before commit or PR:

1. **Layer 1 (Real Persistence)**: Real SQLite (`node:sqlite` `DatabaseSync`) SQL migration (`IF NOT EXISTS`, composite `tenant_id` indexes, `version` column) and live database repository classes. Volatile in-memory `Map`/array runtime adapters inside production API routes are forbidden.
2. **Layer 2 (Complete Domain Logic & Real Crypto)**: Real Node `node:crypto` primitives (`HMAC-SHA256`, `AES-256-GCM`, `SHA-256`, `timingSafeEqual`), strict per-tenant isolation, sliding-window circuit breakers, per-tenant token-bucket rate limiters (`429`), `Idempotency-Key` deduplication, optimistic locking (`409`), immutable usage ledgers, and cascading deletes.
3. **Layer 3 (Fail-Closed Auth & Dedicated Zod Routes)**: Centralized fail-closed `server/security/tenant-auth-guard.ts` wired to real SQLite API-key SHA-256 lookup and validated env secrets. Reject spoofable identity headers (`x-tenant-id`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions`). Ship 1 dedicated Zod-validated REST route per feature plus exact roadmap slug alias.
4. **Layer 4 (Mounted Interactive UI & Regression Tests)**: Mount interactive CRUD views inside `src/App.tsx` wired via authenticated `fetch()`, and pass `oxlint --deny-warnings`, strict TypeScript check, `scripts/check-layer-imports.mjs`, and Vitest JSON report verification (`node scripts/ci/verify-pr-evidence.mjs --test-report`).
