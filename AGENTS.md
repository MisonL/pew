# pew

Bun-workspaces monorepo tracking token usage from local AI coding tools. Human overview: [README.md](README.md).

- `packages/core` — shared TypeScript types (`@pew/core`, private, zero runtime deps)
- `packages/cli` — CLI tool (`@nocoo/pew`, published to npm, citty + consola + picocolors)
- `packages/web` — SaaS dashboard (`@pew/web`, private, Next.js 16 + App Router)
- `packages/worker` — D1 ingest-write handler (`@pew/worker`, private): runs as a Cloudflare Worker in the hosted deployment, and as a Node service over rqlite via `deploy/selfhost/` (docs 57–61)
- `packages/worker-read` — D1 read-query handler (`@pew/worker-read`, private): same dual runtime

Supported tools (9): Antigravity CLI, Claude Code, Codex, GitHub Copilot CLI, Grok, Hermes, OpenCode, OpenClaw, Pi.

Retired sources stay readable and count toward historical rankings, but never accept new token, session, evidence or accounting writes. Core `SOURCES` lists active tools; `VALID_SOURCES` includes historical identities. Ingest acknowledges and ignores exact retired identities so old mixed-source batches do not block active uploads.

## Scope and instruction sources

- This file applies throughout the repository.
- `packages/web/AGENTS.md` and `packages/web/CLAUDE.md` are Next.js-generated adapters. Follow their framework guidance for web changes; do not recreate root legacy compatibility in them.
- Maintain this file as the only root handbook; do not recreate `CLAUDE.md`, a symlink, an import or a compatibility alias.
- Source of truth: root and `packages/*/package.json`, `vitest.config.ts` and `vitest.e2e-cli.config.ts`, `biome.json`, composite `tsconfig` references, `.husky/`, `scripts/`, `.github/workflows/ci.yml`, and the quality-system docs ([upgrade](docs/30-quality-system-upgrade.md), [D1 isolation](docs/31-d1-test-isolation.md)). Record drift rather than lowering the contract.

## Setup and commands

Run from the repository root with Bun as package manager and runtime.

```sh
bun install --frozen-lockfile
bun run build
bun run dev
bun run typecheck
bun run lint
bun run test
bun run test:coverage
bun run test:e2e
bun run test:e2e:cli
bun run test:e2e:ui
bun run test:security
bun run sync-prices
bun run release
```

`build` builds core types then web; the CLI must be built explicitly with `bun run --cwd packages/cli build` before publishing. `lint` chains typecheck, Biome `--error-on-warnings`, and the three AST gates (`scripts/check-dynamic-delete.ts`, `scripts/check-ts-expect-error.ts`, `scripts/check-conditional-test-skips.ts`, all on oxc-parser, decoupled from the tsc version). Ports: dev=7020, API E2E=17020, BDD E2E=27020.

E2E uses per-run temporary local D1/KV bindings and source Workers, never remote test resources. Run from a clean task clone without `.env*` files (except examples); the runners fail closed instead of reading daily-development secrets. Build `@pew/core` first. Each run verifies both `_test_marker` environment and random ownership ID, uses a test-only loopback Cloudflare-envelope bridge, and cleans owned processes/state in `finally`. Port conflicts fail without killing another process. CI must not materialize cloud credentials for these tests.

## Source scanning principles

Three inviolable rules govern how pew interacts with source data:

1. **Raw data is read-only**: never modify, delete or move original AI-tool log files. Write operations are limited to pew's own state files under `~/.config/pew/`.
2. **Source isolation**: each source is completely independent. Even a buggy parser must never corrupt or affect data from other sources.
3. **Idempotent uploads**: `pew reset && pew sync` is always safe. Duplicate uploads deduplicate via `ON CONFLICT` upserts, never summed; the same raw data always produces the same final state.

## Conventions

- TypeScript strict mode with composite project references across all five packages.
- TDD: write tests first, then implement. Conventional Commits, atomic, one logical change per commit.
- `@pew/core` is not published: shared types plus a few dependency-free runtime helpers (source constants, record validation, count math, request-body limits), declared as a `devDependency` and never published.
- Preserve incremental rewind/cursor-loss recovery and source-specific token accounting; raw conversation bodies are not uploaded. Keep raw logs and real CLI state out of fixtures.
- Preserve Google login, invitation/device flows, bearer handling and authorized data/query access. Keep secrets server-side, routes thin and MVVM boundaries intact. All web reads use typed `DbRead` RPC methods; the read Worker owns SQL and accepts parameters only through `/api/rpc`. Do not restore a generic SQL endpoint.
- Preserve standalone assets/SWC helper packaging and pin Bun across local/CI/container versions (1.4.4 everywhere; the production image runs Node 26.12.1, pinned to the patch the container smoke job uses rather than a floating major).
- Tests must not use `.skip`/`.only`; Biome elevates `noSkippedTests`/`noFocusedTests` to errors in the test-file override. Conditional forms (`it.skipIf`, `it.runIf`) are not caught by Biome and are rejected by `scripts/check-conditional-test-skips.ts` instead: a test that runs only outside CI makes the local gate and CI measure different code, which is how an uncovered branch reached CI as a 95% threshold failure.

### DateTime strategy

All date/time values follow a strict UTC-in, local-out pattern:

- **Storage (D1 SQLite)**: `created_at`, `updated_at`, `hour_start` use `datetime('now')` (UTC). Season `start_date`/`end_date` are ISO 8601 UTC strings (`YYYY-MM-DDTHH:mm:ssZ`), precision to minute; status is derived at read time via `deriveSeasonStatus()`, never stored.
- **Computation (API routes, Worker, CLI)**: all date arithmetic in UTC (`toISOString()`, `Date.UTC()`, `getUTC*()`); never `setDate()`/`getDate()` server-side — use `setUTCDate()`/`getUTCDate()`.
- **Display (Web UI)**: convert to the user's local timezone before rendering; `tzOffset` pattern for bucketing; `toLocaleString()`/`toLocaleDateString()` on the client.
- **`datetime-local` inputs** show local wallclock time: UTC → local via `utcToLocalDatetimeValue()`, local → UTC via `localDatetimeValueToUtc()` (both in `date-helpers.ts`). Never append `Z` to a `datetime-local` value directly.
- **Ordering/equality**: always epoch ms (`new Date(x).getTime()`), never string comparison — ISO variants have unstable lexicographic order.
- **Tests**: the unit suite must pass in any host timezone, so a test that supplies a reference date builds it from local components (`new Date(2026, 2, 15)` — local midnight) when the code under test reads local calendar fields, and as an explicit UTC instant (`new Date("2026-03-15T00:00:00Z")`) when it reads the instant. `new Date("2026-03-15")` parses as UTC midnight and is the wrong shape for local-field readers: it is the previous day west of UTC. Verified with `TZ=America/Los_Angeles bun run test` (a west-of-UTC host catches what an Asia/Shanghai workstation hides).

## CLI dev workflow and state files

Detailed state, time and release contracts: [agent operations](docs/49-agent-operations.md). CLI sync/init/reset are state-changing operations, not documentation checks. Use synthetic sources and temporary directories for CLI tests (`bun run test:e2e:cli`).

```sh
bun run build
bun run --cwd packages/cli build
bun run --filter '@pew/web' dev
NODE_TLS_REJECT_UNAUTHORIZED=0 bun packages/cli/dist/bin.js sync --dev
```

A full reset invalidates token/session cursors before rebuilding active-source queues. Retired token/session records and their pending upload intent remain in Pew's own queues because their collectors no longer replay them. Antigravity snapshot baselines also remain so corrected or removed keys can upload tombstones. State files: `config.json` (prod API key `pk_...`), `config.dev.json` (dev API key), `config.<host>.json` (self-hosted instance API key — one file per host, so an intranet login never overwrites the SaaS token), `cursors.json` and `session-cursors.json` (per-file byte offsets + directory mtimes, shared across dev/prod), `device.json` (stable device id), `queue.jsonl` / `queue.state.json` (token records), `session-queue.jsonl` / `session-queue.state.json` (sessions), `evidence-queue.jsonl` / `evidence-queue.state.json` (durable usage evidence, never removed by reset) and `accounting-queue.jsonl` / `accounting-queue.state.json` (accounting details), plus `sync-commit.json` (crash-recovery journal) and `state.lock` (mutation lock). State and cursor snapshots are written tmp+rename; append-only queue records are appended after a torn-tail check. A `state.lock` whose recorded PID is gone is reclaimed automatically.

## Testing and quality contract

Run the checks relevant to the change; hook and CI requirements still apply. Statuses: `enforced`, `planned`, `manual`, `N/A`.

| Dimension | Required contract | Current status and evidence |
| --- | --- | --- |
| L1 — unit/coverage gate (CI) | UT with all four coverage metrics ≥95%; strict types and check-only lint with zero errors/warnings; installed hooks on the index snapshot; proven rejection; under 30s; no skipped/focused tests. Pure Views may be covered by L3; business logic stays in scope. | planned, with the core subchecks implemented. `.husky/pre-commit` materializes the staged tree with `checkout-index` into a temp snapshot, verifies staged manifests match the installed worktree, dry-run-checks the frozen lockfile, regenerates staged prerequisites (`@pew/core` build, `next typegen`), reuses worktree `node_modules` read-only, and runs `scripts/parallel-typecheck.sh` (five packages, strict tsc), Biome `--error-on-warnings` and all three AST gates there; every commit runs the full static gate with no caches and exit-code rejection. `vitest run --coverage` does not run in the hook: it is the CI `quality` job, so a slow or wedged runner cannot block a commit. `bun run test:l1-gate` is the negative-probe self-test for that static gate (healthy tree, lint error, warning-only change, type error, `it.only`, `it.skip`, a bad index beside a good worktree, a missing `bun`, and a timeout interrupt); CI runs it as its own job so the gate is proven to reject, not merely to pass. `vitest.config.ts` enforces 95/95/95/95 (v8) with documented by-design exclusions (presentation `.tsx`, `use-*` hooks, the init/update/notify command entry points — focused unit tests; sync/status/reset stay in coverage and are also exercised by CLI E2E — framework adapters, pure type modules; the CLI wire-up `cli.ts`/`bin.ts` is excluded by explicit path, exercised by `cli.test.ts`/`cli-entry.test.ts` without being counted — the old `**/cli.ts` glob hid that 1000+-line assembly under a barrel comment). `packages/core/src/types.ts` is NOT excluded (it exports `ACCOUNTING_SCHEMA_VERSION`; the pure-type excludes are explicit paths). `deploy/selfhost/**/*.ts` joined the threshold in round 71: on 2026-12-06 (round 70) it sat at 77.6 / 69.9 / 75.9 / 77.8 and outside the gate; the gap was closed with `main()`-level tests for `verify-migrations`/`reset-password` (both entry files now export `main`), adapter and edge-case batteries, and the migrate ledger-race cases. The five module-load entry points (`server-ingest`, `server-read`, `server-scheduler`, `server-d1-http`, `migrate-cli`) are exempted by explicit path as assembly on import, the same class as `cli.ts`/`bin.ts`. The two Worker entry points left that list on 2026-11-12: their exclusion claimed `crypto.subtle.timingSafeEqual` exists only in the Workers runtime, but both carry a full constant-time Node fallback, so the exclusion was hiding the routers rather than describing an untestable region. What remains unmeasurable is one block — `handleRpc`'s catch, unreachable because every domain handler is `async`, so a throw becomes a rejection the count guard absorbs — and it is marked with a `v8 ignore` pair plus its reason rather than silently excluded. The <30s budget is unmet: measured 2026-10-16 on the maintainer machine (303 files, 4,674 tests), the coverage step alone ran 184s with a cold Vite transform cache right after `bun install`, and the full sequential gate ran 79s warm; commit gates under concurrent machine load ran 160–215s. Re-measured 2026-10-27 (318 files, 5,027 tests): the coverage step inside the index-snapshot gate ran 131–141s (both measured while coverage still ran in the hook). The budget was written when the suite held ~2,170 tests. Re-measured 2026-11-12 (336 files, 5,478 tests): the standalone `test:coverage` run took 280s on the maintainer machine. Counts re-verified 2026-11-20 by the fork CI L1 job: 343 files / 5,642 tests on this line, 355 files / 5,782 tests on the `combined-deploy` line (which also carries the WorkBuddy source). Re-measured locally 2026-11-23 after this round (serial run): 347 files / 5,734 tests, branches 95.04%; two full-suite attempts in the same window failed only through EADDRINUSE in `scripts/__tests__/e2e-utils.test.ts` because other vitest sessions ran concurrently on the machine, and pass serially. The former dominant cost was `scripts/__tests__/e2e-utils.test.ts`: two cases there spawn a real `next dev` through `scripts/run-e2e.ts` to verify the runner's own cleanup (D1 dir removal, listener release), measured on an idle maintainer machine at 170s and 99s in one full-suite run and 305s when run alone. Round 71 moved all three real-runner cases to `scripts/__tests__/e2e-runner-integration.test.ts`: excluded from the default suite by vitest.config.ts, run by `bun run test:runner-integration` (vitest.runner.config.ts) in the CI `runner-integration` job — moved, not skipped, because conditional skips are rejected by `scripts/check-conditional-test-skips.ts`. `e2e-utils.test.ts` keeps its 37 in-process cases at ~2.3s. Re-measured 2026-11-29 after round 62 (feature CI run 46221748033): 352 files / 5,892 tests, 97.85 / 95.05 / 97.33 / 98.96; the `combined-deploy` line reports 363 files / 6,029 tests and 97.88 / 95.06 / 97.38 / 98.99 (run 46223114970). Re-measured locally 2026-12-01 after round 65: 361 files / 6,003 tests, statements/branches/functions/lines = 97.93 / 95.15 / 97.16 / 98.94 on this line. Re-measured locally 2026-12-07 (round 71 quality gates): 377 files / 6,185 tests, statements/branches/functions/lines = 97.86 / 95.05 / 97.1 / 98.87 with `deploy/selfhost` inside the threshold (its own branch rate was 91.23% before the tail cases; the global count clears the gate by 6 of 10,721 arms, so the deploy tail cases are load-bearing and must not be pruned as redundant). A local full-suite attempt run beside a concurrent build and two mutation runs timed out three child-process integrations (the ponytail audit, the e2e-utils cleanup, and the local-e2e-bindings lifecycle); the same three pass alone (62 cases, 355s), so those failures were machine load, not the code. Re-measured locally 2026-12-07 after the CLI argv-strictness follow-ups (root scope, operator-script argv, subcommand positionals): 378 files / 6,218 tests, 97.88 / 95.09 / 97.12 / 98.88; the branch margin is back to 10 of 10,773 arms. Re-measured locally 2026-12-08 after porting the missing halves of upstream `4014f49b` (issues #708–#712): 378 files / 6,239 tests, 97.88 / 95.04 / 97.22 / 98.85; the branch margin is 5 of 10,837 arms. Re-measured locally 2026-12-09 after merging upstream `84020b00` (the v3.7.0–v3.7.2 line, its v3.7.2 dependency campaign, and the 9-commit performance campaign): 381 files / 6,271 tests, 97.92 / 95.04 / 97.26 / 98.87; the branch margin is 4 of 11,038 arms. That run was serial (`--no-file-parallelism --maxWorkers=1`) because two full-suite attempts failed only on `scripts/__tests__/e2e-utils.test.ts` EADDRINUSE from concurrent child-process integrations; the same cases pass alone, so those failures were port contention, not the code. Recorded as drift, not lowered: full unified L1 (including the static lanes, former G1) remains planned rather than certified. |
| L2 — integration | Real HTTP against the actual application; complete endpoint/method coverage | enforced for the existing 111 reported cases on this line (the route cases plus the 6 `e2e-mode` unit cases the runner's directory target also collects; `111 pass / 0 fail` on the fork CI run of 2026-11-11 — the verification tree, which also carries the WorkBuddy source, reports 112); the route cases grew from 102 when `DELETE /api/admin/seasons/[seasonId]` landed on 2026-11-03, before that the count was verified on 2026-11-02 as `108 pass / 0 fail`), including all-time device totals/details/timeline and exact status assertions. `scripts/run-e2e.ts` runs the actual local Next server on `127.0.0.1:17020` backed by per-run real D1/KV and source Workers. The lane boots `next dev`, so before spawning tests the runner warms every `src/app/api` route plus the not-found boundary (four requests in flight, the not-found boundary first because it is the slowest compile; measured 58 routes in 68–78s standalone): a cold first-hit compile takes 25–35s under machine load and used to blow past the per-test timeout (recurring single-test timeout flakes on `/api/auth/cli`, `/api/users` and the retired 404s); warmup moves compile time out of the test clock. Gate timeouts across the harness are hang detectors, not performance budgets: L2 per-test 600s (`PEW_E2E_TEST_TIMEOUT_MS` widens it further; raised from 120s on 2026-11-13 after a host at load average 65 on 16 cores timed two `/api/ingest` cases out while every request they issued was logged as answering in under four seconds and the suite's own wall clock was ~580s), bindings startup and server readiness 1800s, route warmup 600s, `leaderboard` RPC via `LEADERBOARD_RPC_TIMEOUT_MS` (harness injects 300s; production default 15s), Playwright test 600s / navigation 600s. Exhaustive endpoint/method inventory is not certified. Re-verified 2026-11-29: `111 pass / 0 fail` here and `112 pass / 0 fail` on `combined-deploy` (runs 46221748033 / 46223114970). |
| L3 — system | Critical user journeys on isolated resources | enforced for the 105 Playwright cases the fork CI recorded as `105 passed` on 2026-11-20 (1.3min this line, 1.7min on the `combined-deploy` line; the handbook previously recorded 103 for the 2026-11-12 run — recorded as drift, not a lowered contract). Page readiness maps all 30 page routes (29 populated checks plus the `/settings` redirect) to populated real-API/module checks or explicit redirects; L1 rejects missing page inventory entries and typechecks browser tests. Responsive trend layout and agent visualizations use real data; intentional visual/failure mocks remain separate. `scripts/run-e2e-ui.ts` uses `:27020` and its own temporary seeded D1/KV/Worker target, separate from the API lane. Re-verified 2026-11-29: `105 passed` on both lines (1.4m / 1.5m). |
| G2 — security | Dependency and secret scans; missing required scanner fails | enforced. `scripts/run-security.ts` is the single entry point (osv-scanner + gitleaks) and runs in pre-push; CI quality uses the tracked `osv-scanner.toml`. |
| D1 — test isolation | Test state physically separate from production and daily development; guards before destructive fixture operations | enforced by the local runner: no environment files, synthetic credentials, test-only loopback endpoint, actual SQL environment/run markers, native migrations and per-run cleanup. Guard/schema/failure/signal regressions run in the normal test gate and strict harness typecheck. See [local E2E isolation](docs/32-local-e2e-isolation.md). |

Current hooks, deliberately split so no test suite can block a commit or a push: pre-commit runs only the index-snapshot static gate (strict tsc across five packages, Biome `--error-on-warnings`, the three AST gates) — unit tests and coverage are not run there. pre-push runs only G2 (osv-scanner + gitleaks, seconds) and rejects local environment files. CI is the enforcement gate for `bun run test:coverage`, L2 and L3 (the reusable `nocoo/base-ci` quality workflow folds the L1 coverage, L2 and L3 steps in; since v2026.12 there are no separate api-e2e/browser-e2e jobs) without cloud-secret injection, and the real-runner integrations run as their own `runner-integration` job beside it; run them locally on demand with `bun run verify`. CI only fires on `main`, on a `pull_request` that targets it, or on a manual dispatch, so pushing a feature branch proves nothing by itself — dispatch it explicitly with `gh workflow run ci.yml --repo MisonL/pew --ref <branch>` (verified 2026-11-12: all three feature branches green there — L2 111/110/112 cases and L3 103/101/103 on this line / WorkBuddy / the verification tree, coverage 95.12% branches here). The split is deliberate: the unit and E2E runners have each outlived their own summary at least once, and a gate that waits on a wedged process stops being a gate. Tag pushes also invoke Git pre-push hooks; never bypass them. Targets remain unified L1 under 30s and pre-push L2/G2 under three minutes on stdin pushed refs; timing is not certified and ref-reading is not implemented. Measured 2026-10-16: the L1 target is unmet (see the L1 row) and the 30s figure predates the suite's growth past 4,600 tests; the pre-push L2/G2 target is met for the gate work itself (L2 89s standalone) with L3's Playwright run (94 cases, ~8–10min under load) in the same parallel pre-push invocation. (Dated 2026-11-24: that final measurement is pre-decoupling — it describes `26ffd208`'s predecessor, when L2/L3/G2 ran together in pre-push. The current pre-push runs G2 alone (measured 9.1s in `26ffd208`), so the L2/G2 three-minute target no longer has a hook that measures it; it stays recorded as the historical target rather than being lowered, and the suites it describes are now certified by the CI quality workflow's L2/L3 steps.)

The owner merged former G1 into L1 on 2026-09-21; the framework keeps the 6DQ name. Use `system0-6dq-l1` for the L1 contract and its S/A/B/F rubric.

## Operations and release

Root `package.json` is the project/Web release version; keep `packages/web/package.json` aligned with it. CLI, core and Worker versions are independent and do not change for a Web-only release. Prepare scoped releases manually with the matching manifest, lockfile, changelog, normal Git hooks, exact tag and GitHub Release. The existing `bun run release` script synchronizes every package and Worker constant and pushes without a confirmation prompt; use it only when an explicitly coordinated version bump is intended, not for a scoped release.

npm publication of `@nocoo/pew` follows the full procedure; it is an authorized operation, not a per-edit step:

1. Prepare the explicitly authorized CLI version, sync the lockfile, update the changelog and commit. The CLI version is independent of the Web release; a Web-only release does not authorize an npm publication. Pre-push runs the isolated L2/L3/G2 gates without cloud credentials.
2. Build both: `bun install && bun run build && bun run --cwd packages/cli build` — root `build` builds core + web only.
3. `bun run test`.
4. Verify the dist version (`packages/cli/package.json` is authoritative; the CLI reads its version at runtime via `readVersion()`).
5. `cd packages/cli && npm publish --dry-run`.
6. `npm publish` (OTP via `--otp=<code>` or browser auth when prompted).
7. Verify with `npx @nocoo/pew@latest --help`.
8. Watch CI: after push, check `gh run list --limit 5` within a few minutes; local pre-push does not catch every failure mode (workspace links, deploy pipeline).

Successful main push CI now triggers the pinned Docker CD workflow, publishing
`ghcr.io/nocoo/pew` and deploying one immutable-digest container to `/opt/pew` on
jp2. All hooks remain enabled; never use `railway up` or manual image rebuilding
to bypass the proven-source deployment chain. Any Worker code or schema change
still requires `wrangler deploy` plus a real verification request. On this fork
that CD chain is switched off by hand (`gh workflow disable Release --repo
MisonL/pew`, 2026-11-12): its image target is the upstream `ghcr.io/nocoo/pew`
package and a fork's token is rejected there (`denied: permission_denied: The
requested installation does not exist`), so every main push used to leave a red
run that could never pass. Re-enable it only after retargeting the image
namespace and supplying the deploy secrets; the self-hosted path in
`deploy/selfhost/` is a separate deployment and is unaffected.

The [jp2 migration](docs/52-jp2-migration.md) completed public cutover on 2026-10-22.
`pew.md` uses jp2 with Full (strict), shared AOP and `DEPLOY_PHASE=production`;
the temporary internal listener is removed. Railway's runtime is stopped under
the owner's 2026-10-22 approval; its project, service, variables and old deployment
record remain for recovery, with the main trigger removed. Do not delete those
resources. An authorized Railway recovery must reuse the recorded old image and
verify its running instance, digest and health before routing back. Shared Caddy
uses validated `SIGUSR1` hot reload, never a proxy
restart. Runtime values remain unchanged from Railway. A routing rollback to
Railway must restore `DEPLOY_PHASE=precutover` before later releases; an image-only
rollback on jp2 retains production. See [Retrospective.md](Retrospective.md) for
the operational lessons.

The self-hosted path is a separate deployment, not a second hosted target: `deploy/selfhost/` (docs 57–61) applies schema changes through `deploy/selfhost/migrate.ts` against rqlite and runs the same worker handlers on Node under compose. There, `wrangler deploy` is not part of the loop, and worker `src/` must stay runtime-agnostic.

## Ponytail audit

For `ponytail-audit`, read `.agents/skills/ponytail-audit/SKILL.md`. Its pew-specific scope extends the global complexity audit to parser → cursor → spool → upload → Worker UPSERT → API/UI correctness, privacy, timestamps and compatibility. Run `sh scripts/ponytail-audit.sh` for deterministic JSON on stdout; the audit must not write reports or touch real logs, state, queues or services. Full tests and independent reviews stay separate from this read-only audit.

## Retrospective

Accident narratives live in [Retrospective.md](Retrospective.md). Keep only concise recurring project rules here; cross-project lessons go to global rules/nmem, deterministic checks to hooks/tests.
