# Changelog

## Unreleased

### Changed
- Merged upstream `main` 84020b00 (99 commits past the previous base,
  v3.7.0 through v3.7.2) onto this line, adapting the v3.7.2 dependency
  campaign in one synthesized commit: Next 16.5.0, React 19.3.3,
  Biome 2.6.10, Vitest 5.1.2, Playwright 1.65.2, wrangler 4.171.0,
  Node 26.13.1 (Bun stays 1.4.4), and the Basalt 3.6.3 API migration
  (Banner `tone`, Badge `tone`/`variant`, the skeleton module,
  DialogContent `md`). The 9-commit performance campaign was ported on
  top with per-commit conflict resolution:
  - `usage.getHourlyProfile` (24h weekday/weekend buckets computed in
    SQL), consolidated growth records, lazy device fetches gated by
    the active tab, and the O(N^2) accounting spread fix in the web
    hook, with this line's re-anchored trailing windows and failure
    visibility kept intact.
  - `usage.getDeviceUsageBundle`: the three device queries run as one
    D1 batch; the summary and timeline rows ship the display split
    as a precomputed `display` object and never carry the per-device
    annotations (the drill-down rows still do). The route keeps this
    line's `includeDetails`/`includeAccounting` modes and its
    re-projected drill-down counters.
  - Accounting annotations are compacted by pricing equivalence class
    before leaving the Worker; `includeAccounting: false` now keeps
    the display split (projected in the Worker) instead of returning
    bare counters, which supersedes the old dual-shape SQL fast path.
  - Session user-existence verification is folded into the hot read
    RPCs (`verifyUserId`), saving one round trip per authenticated
    read; the session list route still sends no `limit` — upstream
    re-added `limit: 1000`, which this line had removed after a
    measured 90% hour under-count on a 5,303-session window.
  - `usage_totals` view scans eliminated in admin storage stats
    (already implemented here as a single CTE) and in the seasons
    RPCs (already implemented here as the shared `season_tokens`
    CTE).
  - A seen `cli-upgrade-notice` skips the D1 REST write.
  - New `usage.getSessionUsageProfile` RPC + `/api/usage/session-profile`
    route: the sessions page reads one summary row and 24h peak slots
    instead of a month of half-hour rows.
- The web keeps answering large JSON bodies identity-encoded with a
  content ETag (`lib/json-response.ts`); upstream's in-handler
  `compressedJsonResponse` was not taken. Next 16.5.0's
  `send-response` layer still strips `content-encoding` from every App
  Router handler response (round 43's finding, re-verified in the
  installed package), so an in-handler gzip ships headerless bytes;
  the TLS edge compresses instead.
- Round 71 CLI-safety and quality-gate round:
  - Unknown CLI options are rejected instead of silently ignored. `pew
    sync --drp-revoked` used to run the default keep-pending upload path
    as if the typo were not there (an exploration probe reproduced it
    against real state). Every subcommand now checks its argv against its
    declared options before running and exits 1 naming each unknown
    flag, with a nearest-match suggestion when one is close and the
    valid option list. Declared options stay accepted in both camelCase
    and kebab-case spellings (citty emits both), and citty's
    parent-run-after-subcommand behavior is left untouched so the
    error is printed once, not once per level.
  - The same check now covers the root scope, ahead of anything running.
    citty hands the subcommand only the tokens after its own name, so
    `pew --bogus status` ran `status` with the flag silently dropped, a
    bare `pew --bogus` matched no subcommand and exited 0 with no
    output, and `pew --code login` opened the interactive browser flow
    before the typo could be noticed. The bin entry now scans argv
    before runMain and exits 1 naming each unknown root flag; only the
    global --dev and citty's own --help/-h/--version/-v are valid
    there. Value-taking flag names (`--host status`) are rejected too:
    citty cannot deliver a pre-subcommand flag or its value to the
    subcommand, so allowing the name would turn "flag in the wrong
    position" from a loud error into a silent drop. Unknown-command
    reports stay citty's, and flags after the subcommand keep going
    through that command's own check.
  - The selfhost operator scripts reject argv they do not understand.
    `verify-migrations.ts --base-urll X` used to fall back to the
    built-in default URL — silently verifying a different instance than
    the one named — and a positional URL was dropped the same way;
    `reset-password.ts` ignored unknown flags. Both guards now validate
    argv ahead of main(), name each unexpected token with a usage line
    and exit before any connection is attempted. Their direct-run
    guards also use plain `import.meta.main`: the `??` argv-suffix
    fallback never fired on Node 24+ and could run main() for any
    process whose argv[1] merely ended with the script's filename.
  - Bare positional arguments are rejected at subcommand scope. No pew
    subcommand takes positional arguments, and citty silently parked
    any stray token: `pew status extra` exited 0, `pew reset extra`
    cleared state, and `pew sync --upload false` reached the run with
    `upload: true` and "false" dropped as an ignored positional — the
    request was the opposite of what executed. The subcommand check now
    fails on any token beyond a command's declared positional slots,
    quoting each stray token; when a true/false token trails a boolean
    flag it names the inline forms (`--upload=false`, `--no-upload`).
    The generated Codex hook forwards the tool's event JSON as a
    trailing argument, so `pew notify` declares exactly one optional
    positional slot for it — a second bare token still fails.
  - The selfhost runtime files joined the global 95% coverage gate.
    `deploy/selfhost/**/*.ts` sat outside the threshold at 77.6 / 69.9
    / 75.9 / 77.8; `verify-migrations` and `reset-password` now export
    `main()` and `reportFailure()` and are driven through their
    orchestration paths (usage exits, idempotency, schema census,
    revision shape, credential rewrite), the adapters gained
    error-path, envelope and lifecycle batteries, and the five
    module-load entry points are exempted by explicit path like the
    CLI wire-up.
  - The three real-runner integration cases left the L1 lane for their
    own CI job (`runner-integration`, `bun run
    test:runner-integration` with `vitest.runner.config.ts`). They
    spawn `scripts/run-e2e.ts` as a real child — one boots a full
    `next dev` — and measured 99–305 s alone; the default suite keeps
    the 37 in-process `e2e-utils` cases, which run in about 2.3 s.
    They are moved, not skipped: conditional skips are rejected by the
    AST gate, and the lane is listed in `tsconfig.e2e.json` so tsc
    still checks it.
- Round 71 hot-path round:
  - The CLI's JSONL parsers scan raw 256 KiB chunks instead of paying
    readline's one scheduler tick per line. Measured on 236 MB of real
    logs, the claude token parser went from 241 to 628 MB/s and codex
    from 207 to 580 MB/s; both session collectors roughly doubled
    (claude 187→256, codex 181→315 MB/s), and grok session updates share
    the same scanner. Per-file output is byte-identical on 120 real
    files (deltas, offsets, emitted ids, usage-edge keys, totals and
    skip counters). A first full scan of a ~34 GB history drops from
    roughly 2.4 minutes of parsing to under a minute.
  - Codex rollouts spend ~94% of their bytes in record types the parser
    never consumes; those lines are now filtered on raw bytes and never
    decoded into strings.

### Fixed
- Reconciled the web dialogs with the Basalt 3.6.3 upgrade the merge
  brought in. `DialogContent` now renders a built-in X close button at
  the panel's top corner and drops the scrim's backdrop filter; the
  built-in X stacked a second close control onto every dialog that
  already had one and, at 390px, sat over the salary dialog's own X and
  swallowed its clicks (the L3 case wedged on it until its 600s timeout,
  twice). All ten `DialogContent` sites now pass
  `showCloseButton={false}` — every dialog here already carries its own
  close control — and the glass-mask blur is restored once in
  `globals.css` for `[data-slot="dialog-overlay"]`.
- Followed the v3.7.2 request-topology swaps in L3: the dashboard lane
  now asserts the 24-bucket `/api/usage/hourly-profile` window (same
  `from`, same `to`) instead of the removed half-hour `/api/usage`
  download, and the `/sessions` readiness entry waits for
  `/api/usage/session-profile`, which replaced the half-hour query
  there.
- Ported the parts of upstream `4014f49b` (which fixes our filed issues
  #708–#712) that this line still lacked:
  - Fast-skip now also compares ctime and a positive birthtime when the
    cursor carries them (legacy cursors are stamped on the next unchanged
    pass), so an in-place equal-size rewrite with a pinned mtime — or a
    replacement that reused the inode — can no longer silently fast-skip;
    replay detection additionally flags birthtime-only inode reuse
    (#710).
  - The JSONL continuity guard appends from offset 0 whenever zero
    complete records were consumed, instead of also requiring the
    recorded cursor size to be zero. A first line written without a
    trailing newline used to park the whole file as
    unproven-discontinuity once the line terminated (#709).
  - Parse failures are counted: token and session results carry
    `parseFailures` (forwarded through the notify coordinator), the CLI
    summaries drop from success to warn with "(N files failed to parse)",
    and a stat/read failure between discover and parse — including the
    pre-parse hash failure in `parseStableJsonlFile` — now emits a
    per-file warning instead of a silent skip (#711).
  - Cursor pruning reports non-missing stat failures (EACCES/EIO/ELOOP)
    as "Keeping cursor" warnings rather than keeping them invisibly
    (#708, reporting half).
  The two protections this line already carried (prune only on
  ENOENT/ENOTDIR, session-sync not persisting a cursor after a failed
  parse) were verified against the same regressions, not re-implemented.
- Round 71 observability round:
  - Ingest 500s now log the failing route, user id and batch size.
    Token/session failures used to log a bare stack and
    evidence/accounting a fixed sentence with no error at all, so a
    night-time responder could not match a failure to any caller. The
    error contributes only its constructor name: driver messages are
    treated as unsafe to log because a D1 error can echo bound values —
    the existing no-payload logging contract is unchanged and pinned by
    tests (mutating the name back to the driver message turns six red).
- Round 70 fixes:
  - The G2 secret scan now covers exactly what a push publishes: the
    pre-push hook forwards git's ref lines and gitleaks scans one
    `remote..local` range per ref (new refs from the default base,
    deletions skipped) instead of only `@{u}..HEAD`, which never looked
    at a pushed-but-not-checked-out branch (or `--all`). Scanner
    children gained a timeout — a stalled OSV lookup hung the push —
    and tool detection probes `--version` instead of `command -v` in a
    shell (Windows has no `command`).
  - The RPC boundary rejects caller input errors instead of answering
    200: inverted date windows (usage, sessions, admin comparison),
    unknown granularity values (usage.get, usage.getDeviceTimeline) and
    non-string required parameters across users/teams/organizations/
    devices/auth/settings/admin. A bare `toDate` now covers through the
    end of its day instead of silently excluding it.
  - Both AST gates close their remaining blind spots: destructured
    `skipIf`/`runIf` aliases, and `Reflect["deleteProperty"]`,
    parenthesized Reflect callees and `as`-asserted computed deletes.
    Both gates gained their first unit tests.
  - The public profile and team detail pages keep their content (and
    in-progress inline edits) when a background revalidation fails;
    only a failed load with nothing cached is a full-page error.
  - The evidence ingest route sheds uploads beyond 8 concurrent like
    its sibling routes; a valid key could otherwise stack hundreds of
    buffered 1 MiB bodies on a single-instance deployment.
  - `upgrade.sh --help` and the README state the real rollback
    behaviour (tag the running containers' images, not the mutable
    `:local` names) and require `COMPOSE_FILE` to be pinned in `.env`
    for caddy/proxy overlay deployments — a plain upgrade silently
    fell back to the base compose file, republishing 7020 on 0.0.0.0
    while the health and provenance checks still passed.
  - The coverage configuration now says what it measures: the CLI
    wire-up (cli.ts/bin.ts) is excluded by explicit path instead of
    hiding behind a "barrel-only" glob comment, `packages/core/src/
    types.ts` is measured (it exports `ACCOUNTING_SCHEMA_VERSION`),
    and deploy/selfhost's gap to the threshold is recorded rather than
    presented as covered.
  - The DB inode rescan marks itself as a replay restart, so a file it
    cannot re-read opens the deferral window instead of paying one more
    full rescan on the next incremental run (no data was lost or
    doubled either way).
  - The static gate's background compilers are killed when the gate is
    interrupted; the timeout probe used to leak tsc processes.
  - CI's workflow lint covers `admission-primitive.yml` too.
- Round 69 fixes:
  - A replay restart no longer drops the knownFilePaths memory along with
    the cursors: a file source that could not be examined during the rescan
    (EACCES/EIO — ENOENT remains prune's documented trade-off) kept its
    carried rows unstamped, and the next incremental run read the file from
    zero and SUMmed its whole history on top of them. The four
    clear-and-rescan saves now carry the markers through.
  - A corrupt `snapshot_at` (an unparseable date, hence NaN) can no longer
    win the session dedupe and take the batch down with it when the queue
    compacts: NaN sorts below every real instant now.
  - `packages/worker`'s tests get their own noEmit tsc lane. The static
    gate's comment claimed they were already covered, but no entry point
    ever ran that config, so a type error in a worker test was invisible to
    the hook and CI (vitest only transpiles).
  - The L1 self-test teardown reports `git worktree remove` failures
    (retrying a locked registration with the double force) and now settles
    on SIGINT/SIGTERM before exiting 130/143; an injected timeout used to
    leak the probe worktree registration and its temp directory.
  - `failedToLoad` treats a normalized null as no data, so a failed device
    list no longer renders the "pair a device" empty state underneath the
    error banner.
  - `live.getRecentActivity` validates its optional userId and source
    filters (400 instead of a bind-time 500 or a silent empty match).
  - The CLI-key redirect response is `private, no-store` like the other
    credential responses.
  - The dynamic-delete gate catches `Reflect.deleteProperty(obj, key)` with
    a computed key.
  - The selfhost test helpers settle on the child's `close` event instead of
    `exit`; `exit` can fire before the stdio pipes are drained, which is how
    the upgrade suite's git-status case failed once on the combined CI line
    with a non-zero exit code and an empty captured output.
- Round 68 fixes:
  - Sync's partial-coverage carry protection closes two holes: a replay that
    kept a carried Hermes bucket by substitution (fresh smaller than carried)
    no longer drops the wildcard — its key was scanned, so the old clear
    condition missed it, and the returning profile SUMmed its cumulative
    table onto the kept bucket (5600 → 5800 and climbing). A database
    skipped by the six-hour deferral now marks its source incomplete, so the
    readable databases' fresh aggregate cannot replace the carried bucket
    while the warning says it stays.
  - Migration 036 emits the app's canonical form (`...:..:..sssZ`, what
    `Date#toISOString` writes) instead of a milliseconds-less shape that
    sorts inconsistently within the same second; new migration 037
    normalizes rows the first released 036 already rewrote. New migration
    038 re-runs 035's self-checking fold once, because a mixed-version
    client could write a bare grok row after 035's statements read the pair
    and strand both spellings.
  - Join/Leave no longer reports "refreshing the list failed" for an admin:
    `/api/organizations/mine` now says whether the list is membership-scoped
    (`scope: "membership" | "all"`) and the reflection check only applies to
    the former. The organization members list prefers the user's nickname
    again (hardcoding it to null turned named users into "Anonymous").
  - `/sessions` keeps rendering its last good records when a background
    revalidation fails; only a failed load with no cached records hides the
    content behind the error banner.
  - worker-read validates `userId` as a string in every RPC domain, not only
    usage and sessions; the team-create response (invite code) and the
    invite-cookie response are `private, no-store`, with regression tests
    locking the two credential responses.
  - The L1 gate self-test no longer rewrites the invoking repository's git
    identity. It used to set the probe identity with `git config user.*`
    inside the probe worktree, which writes the SHARED `.git/config`, so
    every local `test:l1-gate` run left every later commit authored as
    `l1-gate-selftest` (409 commits until 2026-12-04; pushed history is not
    rewritten). The probe identity now travels through
    `GIT_AUTHOR_*`/`GIT_COMMITTER_*`, reserved for a future hook that
    commits — no current hook path does; cleanup fails the run if the
    repository identity changed, a failed worktree setup removes its own
    registration and temp directory and checks the identity too, and
    teardown problems are reported alongside the original failure instead
    of replacing it. The teardown asserts the paths it may remove are the
    ones the self-test created.
- Round 66 fixes:
  - A database that was unavailable while a lost-cursor full scan ran no
    longer gets its whole cumulative table SUMmed onto the carried queue rows
    when it comes back: the pre-check now marks the source known (and warns)
    so the recovery run replaces instead of adding. The DB cursor-loss rescan
    also passes `replayRestart`, so a still-unreadable database now honours
    the six-hour deferral window instead of repeating a full rescan every run.
    The deferral fingerprint covers the main file's size and mtime, so a
    repaired rollback-journal database is retried immediately.
  - `upgrade.sh` tags the images the containers are actually running for
    rollback, not the mutable `:local` / `:standalone` names: after a
    `--no-restart` pre-warm (or a failed `up -d`) the old code pointed
    `:previous` at a build that never ran. The migrate image's version label
    is verified too.
  - The Worker keeps the record with the greatest `snapshot_at` when a request
    carries the same session key twice (the rule the CLI dedups by), rather
    than blindly keeping the last occurrence.
  - worker-read validates `source`/`deviceId` on the usage handlers and names
    the real problem when a session window bound is malformed.
- Round 65 fixes:
  - Session refusal receipts reach the CLI on the deployed path: the Next.js
    session ingest route used to synthesize `ingested` and drop the Worker's
    `refused_session_keys`, so a cross-source refusal still advanced the
    cursor and compacted the snapshot away.
  - The session uploader's pending set is maintained by session sync, so one
    refusal no longer switched the queue into a dirty-key mode that skipped
    every later session (and let compaction discard it). A legacy queue
    adopts its whole backlog on the first keyed run.
  - The Worker's session ownership read rides in the same batch as the
    guarded upserts (no read-then-write window), and duplicated keys in one
    request count once.
  - `upgrade.sh` creates the rollback tags: `docker image inspect --raw` is
    not a real flag, so the tag step never ran and no `:previous` image
    ever existed (the test fake accepted every argument). A `--no-restart`
    pre-warm no longer tags, provenance verification covers the migrate
    image too, a failing `compose ps`/`inspect` aborts the upgrade instead
    of skipping the rollback tags, and the README documents both.
  - A migration (`035-grok-session-key-prefix.sql`) folds legacy bare grok
    session keys into the prefixed ones, so an old session does not count
    twice after the key change. It keeps the later snapshot, never renames
    a bare row over another source's row that happens to occupy the
    prefixed key (the previous `UPDATE OR REPLACE` deleted it), and a
    mixed-version insert between its statements cannot roll a newer
    snapshot back.
  - Sync no longer replays the same unreadable file (or database) on every
    run: one clear-and-rescan is paid, then an unchanged failing source is
    skipped for up to six hours or until it changes. A DB driver failing in
    a full scan now marks its source known so the next run replaces rather
    than SUMs, and both DB token drivers expose their database path so the
    deferral window covers databases too.
  - Sync can no longer SUM a database onto rows it cannot fully account
    for: a profile missing from path discovery during a cursor-loss scan
    leaves a source-level marker so the database's first reappearance
    replays (a replace), and a full scan that could not read every database
    of a source keeps the previous bucket totals instead of writing a
    partial aggregate over them.
  - Sync's database carry logic is bounded on both sides: the Hermes
    wildcard is only dropped once a replay rebuilt every Hermes bucket (a
    profile still missing at replay time kept its rows carried, and
    dropping the marker let its return SUM a cumulative table onto them —
    5400 → 10400), an undiscovered profile sharing a bucket with a readable
    database no longer lets the partial aggregate shrink it (5600 → 5400),
    and a partial scan adopts the larger of the carried and fresh bucket so
    real growth is not frozen. A database-only install now honours the
    six-hour deferral too.
  - Notify schedules one trailing retry after a state-lock-busy skip, so a
    pending signal does not wait for the next hook or a manual sync.
  - The organization members list no longer returns a legacy email-shaped
    display name to any logged-in user; Join/Leave detects a failed refresh
    from the refreshed data (SWR's revalidate-only mutate resolves on
    error, so the old catch was unreachable) and keeps the optimistic
    state; the teams page no longer offers Leave/Details on teams the admin
    is not a member of; /sessions hides its zeroed overview when the
    session request fails; a cleared season date names the required field;
    and the code-verify and reset-password POST responses are
    `private, no-store`.
  - worker-read rejects a non-string usage `userId` like it already did for
    `source`/`deviceId`, and the CLI keeps the same copy of a same-instant
    duplicate snapshot the Worker does. A migration (036) rewrites
    pre-canonicalization offset timestamps to UTC so session and season
    windows bucket them on the correct day.
  - `upgrade.sh` refuses to build when `git status` itself fails (the old
    guard read empty stdout as "clean"), aborts at once when the health
    probe's compose call fails instead of waiting out the timeout, and the
    local G2 scan passes the tracked `osv-scanner.toml` so it agrees with
    CI.
  - The conditional-test-skip gate recognises `bun:test` namespace imports
    again.
  - Admin team lists carry the requester's own role; public rankings and the
    profile page treat an email-shaped legacy name as absent; worker-read
    usage and session handlers canonicalize bare day bounds.
  - Settings › General no longer shows `pew.md/u/` before the browser
    resolves the real host; organization join/leave keeps its optimistic
    state when the follow-up refresh fails and says so; the season
    leaderboard's in-flight marker is scoped to its season; client timers
    use `window.setInterval`; `/api/auth/code` and list error responses are
    `private, no-store`; the authenticated read limiter refuses an empty
    user id.

### Changed
- Round 66 build and gates: the `ws` override moves to `^8.23.0`
  (GHSA-37g9-w4hg-h9qr), and the stale picomatch ignore leaves
  `osv-scanner.toml` now that an upstream fix ships. `bun run test:e2e:cli`
  runs as its own CI job (init/update/notify are excluded from unit coverage
  and covered by focused unit tests; the lane exercises the sync/status/reset,
  session-sync and upload command flows end to end).
  The conditional-test-skip gate also recognises namespace imports
  (`import * as vt from "vitest"; vt.it.skipIf(...)`) and variable aliases
  (`const t = it`, `const t = vt.it`), and only treats vitest's and
  `bun:test`'s namespaces as test namespaces. The Caddy overlay's
  node-version comment matches the Dockerfile pin (26.12.1).
- Docs corrected after round 67: the CLI-entry coverage claim now names
  init/update/notify as the excluded entry points, the CHANGELOG no longer
  describes migration 035 with the removed `UPDATE OR REPLACE` form, the
  self-host README warns that editing the tracked `Caddyfile` trips
  `upgrade.sh`'s clean-tree guard (commit it to the deployment branch, or
  set `PEW_UPGRADE_ALLOW_DIRTY=1`), docs/32 stops claiming the local
  acceptance scripts pass `--retries=0`, and the AGENTS probe list names
  the probes the self-test actually runs.
- Docs corrected after round 64: `PRIVACY.md` now documents the usage-evidence
  and accounting-detail payloads and the queue, cursor and credential files
  under `~/.config/pew/`, and says the project-reference gateway refuses a
  non-hash value rather than "re-hashes" it (the code throws); docs/49 and the
  self-host README name the CI quality workflow's L2/L3 steps instead of the
  removed api-e2e/browser-e2e jobs; the backup example points at
  `$HOME/pew-backups`; rate-limit comments say per user where the key is a
  user id.

### Added
- Self-hosted deployment (`deploy/selfhost/`): rqlite replaces D1/KV, the two
  worker handlers run on Node under compose, email+password auth with setup
  wizard and invite codes, rqlite Basic-auth hardening, externalized login
  rate limiting, proxy/TLS runbooks. See `deploy/selfhost/README.md` and docs 57–61.
- Compile-time type checking of the selfhost adapter layer: worker packages
  gain composite declaration builds (`tsconfig.build.json`) and
  `deploy/selfhost/tsconfig.json` joins the strict typecheck via project
  references (`scripts/parallel-typecheck.sh`).
- kv-adapter get() uses a linearizable (strong) read so cache invalidation
  is visible on lagging cluster followers. Superseded 2026-11-07 by
  `4aaad80a`: a strong read appends a Raft-log entry per cache hit, which is
  consensus work the cache exists to remove, and it fails outright during an
  election. The cache read is weak now — bounded by invalidate()/clear() plus
  the entry TTL, and rqlite answers a weak read only after confirming it is
  the leader. The migration ledger is the one reader that needs
  linearizability, so it keeps strong().
- `deploy/selfhost/backup.sh`: cron/systemd-timer-safe rqlite backup that
  forwards credentials through the container environment (not argv), stages the
  copy in a 0700 directory beside the target (so a SIGKILLed run cannot leave a
  world-readable archive), renames it into place only after a non-empty
  SQLite-magic check, and exits non-zero on failure so a bad archive alerts
  instead of being kept silently. Backup archives and staging dirs are
  gitignored.
- `.dockerignore` now excludes nested `node_modules`, `.next*`, `coverage*`,
  `dist`, `*.tsbuildinfo`, `**/.claude`, `**/.superpowers`, `.wrangler/`, the
  `.env` family (with example exceptions), rendered rqlite auth files (and
  their `.tmp` staging file) and backup archives at any depth, so they no
  longer enter image layers.

- WorkBuddy (domestic `~/.workbuddy` and international `~/.workbuddy-ai`)
  token and session sync: byte-offset JSONL driver, continuity anchors,
  dashboard palette/labels/pricing and `?source=` allowlists
- Dedup WorkBuddy requests across files and syncs by `providerData.messageId`,
  so a session copied between the two roots is not counted twice (exact
  while a session stays within the 2000-id dedup window)

### Changed
- Pin the container's Node.js base image to `22.23.4` instead of a floating
  `22`: a build beside a Docker cache older than the 2026-10-21 security
  release shipped Node 22.23.3, which carries CVE-2026-111497 (Brotli decoder
  out-of-bounds write permitting remote code execution). A regression test now
  requires an exact patch version so the default cannot drift back.
  Superseded 2026-11-10 by `e2fe9b00`: the root Dockerfile's `NODE_VERSION`
  default is now the Node 26 LTS patch `26.12.1`. What the entry still holds
  is the rule it tested — an exact patch, never a floating major.
- Move the pinned Bun runtime from 1.4.0 to 1.4.3 in CI, both Dockerfiles and
  the docs, so local development, CI and the images run the same patch. Same
  1.4.x minor: `bun.lock` is unchanged and `--frozen-lockfile` passes.
  Superseded 2026-11-04 by `81b1e96e`: the pin is `1.4.4` everywhere, and
  `scripts/__tests__/container-build.test.ts` now fails if either Dockerfile,
  CI, the admission workflow or the two READMEs drift off it.
- The read, ingest and d1-http selfhost containers stop with a 20 s grace
  period, matching the scheduler. All four run `node-runtime.ts`, whose own
  drain bound is 10 s; Docker's default stop timeout is also 10 s, so a drain
  finishing near the bound raced SIGKILL (an in-flight request got a
  connection reset and the exit code was unreadable). The infrastructure test
  pins the window on all four services.

### Fixed
- Round 64 data-integrity fixes. A full scan that could not re-read a file
  while other files saved rows used to leave that file out of
  `knownFilePaths`, so the next incremental re-read it from offset 0 and the
  carried rows went through the SUM aggregation a second time — the history
  doubled. The failed path now stays recorded when the scan carried rows for
  it, and the run says so. A corrupted `seenMessageIds` ring in
  `cursors.json` used to abort the whole WorkBuddy source; `isFileCursor` now
  validates it as a string array like Claude's `seenIds`. Hermes accounting
  now accounts a NULL `started_at` session at the epoch instead of dropping
  it, matching the session path.
- Session uploads validate the server receipt. `session_records` is keyed by
  user + session_key and the worker's upsert guard refuses a key another
  source owns — while still reporting the batch as fully ingested, so the CLI
  advanced its cursor and compacted the snapshot away; the update was lost
  for good. The worker now answers `refused_session_keys` for those rows, the
  CLI keeps exactly those keys pending (and skips compaction for that drain),
  and grok's session keys gain their missing source prefix so the one
  unprefixed key shape can no longer collide across sources.
- The notify coordinator no longer drops a trigger when its cycle is skipped
  because another Pew process holds `state.lock`. The signal is put back and
  the run logs `skippedReason: state-lock-busy`; previously the notification
  vanished until an unrelated tool session fired another hook.
- CLI hooks now run under the runtime that installed them (`process.execPath`)
  instead of `/usr/bin/env node` — claude settings, pi extension, openclaw
  plugin and the opencode plugin all spawn the running binary, so a host with
  no `node` on PATH works and Windows (no `/usr/bin/env`, cmd.exe quoting) is
  at least representable; a path that cannot be spelled for the platform's
  hook shell is refused with an "unsupported" detail instead of writing a
  broken command. Existing legacy entries remain recognised for status and
  uninstall. The Codex notifier now claims a command as Pew's only when it
  carries `--source=codex`.
- OAuth sessions follow a password reset. Google sign-ins stamp `pwd_v`, the
  same version stamp credentials sign-ins already carried, so resetting the
  password ends those sessions instead of leaving them valid until the idle
  timeout.
- Registration stops putting the email address on public surfaces: a blank
  display name stores NULL, and public profile pages/API treat an
  email-shaped legacy name as absent. The invite check also now runs before
  the reserved-admin-email check, so the public register form no longer
  answers "this address is reserved" and becomes an ADMIN_EMAILS oracle.
- Authenticated bulk reads (`/api/usage`, `/api/usage/by-device`,
  `/api/sessions`) are rate-limited per user; they returned up to tens of
  megabytes per call with no ceiling.
- Web state fixes: settings no longer reruns hydration over unsaved input on
  every SWR revalidation and writes back the saved nickname/slug; the teams
  page renders a loading skeleton instead of "no teams", knows the caller's
  role from the row instead of an unresolved session (owner saw "Leave" for
  a button that deletes), and disables leaving until the role resolves; the
  organizations page tracks pending state per organization instead of one
  shared slot; a season switch no longer lets an old member response mark the
  new season failed; admin lists keep their stale rows when a revalidation
  fails; two self-opening dialogs restore focus on close; and self-hosted
  instances no longer print "pew.md" where their own origin belongs.
- Auto-registration reports unresolved residue when both compensating
  deletes fail (a stranded seat permanently blocks the user's next team), and
  the admin seasons page reflects the real snapshot state: an existing
  snapshot is labelled and can be regenerated — it used to say the result
  "cannot be changed" while the route is INSERT OR REPLACE.
- Pricing lookup uses own-property checks: a model name like `constructor`
  no longer resolves through the prototype chain into a function and NaN
  costs. Route-level error logging keeps the failure class (and the pricing
  map keeps the underlying error) without letting an upstream body reach the
  logs.
- worker-read: the pricing sync re-reads the KV meta immediately before
  writing (narrowing, not closing, the newer-publication race — KV has no
  compare-and-swap) and reports `NEVER_SYNCED_AT` when its first run could not
  write entries; window dates are canonicalized at the RPC boundary, so a
  bare `2026-01-31` upper bound no longer silently drops the last day; the
  team list carries the caller's role; and the cross-season profile
  relationship only counts a season that has already begun, so a user cannot
  register, read co-members' private profiles and withdraw.
- Web ingest forwards at most 8 writes concurrently, and
  `deploy/selfhost/upgrade.sh` is now self-describing and fail-before-restart:
  `--help` works from any working directory and documents every flag and
  environment variable, a dirty tree is refused unless
  `PEW_UPGRADE_ALLOW_DIRTY=1`, the running images are tagged `:previous` (and
  `standalone.previous`) before rebuilding so the documented rollback works,
  the built image's provenance labels are verified before `compose up`, and a
  quoted-empty `RQLITE_USERNAME` no longer trips the auth-file guard.
- The conditional-test-skip AST gate now catches computed members
  (`it["skipIf"]`) and aliased imports (`import { it as t }`), and
  `bun run typecheck` runs the same lanes as the commit hook — worker-read's
  test program and `deploy/selfhost` included — so CI and pre-commit no longer
  disagree about what is typechecked. The root build stage disables Next.js
  telemetry, and the standalone SWC-helper fix requires the exact
  `@swc/helpers` version instead of copying whichever one sorts first.
- Ingest timestamps are canonicalized at the trust boundary. `hour_start` and
  the session timestamps were accepted in any ISO 8601 spelling (bare seconds,
  milliseconds, microsecond precision from Grok summaries, or an offset like
  `+08:00`); because the `usage_records` unique key, the session UPSERT guard
  and every `hour_start` range predicate compare raw strings, one instant could
  become several rows — double-counting an hour in `SUM(total_tokens)`, sorting
  an older snapshot above a newer one, or bucketing into the wrong calendar
  day. Every accepted value is now stored as `toISOString()` output, and token
  records must satisfy `total_tokens = input + cached + output + reasoning` as
  the evidence and details tables already require. Impossible calendar days
  (`2026-02-30`) are rejected instead of being rolled over by `Date.parse`.
- Session sync no longer advances the cursor for a file whose parse threw. The
  cursor is what the next run compares against, so a single transient read
  error used to skip that file — and every session in it — permanently.
- `pew reset` and `pew sync` now survive the damage they exist to repair. A
  torn tail line in a queue file, or a half-written state file, degrades to
  defaults instead of aborting with "cannot verify"; retained retired and
  Antigravity records that did parse are still carried through.
- Queue state and cursor files are written tmp+rename. A direct write left a
  torn file behind a crash, which reads back as "no state" — silently dropping
  the upload offset, the dirty set and the recorded upload target, or turning
  into a full re-scan of every source.
- A `state.lock` left behind by a crashed run is reclaimed when its recorded
  PID no longer exists. Previously every later sync, upload and reset failed
  with "Pew state is busy" and nothing could clear it, so a crashed background
  notify disabled automatic sync permanently. Reclamation is serialized behind
  its own O_EXCL mutex so two reclaimers cannot delete a freshly acquired lock.
- The evidence queue re-derives its pending keys from the persisted offset when
  the state file is unreadable, matching the accounting ledger. Trusting the
  resulting empty set stranded every already-observed record.
- `live.*` and `admin.getSystemStats` compared ISO timestamps against
  `datetime('now')` as strings; `'T'` sorts above a space, so a five-hour-old
  row counted as "last hour" and any row from the same day counted as recent.
  All comparisons now use `julianday` on both sides.
- `sessions.getRecords` honours the caller's `limit` (bounded, and still
  unbounded by default so whole-month summaries stay complete); it had been
  silently dropped.
- The usage routes validate `from`/`to` with an anchored pattern and a real
  calendar check. `2026-03-99` or `2026-03-13garbage` used to pass and then
  throw out of `toISOString()` — a 500 for a plainly invalid parameter.
- Default date windows in `/api/usage`, `/api/sessions` and `/api/users/[slug]`
  use UTC arithmetic like the rest of the codebase; across a DST change the
  window had shifted by an hour.
- `/api/auth/verify-invite` is rate limited (5/min per IP). It is public and
  answers "does this code exist and is it unused?" without consuming the code,
  and was the only auth route with no limit.
- Registration only echoes the three known client-facing errors. Matching on
  `/invite|already/` returned internal text such as `no such table:
  invite_codes` to an unauthenticated caller.
- gitleaks allowlist entries are anchored. As unanchored substrings, a real
  credential whose value merely contained `shared-secret` or `test-secret` was
  silently exempted (verified against gitleaks 8.30.1).
- `~/.config/pew` is tightened to 0700 even when it already exists. `mkdir`'s
  mode is ignored for an existing directory, so a state directory created by a
  writer that passed no mode stayed 0755 — other local users could read
  `session-cursors.json`, which lists absolute project paths.
- Removed the four `leaderboard.getUsers/getTeams/getUserRank/getTeamRank`
  handlers: they reference columns that no longer exist and have no caller.
- `deploy/selfhost/migrate.ts` sorts migration files in byte order like the E2E
  bindings; a locale-aware sort could apply the same set in a different order.
- The host-switch warning also covers a run where only the evidence or
  accounting backlog ships; the token stage stays silent when its own queue is
  empty, so those queues were re-routed with no line of output.
- `pew reset` reports a deliberately kept backlog file as `(kept)` instead of
  `(not found)`.
- Documentation drift corrected in the quality contract, the E2E isolation doc
  and two stale harness comments (RPC and readiness timeouts, Playwright case
  count, page inventory, the CLI state file list).
- Per-host credential filenames are now injective: the old sanitizer mapped
  the port separator, a literal underscore and IPv6 brackets onto the same
  character, so `a.b:7020` and `a.b_7020` (or `dev` and `host-dev`) shared one
  credential file and the second login overwrote the first token. Ordinary
  `host:port` names are unchanged, so existing deployments keep their files.
- A degraded rqlite rate-limit backend no longer hands out a fresh allowance:
  accepted DB attempts are mirrored into the in-memory fallback bucket, which
  previously started empty exactly when guessing becomes cheapest.
- The selfhost shutdown forced-exit timer is no longer `unref()`'d; a drain
  that hangs without holding any event-loop handle used to let the process
  exit 0 (silent scheduler death) instead of forcing exit 1.
- The `update --force` warning recommends `sync --help | grep -- --host` as
  its self-check; running `sync --host …` on a replaced binary silently
  ignored the flag and was the incident path itself.
- Retired-source parity covers the runtime-embedded copies (notify hook
  template, `isSource`, accounting-ledger validator), which cannot import the
  types-only `@pew/core` and could drift unnoticed.
- Raise the `undici` override to 7.30.1 (GHSA-xjj6-f33q-929c, GHSA-4qv8-2p9j-2685,
  GHSA-f72v-6w45-q472: response-queue poisoning, cookie handling and an unhandled
  exception, all fixed in 7.30.1).
- Credentials registration and OAuth sign-in now agree on who may join: the
  register path honors the `require_invite_code` setting (previously every
  credentials signup demanded a code even when invitations were disabled), and
  the OAuth gate recognizes an existing email+password user instead of
  treating them as new and burning an invite code.
- `POST /api/auth/register` and `/api/auth/reset-password` are now per-IP rate
  limited before any scrypt work; both are public endpoints and each request
  previously ran a full synchronous derivation.
- The two login limiter backends apply one policy: the rqlite backend used a
  10/60s per-IP cap and a different key namespace than the in-memory backend's
  30/60s, so switching `LOGIN_RATE_LIMIT_BACKEND` silently changed the limit.
- Deleting the bootstrap admin clears its `instance_setup` row; the stale row
  collided on the single-row primary key and made every later `/setup` roll
  back, leaving the instance impossible to set up again.
- Selfhost scheduler shutdown drains every overlapping tick (it tracked only
  the newest promise, so an older run could still be writing D1/KV when the
  process exited), and `migrate` reports rqlite's 401/403 on `/readyz` as an
  auth problem instead of retrying for a minute and blaming readiness.
- `.env.example` ships `USE_SECURE_COOKIES=false`: its example `NEXTAUTH_URL`
  is http, and the image's production `NODE_ENV` made a verbatim copy derive
  Secure cookies and break login.
- CLI: `--host` values carrying a path, query or fragment are rejected
  instead of being silently truncated to their origin; long-host credential
  filenames are capped below the filesystem name limit; `logout` names the
  host whose credentials it cleared; `update --force` warns that a forced
  install can replace a self-hosted build with one that ignores `--host`.
- E2E harness: the HOME/XDG_CONFIG_HOME redirect is restored after cleanup
  (it used to outlive the run and point at a deleted directory), route
  warmup treats `(group)`/`@slot` folders as no URL segment instead of
  probing a literal path, and per-worker port slices stop the parallel
  suite from colliding on its own free-port picks.
- The G2 security gate fails closed when `bun.lock` is missing or is not a
  Bun lockfile, so a "clean" osv-scanner result always means a real scan.
- Tighten session maxAge to 7 days and reject placeholder AUTH_SECRET values
  at first auth use (session-forgery hardening)
- Parse password-reset expiry SQL-side (UTC) instead of local-time Date parsing
- Make the leaderboard-revision seed idempotent and tolerate crash-before-ledger
  replay of seed DML in the selfhost migration runner
- Gate the password-reset write on the token claim (a lost concurrent claim
  no longer lets the second request set the password)
- Read the client IP from the LAST X-Forwarded-For entry (the one our proxy
  appended) so a client cannot mint fresh per-IP rate-limit buckets
- Stop passing AUTH_SECRET/CF_D1_API_TOKEN/WORKER_SECRET as Docker build
  args (real secrets no longer enter builder image layers)
- `backup.sh` rejects an output path starting with `-`: GNU `dirname`/`mv`
  parsed `--help` as an option, printed help, exited 0 and discarded the
  archive; a run now fails loudly instead of reporting a silent success.
- `backup.sh` clears any stale `/rqlite/file/backup.db` in the container before
  `.backup` and requires the produced archive to be non-empty, so a failed
  backup can no longer copy the previous run's archive and report success.
- E2E harness: cleanup failures no longer mask the run failure (the finally
  block records every cleanup error and aggregates it after the failure), and
  the isolated lanes stub their own ports instead of racing a concurrent
  pre-push lane on 17020/27020.
- Token ingest no longer 404s on the selfhost default: all four ingest routes
  derive the Worker URL through one `resolveIngestUrl()`, so
  `WORKER_INGEST_URL` may be given with or without the `/ingest` suffix and
  with a trailing slash (the token route previously used the raw value).
- `backup.sh` requires the REPL's success line before accepting an archive:
  on a full disk `.backup` leaves a truncated file that passes both the
  non-empty and SQLite-magic gates, and the old run replaced an intact
  archive with it while exiting 0.
- `backup.sh` rejects `.`/`..` path components: with a missing intermediate
  directory (`nodir/..`) the old guard let `mv` resolve to the parent and
  silently overwrite an unrelated file.
- `render-rqlite-auth.sh` rejects an `AUTH_OUT_FILE` starting with `-`: `jq`
  wrote the plaintext staging file, then `mv`/`rm` parsed it as an option and
  left the file behind under a name no ignore rule covers.
- Selfhost: the scheduler now sweeps expired `kv_cache` rows on its daily tick
  (Cloudflare KV expires them itself; rqlite kept them forever, and
  leaderboard keys embed the revision), and shutdown drains an in-flight
  scheduled run instead of exiting mid-write.
- Selfhost migration splitter is quote- and comment-aware: a `BEGIN` inside a
  string literal and the `END` of a `CASE` expression inside a trigger body no
  longer corrupt statement boundaries; block comments are handled.
- Concurrent `/setup` requests: the loser of the bootstrap race now gets 400
  "Instance is already set up" instead of a 500 from the UNIQUE collision.
- Worker bearer comparison pads both inputs before comparing, matching
  worker-read (the old early return on a length mismatch leaked the secret's
  length).
- CLI `sync` warns when a pending backlog goes to a different host than the
  last successful drain: the token and session queues are shared across
  hosts, so a stray `PEW_HOST` or a dropped `--host` could re-route data with
  only the "Uploading to …" line saying so. Queue state records
  `lastUploadTarget`; an empty queue switches silently and a failed upload
  never rewrites it, and `pew reset` keeps the recorded target across its
  retained-backlog rebuild (`reset && sync` is the whole-history replay, the
  one run where a wrong host sends everything at once).
- Each rqlite readiness probe gets its own 5s timeout: Node's `fetch` has no
  default, so a connection that accepted TCP and then went silent could run a
  single attempt past the 60s deadline and turn `migrate` into a long hang.
- Selfhost shutdown ignores a second SIGTERM/SIGINT while the first drain is
  still running; a repeated `close()` on an already-closed server rejected with
  `ERR_SERVER_NOT_RUNNING` and exited 1, racing the success exit.
- The coordinator integration test no longer releases the first sync after
  fixed sleeps: under a loaded suite the lock had not been acquired yet, the
  release was a no-op, and the test hung to its 120s timeout (the recurring
  pre-commit flake).
- The private-deployment verifier test hands its source to python over argv,
  not `spawnSync` stdin. An empty stdin made `compile("")` — a valid empty
  program — exit 0 without running a check, so all 33 cases failed in one
  shape that looked like a fail-open verifier; the fixture now asserts the
  source arrived. The invalid-migration case also scans a private TMPDIR root
  instead of the shared one, where a concurrent lane's `pew-e2e-*` directory
  changed the before/after set.
- Normalize accounting record models through `usageLabel`, so a model that
  passes the token endpoint but not the accounting endpoint's strict label
  rule (ASCII, ≤128) can no longer leave accounting details pending forever
  (superseded: round 61 — the server now accepts the token endpoint's model
  domain and details keep the raw model; the normalization was the bug)
- Gate WorkBuddy parser inputs the server would 400 and the upload engine
  never retries: over-cap message counts on session snapshots, oversized
  `providerData.messageId` values that would bloat the cursor's dedup ring
- Count WorkBuddy's `ai-title` and `session-meta` rows as metadata, not messages
- Skip WorkBuddy rows with unrepresentable timestamps instead of losing the file
- Fall through empty `rawUsage` and admit `rawUsage`-only rows
- Stop a persistently-empty WorkBuddy file from oscillating between a normal
  cursor and a full-rescan every other sync
- Cover every `?source=` route with a parity test that drives all of core's
  `VALID_SOURCES` through each handler and asserts 200, so a route that drops
  back to a hardcoded source list fails here instead of in production; the
  source-filter test matrices likewise iterate core's `SOURCES`
- Show Grok in the session sync progress line, matching the token line
- A Grok session whose `signals.json` exists but cannot be read now skips that
  session for the run instead of uploading an all-zero snapshot. The session
  upsert replaces stored values, so the zero snapshot overwrote the server's
  real counts. An *absent* `signals.json` keeps its contract: that is Grok's
  own pre-signals state, where zeros are the truth.
- Every file-based token source now counts usage events whose timestamp is
  missing and reports the count once per run: Grok `inference_done`, Codex
  `token_count`, OpenClaw messages, Pi compaction events, OpenCode JSON deltas
  and Copilot OTel spans join Claude, Pi messages, Copilot CLI and OpenCode
  SQLite in `skippedNoTimestamp`, and `sync` warns per source (the SQLite
  source reports through the driver warnings channel). They were dropped
  silently before, so a writer that stops emitting the field lost usage with
  no signal. Codex deliberately counts without letting such a row join the
  cumulative diff — a timestamp-less row in the diff stream would shift the
  next delta — and Grok now checks zero usage before the timestamp gate, like
  Pi.
- A cursor entry whose `size`/`offset` (or continuity-anchor `length`) is
  negative or fractional is discarded when the file is loaded. Those values
  passed the finite check and then parked the file at an EOF the continuity
  check could never satisfy, quietly skipping every later increment; dropping
  the entry routes the file through the known-path full rescan instead.
- OpenCode SQLite session sync no longer freezes an active session forever.
  `time_updated` moves while a session is live and the watermark query is
  inclusive, so the boundary row was re-listed every run and the id-only dedup
  skipped it each time. The skip now applies only to boundary rows that have
  not moved.
- The dashboard's default usage window fetches local-day instants instead of a
  bare UTC date. A bare `from` date starts at UTC midnight, so east of UTC the
  oldest day lost its first hours (west of UTC, the window started a day
  early); `lib/usage-url.ts` now computes the window with
  `trailingLocalDays(days, tzOffset)`.
- Six more private read routes answer `Cache-Control: private, no-store` on
  success: user-side organization members, admin organizations (list and
  detail), admin seasons, admin settings and admin check. The earlier sweep
  covered their admin twins; these read membership-scoped data too, and a
  shared cache could serve one user's rows to another.
- Six dashboard pages no longer render their "nothing here yet" empty state
  when the fetch failed. An error fell through to the empty branch because the
  data was `undefined`; the pages now gate the empty state on an explicit
  error/failed-to-load check and show the failure instead (organization
  members dialog, admin seasons, organizations, invites, storage, manage
  devices).
- Invalidating the pricing entries cache while a load is in flight no longer
  loses the refresh. The old code returned early when a request was in flight;
  the stale response then wrote its payload into the cache and cleared the
  slot, so an admin edit could stay invisible for the TTL. Invalidation now
  bumps a generation counter: a load started under an older generation neither
  writes the cache nor clears the slot.
- The pricing table's "Updated" column shows the local calendar day of the
  stored instant instead of `slice(0, 10)` of the UTC ISO string, which read
  as yesterday for anyone east of UTC after 16:00. The full string stays in
  the cell's `title`.

### Backfilled entries (2026-10-26 – 2026-11-23)

Commits that landed between the v3.5.1 merge and this release without a
changelog entry of their own. Recorded once here, dated, from their commit
subjects: where a change is already described above, the fuller entry above
is the one that explains it.

#### Added

- 2026-10-27 — mirror the token/session ingest contract locally
- 2026-10-28 — compact the session ledger after a full drain
- 2026-11-04 — add a Content-Security-Policy header
- 2026-11-05 — narrow the CSP image allowlist and share the HTTPS decision
- 2026-11-09 — add upgrade.sh to run and verify the deploy in one step
- 2026-11-09 — add repeatable L1 pre-commit gate self-test
- 2026-11-20 — add `pew sync --drop-revoked` to discard a revoked device's
    backlog

#### Changed

- 2026-10-30 — screen the accounting ledger with precomputed key sets
- 2026-10-30 — stop repeating reads the sync already performed
- 2026-10-30 — hash only the anchor records, not the whole window
- 2026-10-30 — append model annotations in place
- 2026-10-30 — fan out the independent by-device reads
- 2026-10-30 — count alias collisions once in the pricing merge
- 2026-10-30 — fan out the independent reads in the team detail route
- 2026-10-30 — roll back the claude dedup set with a size marker
- 2026-10-30 — fold the storage-stats buckets once
- 2026-10-30 — aggregate season tokens over the window, not the view
- 2026-10-30 — fold the live-stats window once
- 2026-10-30 — sum the system total over the bases, not the view
- 2026-10-30 — read the admin usage comparison from the bases
- 2026-10-30 — skip the unused usage aggregates on record-driven pages
- 2026-10-30 — memoize the model-evolution chart rows
- 2026-10-30 — share one admin check across every mount
- 2026-10-30 — cache the merged pricing map per process
- 2026-10-30 — skip the accounting join for counter-only callers
- 2026-10-30 — walk count guards and delete cache pages in batches
- 2026-10-30 — resolve a public profile in one query
- 2026-10-30 — fold recent activity off the totals view
- 2026-10-30 — answer summary-only usage reads with one aggregate
- 2026-10-30 — assemble the request body once
- 2026-10-30 — project dropped accounting in the read Worker
- 2026-11-05 — look the public profile up once per request
- 2026-11-07 — read the KV cache with a weak rqlite read

#### Fixed

- 2026-10-26 — make reset's retained-state rewrite atomic
- 2026-10-26 — stop capping the session window that feeds the summary
- 2026-10-26 — validate and bound the public profile's explicit date range
- 2026-10-26 — reject non-existent calendar days in the admin usage
    comparison
- 2026-10-26 — drop the public profile's range cap that broke long seasons
- 2026-10-26 — reject non-existent calendar days on admin season dates
- 2026-10-26 — make the admin comparison honour a bare `to` date
- 2026-10-27 — align every dashboard window to the viewer's local calendar
- 2026-10-27 — correct the hourly pattern charts' window and device
    attribution
- 2026-10-27 — compute donut shares over all series, not a truncated set
- 2026-10-27 — stop the leaderboard lying about emptiness and losing members
- 2026-10-27 — make season registration counts converge and show server
    errors
- 2026-10-27 — mirror the fallback pricing status when /api/pricing fails
- 2026-10-27 — fall back to 7 days when the season tab outlives its season
- 2026-10-27 — repair dead live queries and harden RPC limits/paging
- 2026-10-27 — refuse admin privileges to bearer api_keys on every read path
- 2026-10-27 — emit canonical UTC session timestamps
- 2026-10-27 — drop contract-violating records instead of wedging the queue
- 2026-10-27 — stop losing copilot telemetry at EOF and on duplicate spans
- 2026-10-27 — keep queue cursors inside the file they index
- 2026-10-27 — reject non-canonical evidence interval timestamps
- 2026-10-27 — harden the authenticated JSON write routes
- 2026-10-27 — classify commented DDL, bound the health probe, answer 413
- 2026-10-27 — stop the Claude hook command from being shell-expanded
- 2026-10-27 — keep the Codex notify key inside the top-level TOML table
- 2026-10-27 — stop the OpenClaw uninstaller deleting config it never wrote
- 2026-10-27 — reclaim stale locks without racing another reclaimer
- 2026-10-27 — stop answering isAdmin=true for a Bearer api_key
- 2026-10-28 — answer 409 where a read-then-insert race loses on UNIQUE
- 2026-10-28 — mark skipped hooks with warnings as "!" instead of "✓"
- 2026-10-28 — tie-break season orderings by id
- 2026-10-28 — drop every malformed record in the tolerant baseline read
- 2026-10-28 — keep the pending queue when a full scan finds no source at
    all
- 2026-10-28 — validate dirtyKeys and restart past a stale offset in
    BaseQueue
- 2026-10-28 — bound the auth reconciliation probes with timeouts
- 2026-10-28 — reject a batch whose result count does not match its
    statements
- 2026-10-28 — terminate a torn queue tail before appending to it
- 2026-10-28 — skip TOML comments when scanning the codex notify array
- 2026-10-28 — stop the claude hook installer from dropping user data
- 2026-10-29 — stop losing OpenCode SQLite usage written after the first
    read
- 2026-10-29 — stop one refused accounting detail from blocking the outbox
- 2026-10-29 — apply the stale-offset guard to the accounting and evidence
    ledgers
- 2026-10-29 — enforce the server's numeric caps in the local accounting
    gate
- 2026-10-29 — treat an empty refusal list as a fully accepted batch
- 2026-10-29 — revoke the CLI api key in the break-glass reset
- 2026-10-29 — floor half-hour buckets the way the server does
- 2026-10-29 — bound grok session timestamps to the representable range
- 2026-10-29 — clamp opencode session durations to the ingest cap
- 2026-10-29 — give usage evidence the rejection filter it never had
- 2026-10-29 — skip an unprojectable evidence event instead of failing sync
- 2026-10-29 — invalidate the cached seasons list when a team is deleted
- 2026-10-29 — keep priced models a failed upstream refresh would erase
- 2026-10-29 — answer a concurrent device-alias conflict with 409
- 2026-10-29 — count copilot-cli log bytes from the data, not a probed EOL
    width
- 2026-10-29 — measure the last-fetch size cap in bytes
- 2026-10-29 — report a failed team fetch instead of showing seasons as
    unregistered
- 2026-10-29 — pre-split the by-device drill-down counters like its siblings
- 2026-10-29 — reject an unknown by-device granularity instead of serving
    daily data
- 2026-10-30 — stop spreading parsed rows into call argument lists
- 2026-10-30 — invalidate the cached seasons list after a snapshot is built
- 2026-10-30 — extend the remaining parsed-array merges without a spread
- 2026-10-31 — keep the stored snapshot on a ledger conflict instead of
    throwing
- 2026-10-31 — correct Hermes cache-split and Pi compaction attribution
- 2026-10-31 — hash passwords off the event loop and bound IP rate-limit
    keys
- 2026-10-31 — close the infra gaps a restart or a bad secret exposes
- 2026-10-31 — carry the cookie-security decision into the web image build
- 2026-10-31 — answer 503 when the password-derivation slot is exhausted
- 2026-10-31 — surface recovery conflict warnings from reset
- 2026-10-31 — stop reporting a busy reset as an invalid token
- 2026-11-01 — match KV prefixes above U+FFFF
- 2026-11-01 — tie-break session records by id
- 2026-11-01 — validate device request bodies
- 2026-11-01 — correct device activity times
- 2026-11-01 — restore focus after device deletion
- 2026-11-01 — focus a control after last device deletion
- 2026-11-02 — keep pending records when an empty scan finds only retired
    rows
- 2026-11-02 — reclaim a state lock left unreadable by a crashed write
- 2026-11-02 — stop reading an unopenable queue file as an empty one
- 2026-11-02 — stop suppressing host-switch warning by a sibling stage's own
    warning
- 2026-11-02 — read a copilot usage block whose closing brace ends the file
- 2026-11-02 — require the per-run marker before the E2E auth bypass opens
- 2026-11-02 — reject backslash and whitespace in the login callbackUrl
- 2026-11-02 — stop the IPv6 rate-limit key from throwing on malformed input
- 2026-11-02 — keep pricing-rebuild internals out of the 502 body
- 2026-11-02 — skip an oversized record instead of aborting the upload stage
- 2026-11-02 — separate the batch budget from the record sendability ceiling
- 2026-11-03 — name the real blocker when account deletion hits a foreign
    key
- 2026-11-03 — add admin season delete route and update account-delete
    blocker diagnosis
- 2026-11-03 — stop the account-delete diagnosis offering a withdraw the
    caller cannot use
- 2026-11-04 — bound each upload request with a timeout
- 2026-11-04 — keep one source's discovery failure from aborting the sync
- 2026-11-04 — stop a corrupt Hermes started_at from wedging the source
- 2026-11-04 — hold the Hermes high-water mark so a recovered dip is not
    double-counted
- 2026-11-05 — keep CSRF cookies out of shared caches
- 2026-11-05 — retry a response whose body cannot be read
- 2026-11-05 — isolate a session-sync discovery failure to its source
- 2026-11-05 — keep the G2 cache untouched when the scan is forced
- 2026-11-05 — delete a partially created team row when the batch fails
- 2026-11-05 — return a real 404 for a missing public profile
- 2026-11-05 — compute Hermes cache deltas per component, not on the sum
- 2026-11-06 — give every read RPC a transport deadline
- 2026-11-06 — reject an inverted from/to range in every date-based route
- 2026-11-06 — three unrecoverable state bugs in non-sync paths
- 2026-11-06 — forward the read-RPC timeout knobs into the web container
- 2026-11-06 — claim the CLI api_key atomically
- 2026-11-06 — answer 400 for a non-object JSON body on the public auth
    routes
- 2026-11-06 — require booleans for the admin season toggles
- 2026-11-06 — keep success when the post-commit cache invalidation fails
- 2026-11-06 — 404 instead of a dangling reset token for a missing user
- 2026-11-06 — clamp an explicit session-record limit
- 2026-11-07 — bound and serialize the scheduler's daily tick
- 2026-11-07 — truncate and lower-clamp every LIMIT/OFFSET parameter
- 2026-11-07 — read the duplicate-alias answer from the key worker-read
    sends
- 2026-11-07 — derive the admin compare window from local calendar days
- 2026-11-07 — drive the auto-register toggle from the team state
- 2026-11-07 — drop stale async responses in three client views
- 2026-11-07 — stop the queue from silently stranding a backlog
- 2026-11-07 — refuse a Retry-After longer than the lock can be held
- 2026-11-07 — verify the state lock still belongs to us before mutating
- 2026-11-07 — honour the admin invite list's documented bound
- 2026-11-07 — stop sync-prices from rewriting the baseline on bad input
- 2026-11-07 — make the AST gates fail closed on an unreadable subtree
- 2026-11-07 — report release failures, and never leave a half-bumped tree
- 2026-11-07 — confirm lock ownership on every acquisition path
- 2026-11-07 — handle a missing gh, and refuse an unverifiable stale-version
    check
- 2026-11-08 — count the ledger's autoindex when verifying the merged schema
- 2026-11-09 — require an existing device before writing a revocation
- 2026-11-09 — require vitest coverage output on index snapshot
- 2026-11-10 — enforce coverage summary and threshold probes
- 2026-11-10 — accept any rejection for missing coverage report probe
- 2026-11-10 — add WorkBuddy to the upload-contract source whitelist
- 2026-11-10 — keep the startup override out of the disposal budget
- 2026-11-10 — hash snapshot files; tolerate inode reuse in local-only tests
- 2026-11-10 — run S2 lint via bunx biome on PATH-less runners
- 2026-11-10 — exit the runner deterministically once cleanup has finished
- 2026-11-11 — remove the build-interrupt abort listener on a normal run
- 2026-11-11 — keep the G2 cache working in a git worktree
- 2026-11-11 — prove the index-only probe with a type error
- 2026-11-13 — name the cache policy on per-user device and settings
    responses
- 2026-11-13 — trim team name and nickname before validating
- 2026-11-13 — apply the API's private-profile rule to /u/[slug]
- 2026-11-13 — reject non-boolean season flags on create
- 2026-11-13 — bound the D1 and ingest forward requests
- 2026-11-13 — stop counting a missing OpenCode database as scanned
- 2026-11-13 — bound the headless login request
- 2026-11-13 — advance the leaderboard counter instead of randomblob
- 2026-11-13 — stop losing batches when sync fails after reading them
- 2026-11-13 — order truncated queries by a unique key
- 2026-11-13 — tie-break the remaining list orderings
- 2026-11-13 — reject malformed TOML string arrays instead of guessing
- 2026-11-14 — skip out-of-range copilot span timestamps instead of throwing
- 2026-11-14 — write the credentials file atomically
- 2026-11-14 — create device.json atomically without rewriting the config
- 2026-11-14 — cap the RPC request body
- 2026-11-14 — re-offer a freed season seat to the user's other team
- 2026-11-14 — rate-limit the public leaderboard endpoint
- 2026-11-15 — re-offer a freed season seat in the leave transaction
- 2026-11-15 — give every atomic write its own temp file
- 2026-11-15 — mint one device id when several processes first-use
    device.json
- 2026-11-15 — re-offer the roster a season withdrawal takes away
- 2026-11-15 — make the bulk roster sync independent of team order
- 2026-11-15 — rate-limit the public season leaderboard
- 2026-11-16 — guard first-admin bootstrap inside the statements
- 2026-11-16 — prove the backup opens before replacing the old one
- 2026-11-16 — stop the run-log directory from growing without bound
- 2026-11-16 — sweep expired cache rows on their own timer
- 2026-11-17 — bound copilot-otel span times by the ingest contract
- 2026-11-17 — serve read APIs identity-encoded and compress at the edge
- 2026-11-17 — upgrade next to 16.4.5 for GHSA-mfr8-8qww-v76h
- 2026-11-17 — log season-leaderboard session-stats failures
- 2026-11-18 — serialise the upgrade backup with the cron job's lock
- 2026-11-18 — warn instead of refusing when the host has no flock
- 2026-11-18 — keep pricing known-good when a refresh is not really one
- 2026-11-18 — show a failed teams load instead of "you're in no teams"
- 2026-11-18 — stop reporting a failed member list as an empty one
- 2026-11-18 — stop showing an empty or silently-unchanged state on failure
- 2026-11-18 — never publish an older pricing result over a newer one
- 2026-11-19 — report a discarded pricing run as skipped, not as ok
- 2026-11-19 — keep a team's leaderboard instead of silently showing the
    global one
- 2026-11-19 — stop telling the operator "Prices updated" when nothing
    changed
- 2026-11-19 — show failed panel loads instead of empty charts and blank
    forms
- 2026-11-19 — report refused admin and device actions instead of doing
    nothing
- 2026-11-19 — say when the admin invite and snapshot checks could not run
- 2026-11-19 — stop reading a damaged cursor file as a fresh state directory
- 2026-11-19 — reject a cursors.json whose fields do not have the cursor
    shape
- 2026-11-19 — reject a session-cursors.json without a usable files map
- 2026-11-19 — validate the two cursor fields the scan iterates before
    reading files
- 2026-11-19 — stop a non-object queue state file from aborting every sync
- 2026-11-19 — keep an unreadable config from being merged away or read as
    logged out
- 2026-11-19 — keep a cursor when the file cannot be examined, not just when
    it is missing
- 2026-11-19 — validate the whole commit journal before recovery writes
    anything
- 2026-11-19 — wait for the fallback browser log instead of assuming its
    ordering
- 2026-11-20 — compare equal lengths before padding, so an early length
    mismatch cannot mask a byte difference
- 2026-11-20 — do not count records a revoked device dropped as ingested
- 2026-11-20 — resolve the web container by compose service, and make
    NO_RESTART verify the image label
- 2026-11-20 — fail the password UPDATE when it matches no row instead of
    printing "updated"
- 2026-11-20 — replace the one-shot error listener once listen succeeds, so
    later errors are not swallowed
- 2026-11-20 — read the revocation set in the same batch as the write, so
    the receipt cannot come from a weak read
- 2026-11-20 — rate-limit the public profile API per client
- 2026-11-20 — insert invite codes in one batch
- 2026-11-20 — name the revoked-device accounting receipt for what it is
- 2026-11-20 — record refused keys as pending for legacy offset-mode queues
    too
- 2026-11-20 — keep port slices below the operating system ephemeral range
- 2026-11-20 — raise the profile rate limit to 240 per 60 s
- 2026-11-20 — revoke unused login codes on password change, and claim a
    code exactly once
- 2026-11-20 — stop the page gate from treating an invalidated session as
    signed in
- 2026-11-20 — move login-code generation rate limiting after authentication
    and count per user
- 2026-11-20 — bound pagination offsets, order live epochs, and revoke login
    codes on an offline password change
- 2026-11-21 — stop the failure and skip paths of a sync from losing tokens
    silently
- 2026-11-21 — order and compare the Grok timeline by instant, so offsets
    cannot misattribute a model
- 2026-11-21 — treat a null or array models block from models.dev as a
    failed fetch
- 2026-11-21 — only offer recovery when no journal is actually pending
- 2026-11-21 — assign port slices by pool worker id instead of hashing
    workers into the same slice
- 2026-11-21 — move CLI login rate limiting after authentication and count
    per user
- 2026-11-21 — persist the pending set before the offset, so a crash between
    the writes cannot lose refusals
- 2026-11-21 — quarantine records the server calls an invalid source instead
    of wedging the queue
- 2026-11-21 — do not treat an empty price document as a successful refresh;
    fix last-fetch write order and recovery precedence
- 2026-11-21 — bound the invalid-source strip by batch length, so a fourth
    invalid source cannot stall the queue
- 2026-11-21 — revoke unused password-reset tokens during a break-glass
    password change
- 2026-11-21 — re-check the registration inside the roster insert, so a
    withdrawal cannot leave a stranded seat
- 2026-11-21 — isolate a damaged Antigravity step instead of skipping the
    whole source
- 2026-11-21 — parse a zone-less timestamp as UTC and refuse an impossible
    calendar day instead of bucketing it
- 2026-11-21 — count token events dropped for a missing timestamp and warn
    instead of losing them silently
- 2026-11-21 — treat a DAILY_INTERVAL_MS below one minute as a
    misconfiguration and fall back to 24 h
- 2026-11-21 — set connection and request timeouts on the R2 client
- 2026-11-21 — cap NextAuth POST bodies at 16 KiB
- 2026-11-21 — rate-limit `/api/live` per IP and make the health ping
    abortable
- 2026-11-21 — drop unparseable turn timestamps from the Grok timeline
- 2026-11-21 — floor `hour_start` to the half-hour bucket at the trust
    boundary
- 2026-11-21 — validate nested cursor field shapes on recovery
- 2026-11-21 — give the scheduler a stop window longer than the app's own
    forced-exit bound
- 2026-11-21 — check Authorization before reading the request body in the
    transport layer
- 2026-11-21 — reject cross-site navigation to `/api/auth/cli`
- 2026-11-21 — validate RPC array and cache parameters before binding them
    into SQL
- 2026-11-21 — cap concurrent accounting-details uploads
- 2026-11-22 — name `private, no-store` on every private read response
- 2026-11-22 — rate-limit `login-options` and the seasons list per IP
- 2026-11-22 — trim organization and season names, and cap a registered
    display name at 64 characters
- 2026-11-22 — answer 409, not 500, when an organization slug update loses
    on UNIQUE

### Review round 58 (2026-11-26)
- 2026-11-26 — reclaim an empty `state.lock.reclaim` left by a crash between
    the O_EXCL create and the owner write; previously every later sync,
    upload and reset stayed busy forever
- 2026-11-26 — keep a Grok session retryable when `signals.json` is corrupt:
    the repair does not change the `summary.json` fingerprint, so returning
    null had made the "skip this round" permanent
- 2026-11-26 — refuse to advance an OpenCode JSON message cursor when the
    file cannot be read or parsed, matching the JSONL parse-failed contract
- 2026-11-26 — drop a damaged OpenCode SQLite session cursor instead of
    feeding a string watermark into `time_updated >= ?` forever
- 2026-11-26 — count `pew status` pending records from `dirtyKeys`, not the
    upload byte offset, so refusals are visible and committed history is not
    reported as pending
- 2026-11-26 — reject an invalid selfhost upgrade health timeout before
    backup/build/restart, so a typo cannot skip health and provenance checks
- 2026-11-26 — bound every rqlite exec in `backup.sh`; a hung cron backup
    could otherwise hold the shared flock that upgrade.sh needs
- 2026-11-26 — compare the transport Bearer with padded constant-time logic,
    matching both Workers' secureCompare
- 2026-11-26 — recheck team membership when re-offering a season seat, so a
    member kicked between read and write cannot reappear on the roster
- 2026-11-26 — order first/last seen by epoch (`julianday`) in usage, users
    and admin RPCs, so legacy offset-bearing timestamps cannot invert them
- 2026-11-26 — clarify the CLI ingest mirror's deliberate `workbuddy` superset
    and the auth-code route's session-or-Bearer contract

### Review round 60 (2026-11-28)

- 2026-11-28 — accounting detail records normalize every model through
    `usageLabel`, not only evidence rows. A unicode / over-128-char /
    secret-shaped model failed the local label gate, was dropped with only a
    per-source warning, and its cost details never uploaded (a codex
    zero-value tombstone with such a model wedged `base_mismatch` forever).
    Ported from the combined line's c84b0342.
- 2026-11-28 — the OpenCode SQLite queries guard `json_extract` with
    `json_valid`: one corrupt `data` blob used to raise "malformed JSON" and
    fail the whole statement, so the driver skipped OpenCode on every run
    (cursor never advanced) and the row-level `skippedCorrupt` counter added
    in round 59 could never see the row. Corrupt rows now come back with
    `role = NULL` and are counted and warned about.
- 2026-11-28 — an incomplete Antigravity snapshot keeps the prior value of
    every bucket it already had, not only of absent keys: a skipped corrupt
    step lowered that hour's computed total, and the partial scan used to
    overwrite the already-uploaded (higher) value. New buckets still land; a
    complete scan still replaces wholesale and tombstones removals.
- 2026-11-28 — the season admin surfaces a failed roster backfill. The route
    commits the toggle and reports "run Sync Rosters" as `warning` on the
    200; the edit form read only `error` and claimed plain success, so the
    one case needing admin action was invisible. The composed message is a
    pure, tested helper.
- 2026-11-28 — a season switch no longer leaves expanded team rows claiming
    "No members to display": the row keeps its expanded state across the
    slug change while the hook clears the member cache. The row now
    auto-loads once (`shouldAutoLoadMembers`, tested), and an empty answer
    marks the team loaded so it cannot refetch in a loop.
- 2026-11-28 — `upgrade.sh` normalizes `PEW_UPGRADE_HEALTH_TIMEOUT_S` to base
    10 before arithmetic: "08" passed the decimal precheck but `$(( … + 08 ))`
    aborted as octal after the build and restart, skipping the health wait
    and the provenance check.
- 2026-11-28 — dynamic pricing refuses to publish when the stored catalogue
    cannot be read during a source failure: the empty layer would have been
    rebuilt from baseline + cache and written over history. A status-aware
    `readDynamicResult` distinguishes "nothing stored" from "KV did not
    answer"; the skipped run reports `ok=false`, `skippedReason` and a kv
    error.
- 2026-11-28 — admin storage / compare / organizations / seasons disable
    SWR focus revalidation: a focus refresh racing an in-flight write could
    land its pre-write snapshot after the write's `mutate` and revert the
    cache (the race 58ba9644 closed on the invite page).

### Review round 63 (2026-11-29)

- 2026-11-29 — the bulk roster sync re-checks team membership in its delete.
    Round 62 added the guard on the event-driven path only; admin Sync Rosters
    and the allow_roster_changes backfill still removed a seat from a stale
    read, so a user who left and rejoined lost their live seat.
- 2026-11-29 — a JSON line that is literally `null` no longer wedges a file.
    `JSON.parse("null")` succeeds, so the property read after each per-line
    parse threw outside its catch: the file never advanced past that line
    (grok, codex and the claude/pi/codex/openclaw session readers), a queue
    line pushed a null record the aggregate step crashed on, and an OpenCode
    message file of `null` failed its session. Every line-scoped parse now
    requires an object; Copilot CLI's telemetry buffer treats a null block as
    complete-and-unusable instead of an incomplete one it re-reads forever.
- 2026-11-29 — every "schema predates the migration" branch accepts the read
    Worker's marker. Only two callers matched `MISSING_TABLE_MARKER`; the other
    35 still matched the raw SQL text the DbRead path never returns, so a
    pre-migration database answered 500 instead of the chosen 503/fallback.
    Centralized in `lib/missing-table.ts`, with the organizations listing now
    covered by a direct test.
- 2026-11-29 — Hermes sessions whose `started_at` is NULL are counted instead
    of dropped by the query's `IS NOT NULL` filter; they take the parser's
    documented epoch fallback.
- 2026-11-29 — an OpenClaw message with an empty or whitespace model falls back
    to `unknown` instead of an empty-string bucket the upload contract rejects
    (the record was dropped locally, losing its tokens).
- 2026-11-29 — a discarded `cursors.json` or `session-cursors.json` is
    reported. The fallback to an empty state is a full rescan, and with rotated
    logs the reproduced buckets upload smaller; the warning now says so.
- 2026-11-29 — Grok model attribution and Copilot OTel span timestamps read
    zone-less values as UTC (`parseSourceInstant`), not in the host timezone,
    so the same log picks the same model and hour bucket on every machine.
- 2026-11-29 — pricing: the never-published sentinel no longer renders as
    "Updated 1/1/1970" (`NEVER_SYNCED_AT` moved to @pew/core); a pre-reset
    load settling no longer clears the post-reset request's in-flight entry
    (which caused a redundant third fetch); the double-KV-failure skip path
    reports never-synced instead of `lastSyncedAt: now`.
- 2026-11-29 — worker-read: the four internal season helpers share the `isId`
    bound instead of a non-empty check.
- 2026-11-29 — wording and docs: failed auto-registration names the likely
    member conflict; `docs/30` and `AGENTS.md` name the reusable `nocoo/base-ci`
    quality workflow instead of retired api-e2e/browser-e2e jobs; the selfhost
    README's backup examples use `$HOME/pew-backups`, matching `upgrade.sh`.
- 2026-11-29 — reviewed and left as is (verified): the account-delete partial
    batch retry window is documented in the route comment; direct-connect
    `X-Forwarded-For` rotation is a documented prerequisite in the selfhost
    README and hardening docs; L2/L3 folded into the reusable quality workflow;
    worker-read tests were already typechecked by `tsconfig.test.json`.

### Review round 62 (2026-11-28)

- 2026-11-28 — an unreadable Antigravity database no longer tombstones the
    usage it exclusively owned. Round 61 isolated each database file and counted
    it in `skipped.files`, but the removal gate still only looked at skipped
    steps and sessions, so a partial scan was treated as complete: the failed
    file's buckets uploaded as zeros over already-uploaded history (the whole
    source when every file failed). The gate now includes `files > 0`. The
    first-pass fingerprint read is isolated the same way (an EACCES there used
    to abort the whole source), and session sync warns about skipped files
    instead of silently missing their sessions.
- 2026-11-28 — Hermes evidence accounting groups use the evidence endpoint's
    model spelling. Round 63 corrected this entry: the server's base match binds
    the accounting *record* model (already normalized), not the group model, so
    there was never a base-match failure — the change only makes the displayed
    group model agree with the record.
- 2026-11-28 — the ledger recovery message warns that moving the ledger aside
    replays already-accounted usage. The evidence/accounting ledgers are also
    Hermes' allocation watermark, so "move it aside" alone invited a double
    count; restoring from a backup is now the first instruction.
- 2026-11-28 — the admin check distinguishes "not an admin" from "could not
    answer". `/api/admin/check` answered a database error as 200 + false, and
    every admin page redirected home on `!isAdmin` even while rendering the
    availability notice; both now require a definitive denial (`status: "ok"`),
    and a failed flag read answers 503.
- 2026-11-28 — the season edit form submits name and dates only when touched.
    Value-diffing against the season prop, which SWR updates underneath an open
    form, let a rename write back the end date another admin had just extended.
- 2026-11-28 — a roster delete re-checks team membership in the statement. A
    stale member snapshot (kick after the read, rejoin before the delete) used
    to remove the rejoiner's season seat for good, the mirror of the insert
    guard added earlier.
- 2026-11-28 — pricing cache resets survive an in-flight load. A load that
    began before `resetPricingMapCache` used to write its pre-reset catalogue
    back into the cache when it resolved, hiding fresh prices for 60 s.
- 2026-11-28 — auto-registration reports teams it failed to register. Per-team
    batch/read failures were counted as conflict skips and the 201 carried no
    warning; they are now a separate `failed` count that adds a `warning` to the
    201 body, an empty roster no longer runs `DELETE … IN ()`, and a failed
    compensation delete is logged with the leftover ids.
- 2026-11-28 — a skipped pricing sync no longer claims it synced. The
    unreadable-meta skip echoed `lastSyncedAt: now`; it now reports the zero
    instant (never synced), and the newer-run skip echoes the published meta.
- 2026-11-28 — the `isSource` ↔ `SOURCES` parity guard is back, asserted
    against whichever core set the tree carries (round 62 removed it on this
    line while dropping workbuddy), and `checkedRecord` gained a test that its
    embedded source list admits exactly `VALID_SOURCES`: the literal has to
    stay embedded because core is a types-only devDependency absent from npm
    installs.
- 2026-11-28 — remaining season RPCs reject non-string ids with 400
    (`checkMemberConflict`, `getSnapshots`, `getMemberSnapshots`,
    `getTeamMembers`), completing round 61's isId sweep.
- 2026-11-28 — "schema predates the migration" survives the DbRead path.
    worker-read never echoes raw SQL, so the pre-migration fall-throughs
    (profile access, organizations listing) could never fire there; the worker
    now answers a fixed `MISSING_TABLE_MARKER` for a missing table and both
    callers accept it.
- 2026-11-28 — `upgrade.sh` explains a failed `docker compose up -d` instead
    of dying inside `set -e`: it names the half-applied state (a failed migrate
    leaves web on the old image) and where to look, and `--dry-run` no longer
    creates the backup directory. The script also records the commands it
    actually runs in `PEW_UPGRADE_ARGV_LOG`, so the suites can distinguish an
    invoked `compose up -d` from a `compose config` probe.
- 2026-11-28 — docs: `docs/03-data-pipeline.md` describes the accounting detail
    model domain (non-empty ≤1024, same as the token endpoint) instead of the
    retired ASCII-label rule; the `sync.ts` default branch and the
    `vitest.config.ts` comments no longer claim guards they do not provide.

### Review round 61 (2026-11-28)

- 2026-11-28 — accounting details keep the raw model, and the server's
    accounting boundary accepts the token endpoint's model domain (non-empty,
    ≤1024) instead of the ASCII label rule. Round 60's normalization split the
    detail from the token bucket (the base lookup is an exact `model = ?`), so
    every non-ASCII model's detail answered `base_mismatch` forever, the ledger
    key missed `previous` and evidence revisions reset to 1; two such models in
    one hour could also collide on one key.
- 2026-11-28 — the pricing newer-run guard reads the publication metadata with
    the tri-state `readMetaResult`: a KV error used to collapse to "never
    published" and let a slow stale run replace a newer catalogue.
- 2026-11-28 — the season edit form submits a toggle only when the operator
    touched it. The local toggle state is initialized once while the season
    prop updates on SWR revalidation, so diffing against the moving prop let a
    name-only edit write a stale toggle back over another admin's change.
- 2026-11-28 — an incomplete Antigravity snapshot now takes a shared bucket's
    fresh value when it is strictly larger (real growth from a concurrent
    session). Keeping the prior value unconditionally froze all growth on every
    existing bucket while any step kept failing to parse.
- 2026-11-28 — season leaderboard session counters report
    `session_stats_unavailable` and render "—" when the stats query failed,
    instead of a confident "0 sessions / 0s"; creating a season surfaces a
    failed best-effort auto-registration as a `warning` and rolls a failed
    batch back by the fresh ids it generated (hosted D1 batches are not
    documented atomic); joining or kicking a member surfaces a failed roster
    sync as a `warning` on the 200.
- 2026-11-28 — admin pages show a retryable notice when `/api/admin/check`
    cannot answer instead of redirecting home as if the caller were not an
    admin. Private-profile access checks distinguish a missing table from a
    read failure: the latter answers 503 instead of 404 for a real teammate.
- 2026-11-28 — `/api/organizations` sends `private, no-store`; a 207 pricing
    rebuild that wrote entries resets the in-memory price map; the price
    refresh banner describes a skipped run by its actual reason; season RPC
    identifiers are validated as strings (400, not 500); admin storage/compare
    regained explicit refresh buttons (their focus revalidation is off and they
    have no writes).
- 2026-11-28 — CLI: one unreadable Antigravity database is isolated (`failed`,
    counted as a partial scan) instead of failing the whole source and freezing
    the readable files' uploads; the OpenClaw fast-path no longer requires the
    literal `totalTokens`; a historical Pi compaction with a bad timestamp is
    counted once, not on every sync; an invalid evidence/accounting ledger
    error explains how to recover (`pew reset` keeps both files on purpose).
- 2026-11-28 — the leading-zero `upgrade.sh` test now waits two health polls so
    the health deadline is actually evaluated; on bash 3.2 the previous test
    passed with the normalization removed (an arithmetic error there prints but
    does not abort). The provenance-mismatch message also points at a failed
    compose service (e.g. migrate) leaving the old web container running.

### Review round 59 (2026-11-27)
- 2026-11-26 — a partial Antigravity snapshot no longer zeroes history: a
    corrupt step or out-of-range session dropped keys from the fresh set, and
    the partition replace wrote all-zero tombstones over uploaded usage.
    Corrupt steps are quarantined, an incomplete snapshot degrades to
    add-only, and a full scan's authority is limited to the buckets it
    actually saw — a missing source no longer wipes its pending rows.
- 2026-11-26 — `backup.sh`'s timeout watchdog no longer leaves an orphan
    `sleep` holding the shared flock: the child inherited the fd and kept the
    lock until `PEW_BACKUP_TIMEOUT_S` after every successful backup, failing
    cron and `upgrade.sh`'s `flock -n`. `docker compose cp` gains the one
    missing timeout.
- 2026-11-27 — OpenCode directory mtimes are stamped only after a successful
    read/parse (a failed directory used to be fast-skipped forever, since a
    fix in place does not change its mtime), and a parse failure restores the
    previous mtime so round 58's retry promise holds.
- 2026-11-27 — OpenCode session collection defers on read refusal instead of
    advancing the watermark over a file it could not read; SQLite rows with
    corrupt `data` JSON are counted and warned (`skippedCorrupt`).
- 2026-11-27 — Grok `summary.json` read refusal defers the session (the
    cursor key is the summary's mtime+size, which a permission fix never
    changes); the sessions tree no longer swallows read errors that
    mislabelled every `inference_done` into `grok-unknown`.
- 2026-11-27 — Codex v2 migration writes zero-value accounting details when
    it zeroes token buckets; without the matching tombstone the old non-zero
    basis replayed forever as `base_mismatch`.
- 2026-11-27 — `state.lock` only treats positive safe integers as PIDs (`0`,
    negatives and non-integers permanently "proved" liveness and wedged every
    command), non-ENOENT read errors fail closed instead of looking like a
    corpse, and a structurally corrupt `sync-commit.json` is quarantined and
    warned instead of failing every run until deleted by hand.
- 2026-11-27 — `pew reset`'s retired-session offset counts only the lines the
    rebuild keeps; a parseable-but-rejected line shifted the offset past
    pending rows, skipping them on every later upload.
- 2026-11-27 — `pew status` reports OpenCode directories skipped this round,
    not the whole persisted dirMtimes map.
- 2026-11-27 — evidence events over the upload contract's bounds (1e9 tokens
    / 1e8 calls) are dropped at the projection site with a warning; the
    durable ledger is never cleared by reset, so such a row used to be an
    unclearable leftover whose warning repeated every drain.
- 2026-11-27 — the ponytail audit gate rejects a reset that drops either
    durable ledger, with negative probes for evidence and accounting.
- 2026-11-27 — selfhost upgrade validates the rendered rqlite credentials
    before the backup block (it used to stop containers and copy the database
    only to fail afterwards), and the guard also matches `export`/indented
    forms; the d1-http transport authorizes before buffering the body, so an
    unauthenticated connection cannot make the process read up to 8MB.
- 2026-11-27 — worker-read validates window/filter parameters by type (an
    object became a 500, a number compared against a TEXT column silently
    cleared the filter), bounds `leaderboard.getSnapshot` to its five known
    filter keys, and reports a failed pricing-KV read separately from a cold
    start.
- 2026-11-27 — `devices.list` and the session side of `admin.getStorageStats`
    aggregate first/last seen by epoch like `df354c53` did for the token
    side; legacy offset-bearing timestamps inverted them in text order.
- 2026-11-27 — Web ingest passes the Worker's 400/413/429/503 through instead
    of flattening them to 500: the CLI matches on the Worker's
    `invalid source "X"` text to strip a rejected source, and 413 bytes are
    never valid on retry. `reset-password --email` trims and lowercases like
    the registration route.
- 2026-11-27 — admin Compare's Daily Avg divides by window days
    (`windowDays`) instead of days with data (a mostly-idle window was
    inflated ~3×), and a duplicate email on the invite path returns 409
    instead of 500.
- 2026-11-27 — batch roster sync, the `allow_roster_changes` backfill and
    season auto-registration gained the in-statement `team_members` EXISTS
    guard (a captain kicked between read and write could be reseated); a
    failed backfill in PATCH /api/admin/seasons answers 200 + warning and
    stays retryable instead of committing and then 500-ing.
- 2026-11-27 — `/api/pricing` is rate limited per IP (own bucket, 240/min)
    like the public leaderboards: it is anonymous, ~0.5MB per response, and
    loaded by every dashboard page.
- 2026-11-27 — `/api/users/[slug]` bumps a bare `to` by one day (the RPC
    compares `hour_start < to`, so the last day was silently cut) and `days`
    uses `trailingLocalDays` like `/api/usage` and `/api/sessions`.
- 2026-11-27 — useAdmin caches only authoritative answers; a network blip
    used to be cached as "not admin" for five minutes, hiding admin pages and
    navigation with no explanation.
- 2026-11-27 — /devices "All Devices" aggregates every device instead of
    silently snapping back to the first one.
- 2026-11-27 — hourly-usage's "last 72 hours" window advances with the clock
    (half-hour anchored so SWR keys stay stable) instead of freezing at mount.
- 2026-11-27 — admin compare/storage no longer render "No users found" /
    "No cached entries" beneath a failure banner; the empty claim appears
    only when the load succeeded.
- 2026-11-27 — teams create/join ignore a second Enter while the request is
    in flight, org member search discards stale responses by request id, and
    useLeaderboard no longer calls setState from inside a setState updater.
- 2026-11-27 — the pricing tooltip says prices may be stale when a background
    refresh fails with cached rows on screen.
- 2026-11-27 — the profile dialog surfaces a failed seasons fetch (the season
    tab used to vanish exactly as if no season existed), season team
    expansion treats a 200 without a member list as "could not load" instead
    of "no members", and the admin invite-code switch is no longer re-derived
    from a focus revalidation that can carry the pre-PUT value.
- 2026-11-27 — removed `useFetchData`'s `initialLoading` option, documented
    but never read.
- 2026-11-27 — `backup.sh` no longer carries an EXIT trap for a background
    child to inherit. Bash executes an inherited EXIT trap in background
    subshells that end on their own, and on bash 5.2 under load the cleanup
    trap ran inside one mid-run, deleting the staging directory and the
    in-container archive so the copy died with "Could not find the file"
    (intermittent CI failures across different cases). The run body now
    executes as a child shell; the parent waits for it, cleans up exactly
    once and mirrors the exit status, and signals are handled in the parent.
    The watchdog is an external `sh` launched with descriptors 3–9 closed —
    nothing to inherit, and its `sleep` never holds the caller's flock (a
    probe confirms the lock is free right after both successful and failed
    runs). A static test rejects reintroducing an EXIT trap.

## v3.5.1

### Changed
- Bump minor/patch dependencies (@aws-sdk/client-s3, @biomejs/biome, @types/node, oxc-parser, wrangler).

## v3.5.0

### Added
- Revoke or restore devices, inspect recent activity, and delete device metadata without deleting historical usage.
- Ignore new device-tagged usage, accounting, and evidence uploads for revoked devices while preserving historical totals.

### Limitations
- Session uploads have no device ID and continue to be recorded at the account level after a device is revoked. Untagged token uploads also remain unaffected.

### Operations
- Apply `scripts/migrations/034-device-revocations.sql`, deploy the ingest and read Workers, then deploy Web. Coordinate the automatic Web deployment to preserve this order.
- Web is 3.5.0; core and both Workers are 3.3.4. The CLI remains unchanged.

## v3.4.3

### Changed
- Join Tailscale via workload identity federation before SSH during jp2 release deploy; pin shared base-ci to the Tailscale-enabled deploy workflow.

## v3.4.2

### Changed
- Bump minor/patch dependencies (@aws-sdk/client-s3, @biomejs/biome, @cloudflare/workers-types, lucide-react, wrangler, @types/bun, next) and override undici to 7.30.1 for security advisories.

## v3.4.1

### Changed
- Upgrade the Web dashboard to Basalt 3.2.1, including its focus and container-boundary refinements.
- Move Web deployment to the pinned shared Docker CD workflow: successful main CI builds GHCR images and deploys an immutable digest to jp2.
- Complete the pew.md cutover with Full (strict), shared authenticated origin pulls and validated Caddy hot reloads; retain the stopped Railway service and its recovery records.
- Document private and public acceptance, native Cloudflare-edge IPv6 checks, and phase-aware routing and stopped-Railway recovery procedures.
- Keep CLI, core and Workers at their independent 3.3.3 versions; this Web-only release does not publish npm or redeploy Workers.

### Fixed
- Build the standalone Web image without application credentials and inject the unchanged application variables only at runtime.
- Verify image digest, source revision, runtime version and database health during deployment, with credential-free native/startup container smoke checks.
- Reject isolated unsafe Docker smoke-test arguments and NODE_OPTIONS assignments with independent mutation controls.

## v3.4.0

### Changed
- Upgrade Basalt to 3.2.0, lucide-react to 1.60.0, and the AWS S3 SDK to 3.1154.0.
- Upgrade Wrangler to 4.151.3, Workers types to 5.20261019.1, and oxc-parser to 0.155.0.
- Upgrade Vite to 8.3.4 in the Vitest toolchain, resolving the reported Vite security advisories without changing the Next.js application framework.
- Release the Web dashboard independently. Root and Web are 3.4.0; CLI, core, and Workers remain 3.3.3. No npm CLI package is published with this release.

### Fixed
- Preserve dashboard layout state and client navigation when following internal links.
- Keep the mobile navigation drawer padding-free between the small and desktop breakpoints after the Basalt upgrade.
- Wait for tooltip exit completion before subsequent browser-test interactions, retaining content and privacy assertions.

## v3.3.3

### Changed
- Bump minor/patch dependencies (AWS SDK, Cloudflare workers-types, wrangler, lucide-react, next, react, Playwright, vitest, oxc-parser)

## v3.3.2

### Changed
- Bump minor/patch dependencies and resolve OSV advisories for next, sharp, and source-map-js

## v3.3.1

### Changed
- Sync Next.js lockfile for 16.3.8
- Upgrade Next.js from 16.3.6 to 16.3.8

### Fixed
- Tolerate missing E2E build output

## v3.3.0

### Added
- Collect antigravity cli usage

### Changed
- Wait for hydrated usage information
- Retire six usage collectors
- Ignore newly reported upstream cves

### Fixed
- Repair retired hook lifecycle safely
- Preserve usage across reset and custom paths

### Removed
- Remove legacy test db configs and dead code

## v3.2.0

### Added

- Clarify usage trends and agent charts
- Retain one hundred chart models

### Changed

- Settle responsive trend acceptance frames
- Require populated page and module readiness
- Bound native migration startup budgets
- Reject hidden api and gate failures
- Keep pricing details in info overlays
- Cover compact info across public pages
- Simplify public pricing information
- Move usage notes into header info

### Fixed

- Size standalone agent share charts
- Bound accounting aggregation row size
- Retain focus on information triggers
- Align hourly timeline model limit

## v3.1.1

### Fixed
- Use indexed public-user/time searches for leaderboard session aggregates instead of scanning all session history on every snapshot fill.
- Preserve exact results for time, source, team and organization filters, with native SQLite query-plan regression coverage.
- Wait for the existing resize debounce before checking chart animation completion in browser acceptance tests.

## v3.1.0

### Added
- Cache complete leaderboard rankings and session statistics in revision-scoped KV snapshots and bounded server memory, shared across page sizes and offsets.
- Invalidate rankings atomically on privacy, account and membership changes while preserving live scoped authorization.
- Restart pagination when its snapshot changes; expose process-local cache counters through the admin cache API.

### Fixed
- Use indexed first-seen lookups and time/source range indexes instead of scanning unrelated usage history.
- Bound leaderboard RPC duration, in-flight fills and cache admission; preserve absolute expiry and exact token accounting.
- Keep model-filter limits aligned with ingest and reject corrupt cache fields without disclosing stale identities.
- Keep isolated D1 migration processes offline and verify the actual Worker/KV cold and warm paths.
- Restore isolated API/browser release gates and await ready calendar geometry in browser tests.

### Removed
- Replace the three page-level leaderboard RPCs with revision and complete-snapshot reads; do not retain obsolete query paths in the final release.

## v3.0.6

### Fixed
- Reject deleted-account sessions and missing Worker secrets; retire short team invitation codes.
- Remove notifier package auto-installation and hash raw project identifiers at parser boundaries.
- Apply current privacy settings before leaderboard pagination and remove deleted contributions from frozen season snapshots.
- Make D1 write batches atomic, enforce season withdrawal and registration boundaries, and keep snapshot team/member totals consistent during deletion.
- Limit JSON/multipart request bodies and image decoding; strip unknown ingest fields.
- Bound submitted counts and reject unsafe database, cached and Web aggregates instead of returning rounded integers.
- Keep large leaderboard and season identifier lists within D1 query parameter limits.

### Removed
- Replace the internal arbitrary SQL read endpoint with typed RPC methods.
- Remove global leaderboard result caching so privacy changes and pagination use the same database observation.

### Operations
- Update Web and both Workers together. No schema migration is required.
- Rotate remaining legacy team invitation codes with the reviewed rotation tool.
- Historical unsafe counts remain untouched; reads outside the supported exact integer range fail closed.

## v3.0.5

### Changed
- Upgrade Next.js to 16.3.6, AWS S3 SDK to 3.1139.0, and lucide-react to 1.48.0
- Upgrade Wrangler to 4.138.0 and Workers types to 5.20260924.1 in both Workers
- Upgrade oxc-parser to 0.151.0 and Node.js types to 26.6.2 across workspaces
- Consolidate agent handbooks, operations guidance, and retrospective records

## v3.0.4

### Fixed
- Run pre-commit quality checks against the staged Git snapshot, including data and script changes
- Remove stale result caches and isolate generated types, workspace links and runner caches

### Changed
- Add regression coverage for workspace dependency isolation and document the pre-commit gate

## v3.0.3

### Fixed
- Reduce aggregate scans and cache leaderboard statistics for ten minutes
- Allow browser assertions and repository audits to complete under shared CPU load

## v3.0.2

### Added
- Show a one-time CLI 3.0 upgrade notice per account
- Add Hexly project link and header tooltips

### Changed
- Upgrade basalt to 2.1.8
- Update wrangler
- Update workers-types
- Update biome
- Update client-s3
- Align vitest 5.0.1
- Bump wrangler to 4.131.2
- Bump @aws-sdk/client-s3 to 3.1132.0
- Bump cloudflare workers types
- Bump oxc-parser to 0.150.0
- Bump lucide-react to 1.46.0

### Fixed
- Require Pew CLI 3.0.0 for uploads

## v3.0.1

### Fixed
- Collapse profile usage notes below charts

## v3.0.0

### Added

- Collect versioned cache read/write details, preserving original token counters and unknown values
- Add preview-first historical enrichment with exact basis matching and durable upload receipts
- Include cache write prices, provider routing, context and TTL rates in cost estimates, with accounting coverage disclosures
- Highlight cache hit rate in the classic Overview alongside token totals, cost, monthly comparisons and forecasts
- Add daily stacked usage charts by model, harness and device, with a matching period-share chart
- Integrate the salary calculator into the Activity / Goal Tracker row, with a settings dialog

### Changed

- Add All Time / Last 6 Months / Last 3 Months / Last 1 Month ranges to Overview
- Display up to 30 models while keeping compact, expandable legends
- Preserve the annual circular heatmaps, Usage Summary accents and icons
- Upgrade Next.js, Wrangler, tailwind-merge and Node.js types
- Retire unused budget tracking

### Fixed

- Prioritize recent models in usage charts
- Unify chart animation and sidebar playback

### Compatibility

- Apply migration `026-usage-accounting.sql` and deploy the ingest/read Workers and web before upgrading the CLI
- Existing clients and token records remain compatible; cache enrichment does not require a global reset
- Historical cache splits remain unknown until verified against retained source data; cache reads and writes are never added to total tokens again

## v2.29.5

### Changed
- Retire badges feature
- Bump biome to 2.5.13
- Upgrade lucide-react to 1.45.0
- Upgrade lint-staged to 17.5.1
- Bump aws s3 sdk to 3.1131.0
- Bump cloudflare workers types

### Fixed
- Correct Basalt switches and copy controls

## v2.29.4

### Changed
- Rename leaderboard agents tab to harness

## v2.29.3

### Changed
- Cover incomplete Grok session summaries
- Allow repository audits time on shared CI runners

### Fixed
- Prevent sidebar wordmark clipping
- Align sidebar branding and preserve logo colors

### Removed
- Retire projects and remove feature tables
- Remove achievements and simplify dashboard hero
- Remove showcases

## v2.29.2

### Added
- Add readonly Pew accounting gates to ponytail review
- Ingest additive evidence snapshots alongside legacy buckets

### Changed
- Upgrade React to 19.3.0
- Align read-path comments with combined totals
- Document source timezone and retained-log limits
- Preserve coverage-path report artifact in quality workflow
- Migrate ci to base-ci quality and test-job
- Upgrade basalt to 2.1.7
- Bump @types/bun to 1.4.2
- Upgrade lucide-react to 1.43.0
- Bump aws s3 sdk to 3.1128.0
- Fetch achievement counts alongside earners
- Standardize bilingual project README

### Fixed
- Delete supplementary evidence with its account
- Bound every review matching candidate inspection
- Redact upstream failures for supplementary usage uploads
- Align evidence ledger validation and immutable snapshot fields
- Collect auxiliary ledger increments without recounting ACP sessions
- Reconcile background review usage with its auxiliary ledger
- Capture Pi compaction as replay-safe usage evidence
- Preserve verified base-ci integration
- Override baseline-browser-mapping

## v2.29.1

### Fixed
- Use sidebar item for nav hover

## v2.29.0

### Added
- Load og card from hexly share api
- Wire basalt providers and tokens
- Adopt pew logo across app surfaces

### Changed
- Bump @nocoo/basalt to 2.1.2
- Use banner for remaining errors
- Use empty for leftover placeholders
- Use banner for leftover notices
- Use badge for leftover status pills
- Use empty for remaining empty states
- Replace leftover feedback banners
- Use badge for showcase visibility
- Use clipboard text for profile url
- Migrate remaining admin buttons
- Migrate remaining public buttons
- Migrate remaining dashboard buttons
- Use button for members opener
- Migrate remaining badge controls
- Use autocomplete for tag input
- Migrate remaining badge actions
- Migrate remaining compare buttons
- Use button on public row actions
- Replace leftover error banners
- Reuse shared season status badge
- Migrate invite badges and empty
- Use clipboard text for copy actions
- Migrate project tag editor
- Migrate project manager controls
- Migrate team detail controls
- Migrate teams list controls
- Migrate remaining admin controls
- Migrate admin org form controls
- Wrap skeleton with skeletonline
- Migrate badge dialogs to basalt
- Use dialog for org members
- Migrate settings org controls
- Migrate compare result filters
- Migrate season form controls
- Migrate settings general controls
- Use basalt slider on salary card
- Use basalt badge for season status
- Use banner empty on showcases
- Use banner for login invite error
- Use button on device actions
- Use button for show more
- Use clipboard text on landing
- Migrate remaining select input controls
- Use basalt banner empty leftovers
- Retarget admin e2e to basalt dialogs
- Use basalt banners and empty
- Migrate dialogs to basalt
- Use basalt chrome icon controls
- Use basalt page headers
- Replace local ui with basalt
- Migrate app chrome to basalt
- Add @nocoo/basalt 2.1.0
- Bump workers types to 5.20260906.1
- Upgrade lint-staged to 17.5.0
- Bump workers types to 5.20260905.1
- Bump playwright to 1.63.0
- Bump @types/bun to 1.4.1
- Bump workers types to 5.20260904.1
- Bump aws s3 sdk to 3.1127.0
- Bump S3 client to 3.1126.0
- Bump oxc-parser to 0.148.0
- Align workers types with wrangler
- Bump wrangler to 4.129.0
- Bump @cloudflare/workers-types to 5.20260903.1
- Bump @types/react-dom to 19.2.7
- Upgrade Vitest coverage to v5
- Upgrade Biome to 2.5.12
- Bump lucide-react to 1.40.0
- Bump @types/node to 26.4.1

### Fixed
- Keep achievement ring svg size
- Cancel tag editor without persisting
- Show logo upload on keyboard focus
- Stack achievement card button layout
- Keep badge user search focus
- Commit autocomplete tags on enter
- Use button for org logo upload
- Make pricing sort keyboard accessible
- Constrain assign menu height
- Restore opener focus for mounted dialogs
- Show badge select placeholder
- Add usage row disclosure buttons
- Stop join keys opening org modal
- Restore focus after overlay close
- Restore settings org dialog focus
- Expose scope dropdown selected state
- Constrain filter dropdown menu height
- Associate labels with grouped inputs
- Restore scope dropdown group labels
- Constrain pricing select menu height
- Forward extra props through applink
- Restore sidebar items as real links
- Drop duplicate appheader page title
- Migrate leftover tokens to basalt
- Restore dialog close and menu scroll
- Space color dots away from labels
- Add gap between dropdown color dots
- Match breadcrumb chevron stroke and size
- Unify ghost icon buttons on basalt
- Restore chrome icon size and tone
- Restore sidebar icons and chart debounce
- Freeze recharts during sidebar motion
- Drop period selector fieldset chrome
- Emit missing basalt tailwind utilities

### Removed
- Drop unused class-variance-authority
- Drop confirm-dialog compat shim

## v2.28.1

### Fixed
- Resume JSONL token sync after a continuity skip by stamping anchors at the parked offset so later appends are ingested instead of warning forever

## v2.28.0

### Added
- Rebase JSONL token sync after a same-inode log trim using continuity anchors (append / rebase / skip) so Grok rolling logs and other offset JSONL sources do not stall or SUM-inflate
- Landing page boarding-pass layout and related chrome

### Fixed
- JSONL resume: stamp anchors on legacy cursors, reset empty-epoch driver state, skip unproven resumes, fingerprint the unread snapshot before commit, pin parsers to the snapshot bound, and only parse complete newline-terminated records
- Fail closed when a JSONL complete-line bound cannot be read, so a transient IO error cannot fast-skip forever
- Codex notifier forwarding cycle (Issue #318)
- Copy full `@swc/helpers` into Next standalone output; pin Docker builder to Node 22 and Bun 1.4.0

### Removed
- Drop legacy `model_pricing` D1 table, admin Token Pricing CRUD UI (`/admin/pricing`) and its CRUD API (`/api/admin/pricing` route), worker-read admin-loader + `pricing.listModelPricing` / `pricing.getModelPricingByModelSource` RPCs, `origin: "admin"` pricing layer, and `pricing:all` KV cache (migration 021). The dynamic-pricing admin surface (`/admin/model-prices`, `/api/admin/pricing/models`, `/api/admin/pricing/rebuild`) is retained. Dynamic pricing pipeline (baseline + OpenRouter + models.dev → `pricing:dynamic`) is now the sole source of truth.

### Changed
- Dependency and toolchain upgrades (Next 16.3.4, wrangler 4.127.1, Biome 2.5.11, Vitest 4.1.11)

## v2.27.0

### Added
- Add omp to palette, labels, pricing, API allowlists
- Add omp notifier extension hook
- Wire omp through sync, session-sync, status, notify
- Add omp discovery + token/session drivers
- Add 'omp' source foundation (types + exhaustive switches)
- Ingest Copilot OpenTelemetry exports

### Changed
- Correct omp orchestration and nesting depth
- Pin append timing in parser snapshot tests
- Correct omp reasoning, cursor and transcript semantics
- Document omp support and update tool rosters
- Parameterize pi parsers by source
- Bump postcss ^8.5.10 -> ^8.5.18 (security)
- Bump next-auth ^5.0.0-beta.30 -> ^5.0.0-beta.32
- Bump @aws-sdk/client-s3 3.1092.0 -> 3.1093.0
- Bump @cloudflare/workers-types 5.20260721.1 -> 5.20260722.1
- Bump lint-staged ^17.1.0 -> ^17.1.1
- Bump radix-ui ^1.6.4 -> ^1.6.5
- 9 dependency upgrades (STU-2118) (#361)
- Bump recharts ^3.9.2 -> ^3.10.0
- Bump radix-ui ^1.6.3 -> ^1.6.4
- Bump @aws-sdk/client-s3 3.1090.0 -> 3.1091.0
- Bump @cloudflare/workers-types 5.20260718.1 -> 5.20260719.1
- Bump radix-ui ^1.6.2 -> ^1.6.3
- Bump lint-staged ^17.0.8 -> ^17.1.0
- Bump @cloudflare/workers-types 5.20260717.1 -> 5.20260718.1
- Bump 4 patch/minor deps (aws-sdk, workers-types, lucide-react, wrangler) (#341)
- Bump 4 patch/minor deps (aws-sdk, workers-types, tailwindcss x2) (#336)
- Migrate @nocoo/cli-base → @nocoo/base-cli ^0.3.0
- Bump wrangler 4.110.0 -> 4.111.0
- Bump @cloudflare/workers-types 5.20260711.1 -> 5.20260715.1
- Bump @biomejs/biome 2.5.3 -> 2.5.4
- Bump @aws-sdk/client-s3 3.1085.0 -> 3.1088.0
- Bump oxc-parser 0.139.0 -> 0.140.0
- Rewrite v2.26.1 changelog to reflect actual user-facing scope

### Fixed
- Inherit codex scope from a parent not re-read this sync
- Block tombstones when codex discovery was partial
- Scope accounting tombstones to a clean codex rescan
- Dispatch copilot parsers by discovery provenance
- Persist codex usage edges as scope state
- Pin copilot otel read to the stat snapshot
- Re-point dynamic-delete allowlist at the moved fixture
- Count pi/omp orchestration tokens
- Find session stem at any nesting depth
- Pin grok log read to the stat snapshot
- Classify nested omp agent transcripts as automated
- Map pi/omp reasoning tokens instead of dropping them
- Stop pi/omp cursor from skipping or replaying lines
- Clear stale buckets on accounting replay
- Count forked Codex usage edges exactly
- Dedupe shared Codex goal counters

## v2.26.1

### Fixed
- **Codex notifier forwarding cycle (Issue #318)** — resolved. `notify.cjs`
  is rewritten around two per-bucket exclusive-create gates
  (`sync-<bucket>.lock` shared across sources; `forward-codex-<bucket>.lock`
  Codex-only) plus a chain guard (`PEW_NOTIFY_CHAIN` env carries a stable
  per-installation `INSTANCE_ID`; re-entry or chain > 2048 bytes → zero
  spawn). Both gates fail-closed on non-`EEXIST` errno, independently. A
  post-create expiry check + `GATE_GRACE_BUCKETS = 2` cleanup close the
  paused-handler TOCTOU. Worker debounces to bucket end before entering
  `coordinatedSync()` (lost-wakeup fix). Codex installer switches from
  `/usr/bin/env node` to an injected runtime path (default
  `process.execPath`) for Windows-safe argv; recognises the legacy form
  for status/uninstall; refuses to reclaim the notify slot when a stale
  backup indicates a foreign command holds it (`ownership_conflict`);
  refuses to restore a saved-original that points back at Pew
  (`cycle_detected`). `pew uninstall` only removes
  `codex_notify_original.json` when the Codex driver reports a clean
  uninstall with no warnings — any skip / warning / error keeps the file
  on disk for manual inspection.
- Windows self-path check is case-insensitive so a case-differing
  saved-original still trips the self-notify guard on NTFS/ReFS.
- Chain-guard diagnostics (`chain_reentry`, `chain_too_long`) now land in
  `last-notify-guard.json` — a TDZ bug in `writeDiagnostic()` had been
  swallowing them.

### Added
- `.github/workflows/admission-primitive.yml` — cross-platform CI matrix
  (ubuntu / macos / windows) that runs only the 32-worker cross-process
  `wx` primitive test to verify `fs.writeFileSync({ flag: "wx" })` has
  the expected exclusive-create semantics on all three OSes.

### Documentation
- New doc 45 (`docs/45-codex-notifier-cycle-containment.md`) with the
  full derivation and test matrix.

## v2.26.0

### Added
- Add dynamic-delete + ts-expect-error custom gates (oxc-parser based;
  scans the index snapshot in pre-commit; rejects `@ts-nocheck` outright
  and requires ≥10-char reason on every `@ts-expect-error`; per-line
  ALLOWED_SITES whitelist for dynamic-delete instead of per-file)

### Changed
- Switch from ESLint / typescript-eslint to Biome 2.5.3 (doc 44). Full
  suppression set translated to `// biome-ignore` with reasons; five
  workspaces gain `typecheck` scripts so `bun run --filter '*'` no
  longer silently skips core/cli; lint-staged / pre-commit use Biome.
  Whole-repo effect: `bun pm ls --all` 640 → 550, `rg -c eslint` 25 → 0,
  `rg -c typescript-eslint` 11 → 0.
- Upgrade TypeScript 6.0.3 → **7.0.2 stable**. Install
  `@typescript/native-preview@7.0.0-dev.20260707.2` into packages/web so
  Next 16 skips its internal typecheck; `web/build` = `tsc --noEmit &&
  next build`. Remove `typescript` devDep from web/worker/worker-read
  (root supplies).
- Rename residual ESLint labels to Biome in pre-commit output.

### Fixed
- pre-commit lint-staged glob + extension matchers now include
  `mts` / `cts` / `mjs` / `cjs` / `jsx`; JSX-only or `.mjs`-only staged
  diffs no longer bypass Biome.
- Gates scan the INDEX snapshot via `git checkout-index --prefix=<tmp>/`
  so a staged violation cannot be laundered by fixing the working copy.
- Gates fail-closed on mktemp / `git checkout-index` non-zero exit.
- Gate file-extension filter widened to `.(ts|tsx|mts|cts)` — previously
  `.mts` / `.cts` were listed in the hook but silently skipped.
- pragma detector handles the oxc-parser quirk of representing
  `/// @ts-nocheck` as a Line comment whose value starts with `/`.


## v2.25.0

### Added
- Add zcode to dashboard palette + labels + pricing fallback + API allowlists
- Wire zcode through sync + session-sync + notify
- Add zcode token + session drivers and register them
- Add zcode sqlite session parser + adapter
- Add zcode sqlite parser + normalizer + adapter
- Add 'zcode' source foundation (types + exhaustive switches + opener injection stubs + warnings channel)

### Changed
- CLI-entry regression, session adapter round-trip, Web L2 zcode E2E
- Mark zcode support implemented; update CLAUDE.md / README / landing / PRIVACY / docs-index
- Route DB dispatch through source-aware branches + wire warnings channel
- 8th revision — SQL AS mapping, output branches, ProgressEvent name, 4+2 allowlist
- 7th revision — camelCase row access, orchestrator catch responsibility
- 6th revision — progress source dual-tag, pre-check both sides, CLI-private types
- 5th revision — session registry activation, cli.ts:131 formatter, commit#1 independence
- 4th revision — manual entry splits sync/session-sync, isAllZero, warn dedup
- 3rd revision — provider_total in SQL, ParsedDelta shape, warning channel
- 2nd revision — opener injection, cache_creation, reasoning, PRIVACY
- Rewrite per review — orchestrator, cursors, cache_creation, scope
- Add ZCode CLI token support design
- Enumerate all 12 sources incl. Grok in landing + README (alphabetical)

### Fixed
- Zcode manual-sync token forwarding, same-ms cursor merge, projectRef trim, opencode formatter tag

## v2.24.1

### Fixed
- CLI `pew sync` crashed on end-user npm installs with `ERR_MODULE_NOT_FOUND: Cannot find package '@pew/core'`. `sync.ts` had a runtime value import of `ACCOUNTING_SCHEMA_VERSION` from `@pew/core`, which is a types-only devDependency and therefore absent from `node_modules` in published installs. Inline the constant locally.
- Enable `verbatimModuleSyntax` in `packages/cli/tsconfig.json` so future runtime value imports from devDependencies fail typecheck instead of only exploding at end-user runtime.

## v2.24.0

### Added
- Add grok to dashboard + propagate reasoning end-to-end
- Wire grok end-to-end through sync + status + notify
- Add grok token+session drivers and register them
- Add grok session parser (no wiring)
- Add grok log parser and normalizer (no wiring)
- Add "grok" source foundation (types + exhaustive switches + DiscoverOpts)

### Changed
- Fix Codex disjoint claim and golden total_tokens
- Mark grok support as implemented; update CLAUDE/README/PRIVACY
- 3rd stacked chart (device-breakdown) + strip remaining count headings
- Device breakdown types/reducers/charts must gain reasoning
- By-device route drops reasoning at 3 sites — add to §5.6b
- Cost e2e via /api/usage/by-device; user route only asserts tokens
- Derive RUN_SUFFIX from TEST_USER_ID; runner doesn't expose RUN_ID
- Projects POST/PATCH DO check sessionRecordExists, seed sessions first
- Fix five L2 example inaccuracies + move it to commit 6
- Correct reasoning propagation list + require per-layer tests
- Projects L2 must POST/PATCH alias, not GET ?source=
- Fast path only for modelsUsed.length === 1; 0/undefined slow
- Propagate reasoning end-to-end (new §5.6b + expand commit 6)
- L2 case queries with ?source=grok on every filtered route
- Fast path for single-model sessions, avoid events.jsonl scan
- Enumerate all 14 estimateCost callsites, mandate required param
- Restore inputTokens = prompt - cached (disjoint from cached)
- Add palette.test + api-e2e.test to affected test list
- Repartition atomic commits so each independently compiles
- EndOffset must stop at last complete newline
- Keep inputTokens raw (contains cached); add reasoning to estimator
- Match model per-turn via events.jsonl timeline, not session-level
- Finish num_messages → num_chat_messages migration
- Use summary.num_chat_messages, not num_messages
- Add Grok CLI token support design
- Mark document as CLOSED; G7 done, G6/G10 dropped this round
- Resolve migration filename collisions with b/c suffixes
- Sync two stale statements with post-a42b7647 reality
- Record three review follow-ups (G2/G3/hygiene)
- Strip trailing blank line at EOF in 2 files
- Fix self-referential broken link in 35-hermes-support.md
- Add knip.json to close the loop (lsof + playwright.config)
- Log G2 completion (3 atomic commits, knip deps/devDeps/unlisted all zero)
- Log G1 completion (8 atomic commits, all knip unused-* now 0)
- Trim final 15 dead re-exports (cli barrels + worker-read RPC barrels)
- Demote 34 internal-only exported types + 2 dead constants
- Demote 8 more internal-only exports (fixtures + achievement format helpers)
- Demote 12 internal-only exports to file-local scope
- Add progress overview table + mark G3/G4/G5 as done
- Log G3/G4/G5 cleanup completion
- Index 6 orphan docs + fix 37 broken link
- Add code hygiene metrics baseline and cleanup roadmap
- Bump @aws-sdk/client-s3 3.1080.0 → 3.1083.0
- Bump @cloudflare/workers-types 5.20260706.1 → 5.20260708.1
- Bump @types/node 26.1.0 → 26.1.1
- Bump wrangler 4.107.0 → 4.107.1
- Bump @aws-sdk/client-s3 3.1079.0 → 3.1080.0
- Bump @cloudflare/workers-types 5.20260705.1 → 5.20260706.1
- Bump radix-ui 1.6.1 → 1.6.2
- Bump typescript-eslint 8.62.1 → 8.63.0
- Bump vitest 4.1.9 → 4.1.10
- Bump @cloudflare/workers-types 5.20260704.1 → 5.20260705.1
- Bump recharts 3.9.1 → 3.9.2
- Bump @cloudflare/workers-types 5.20260703.1 → 5.20260704.1
- Bump @cloudflare/workers-types 4.20260702.1 → 5.20260703.1
- Bump wrangler 4.106.0 → 4.107.0
- Bump @cloudflare/workers-types 4.20260701.1 → 4.20260702.1
- Bump @aws-sdk/client-s3 3.1078.0 → 3.1079.0
- Reorganize CLAUDE.md — group retrospective, correct outdated bits

### Fixed
- Global accountingSchemaVersion + scope needsReplay to owned files
- Auto-replay Codex cursors without accountingVersion
- Copilot-cli stores disjoint input (prefer input_tokens_uncached)
- Normalize Codex inclusive OpenAI totals to disjoint fields
- Grok disjoint output/reasoning, stream parse, sessions override
- EstimateCost charges input fully + accepts reasoningTokens
- Strip wrapping quotes in .env parser

### Removed
- Remove brittle counts + fix stale refs
- EstimateCost must drop nonCached subtraction (input goes to 0)
- Drop postcss-load-config JSDoc type hint from postcss.config.mjs
- Remove root-level dependencies fast-xml-parser + next
- Drop unused @auth/core dep + deprecated @types/sharp devDep from packages/web
- Drop 5 dead re-exports across cli + web
- Remove 2 unreferenced one-off scripts
- Remove 3 unused shadcn/ui components + empty badges barrel
- Remove 3 unused dashboard components
- Remove stale autoresearch top-level artifacts
- Remove 6 unreferenced scripts

## v2.23.8

### Added
- Require login for /leaderboard, keep /u/<slug> public

### Changed
- Add root .npmrc for supply chain security baseline
- Bump sharp ^0.35.2 → ^0.35.3
- Bump next 16.2.9 → 16.2.10
- Bump lucide-react ^1.22.0 → ^1.23.0
- Bump @types/node 26.0.1 → 26.1.0
- Bump @next/eslint-plugin-next 16.2.9 → 16.2.10
- Bump @cloudflare/workers-types 4.20260630.1 → 4.20260701.1
- Bump @aws-sdk/client-s3 3.1077.0 → 3.1078.0
- Bump wrangler 4.105.0 → 4.106.0
- Bump recharts ^3.9.0 → ^3.9.1
- Bump radix-ui ^1.6.0 → ^1.6.1
- Bump @cloudflare/workers-types 4.20260629.1 → 4.20260630.1
- Bump @aws-sdk/client-s3 3.1076.0 → 3.1077.0
- Bump typescript-eslint ^8.62.0 → ^8.62.1
- Bump tailwindcss ^4.3.1 → ^4.3.2
- Bump @tailwindcss/postcss ^4.3.1 → ^4.3.2
- Bump @cloudflare/workers-types 4.20260628.1 → 4.20260629.1
- Bump @aws-sdk/client-s3 3.1075.0 → 3.1076.0
- Bump lucide-react ^1.21.0 → ^1.22.0
- Bump @cloudflare/workers-types 4.20260626.1 → 4.20260628.1
- Bump @cloudflare/workers-types 4.20260625.1 → 4.20260626.1
- Bump eslint 10.5.0 → 10.6.0
- Bump @cloudflare/workers-types 4.20260624.1 → 4.20260625.1
- Bump wrangler 4.104.0 → 4.105.0
- Bump nanoid 5.1.15 → 5.1.16
- Bump @types/node 26.0.0 → 26.0.1
- Bump @cloudflare/workers-types 4.20260623.1 → 4.20260624.1
- Bump wrangler 4.103.0 → 4.104.0
- Bump recharts 3.8.1 → 3.9.0
- Bump @playwright/test 1.61.0 → 1.61.1
- Bump @cloudflare/workers-types 4.20260621.1 → 4.20260623.1
- Bump @aws-sdk/client-s3 3.1074.0 → 3.1075.0
- Bump typescript-eslint 8.61.1 → 8.62.0
- Bump swr 2.4.1 → 2.4.2
- Bump @aws-sdk/client-s3 3.1073.0 → 3.1074.0
- Bump @cloudflare/workers-types 4.20260620.1 → 4.20260621.1
- Bump nanoid 5.1.14 → 5.1.15
- Bump lint-staged 17.0.7 → 17.0.8
- Bump @cloudflare/workers-types 4.20260619.1 → 4.20260620.1
- Bump @types/node 25.9.3 → 26.0.0
- Bump sharp 0.34.5 → 0.35.2
- Bump wrangler 4.101.0 → 4.103.0
- Bump @cloudflare/workers-types 4.20260617.1 → 4.20260619.1
- Bump @aws-sdk/client-s3 3.1071.0 → 3.1073.0
- Bump lucide-react 1.20.0 → 1.21.0
- Bump nanoid 5.1.11 → 5.1.14
- Bump fast-xml-parser 5.9.2 → 5.9.3
- Normalize SHA-pin comment spacing to two spaces
- Bump @aws-sdk/client-s3 3.1070.0 → 3.1071.0
- Bump @cloudflare/workers-types 4.20260616.1 → 4.20260617.1
- Bump fast-xml-parser 5.9.0 → 5.9.2
- Pin base-ci to v2026.5 SHA (aec4adc)
- Bump 4 dependencies (2026-06-17 scan) (#210)
- Bump non-security dependencies to latest patch/minor
- Trim BDD helper debt after migration
- Stage 2 — finalize L3 BDD migration + wire L3 into pre-push
- Phase 3.2 — migrate admin specs to BDD
- Migrate teams/organizations to BDD
- Migrate leaderboard/leaderboard-data to BDD
- Migrate dashboard/dashboard-data/navigation to BDD
- Migrate data-pages/devices/settings-projects to BDD
- Migrate public to BDD
- Migrate auth to BDD
- Migrate smoke to BDD
- Prepare BDD migration foundation
- Refine L3 BDD migration plan
- Bump @cloudflare/workers-types to 4.20260613.1
- Add L3 BDD refactor plan
- Upgrade base-ci to v2026.4
- Bump web @aws-sdk/client-s3 to 3.1068.0
- Bump @cloudflare/workers-types to 4.20260612.1
- Bump web @tailwindcss/postcss to 4.3.1
- Bump eslint to 10.5.0
- Bump web lucide-react to 1.18.0
- Bump web tailwindcss to 4.3.1
- Add esbuild overrides to >=0.28.1 (security)
- Revert "chore(deps): bump web sharp to 0.35.1"
- Bump web @aws-sdk/client-s3 to 3.1067.0
- Bump @cloudflare/workers-types to 4.20260611.1
- Bump wrangler to 4.100.0
- Bump web sharp to 0.35.1
- Bump @types/node to 25.9.3
- Bump @cloudflare/workers-types to 4.20260610.1
- Bump web @aws-sdk/client-s3 to 3.1066.0
- Bump wrangler to 4.99.0
- Bump next to 16.2.9
- Bump @next/eslint-plugin-next to 16.2.9
- Bump @cloudflare/workers-types to 4.20260609.1
- Bump web @aws-sdk/client-s3 to 3.1065.0
- Upgrade next to 16.2.8
- Bump typescript-eslint to 8.61.0
- Bump web @aws-sdk/client-s3 to 3.1064.0
- Bump @cloudflare/workers-types to 4.20260608.1

### Fixed
- Check needsReplay before shouldSkip in the driver loop
- Route legacy Claude cursor through orchestrator's full-rescan path
- Force full rescan for legacy Claude cursors missing seenIds
- Preload Claude cursor seenIds so fast-skipped files still dedup
- Plug two Claude Code dedup gaps that undercounted or double-counted
- Dedup Claude Code assistant messages by message.id
- Keep caret range for eslint
- Keep caret ranges for swr and typescript-eslint
- Build @pew/web with Node.js to load sharp on linux-x64
- Drop --ignore-scripts so sharp installs linux-x64 binding
- Override undici to 7.28.0 (GHSA-pr7r-676h-xcf6, GHSA-vmh5-mc38-953g)
- Patch ws, vite, @babel/core CVEs via overrides

## v2.23.7

### Fixed
- Correct cache hit rate formula to cached / (cached + input) (#143)

## v2.23.6

### Changed
- Revert "fix(sync): prune stale cursors.files and knownFilePaths each sync"
- Write cursor state as compact JSON
- Roll @cloudflare/workers-types to 4.20260607.1

### Fixed
- Keep parse-failed paths out of knownFilePaths
- Evict known-only stale entries from knownFilePaths
- Make protectedPrefixes match cursor paths that use the Windows separator
- Exempt OpenCode mtime-skipped dirs from cursor prune
- Also prune cursors whose path no longer exists on disk
- Prune cursor entries that are stale aliases of a discovered file
- Prune stale cursors.files and knownFilePaths each sync
- Deduplicate files by inode to prevent Multica symlink inflation

## v2.23.5

### Changed
- Bump web lucide-react to 1.17.0
- Bump web radix-ui to 1.5.0
- Bump lint-staged to 17.0.7
- Roll @cloudflare/workers-types to 4.20260606.1
- Bump @types/node to 25.9.2
- Bump typescript to 6.0.3

## v2.23.4

### Changed
- Bump wrangler to 4.98.0
- Bump @cloudflare/workers-types to 4.20260605.1
- Bump web tailwind-merge to 3.6.0
- Bump web recharts to 3.8.1
- Bump web nanoid to 5.1.11
- Bump web @types/react + @types/react-dom
- Bump web react / react-dom to 19.2.7
- Bump tailwindcss + @tailwindcss/postcss to 4.3.0
- Bump web @aws-sdk/client-s3 to 3.1063.0
- Bump cli @nocoo/cli-base to 0.2.4
- Bump fast-xml-parser to 5.8.0
- Bump typescript-eslint to 8.60.1
- Bump eslint to 10.4.1
- Bump vitest + @vitest/coverage-v8 to 4.1.8
- Bump @types/bun to 1.3.14
- Bump @playwright/test to 1.60.0
- Bump @next/eslint-plugin-next to 16.2.7
- Bump vitest to 4.x (fixes GHSA-5xrq-8626-4rwp)
- Upgrade next to 16.2.7

### Fixed
- Bump brace-expansion and ws (GHSA-jxxr-4gwj-5jf2, GHSA-58qx-3vcg-4xpx)

### Removed
- Remove unused vite osv-scanner ignores

## v2.23.3

### Changed
- Record run 188 for pi-session coverage commit
- Strip trailing blank lines at EOF in 4 files
- Exclude **/*-types.ts from coverage (pure type files)
- Cover out-of-order timestamp min/max short-circuit branches
- Cover invalid-hex \U escape regex-fail branch
- Cover empty-line skip branch in JSONL parser
- Cover invalid-msg-time + no-time-skip + max-fallback branches
- Cover compareString null tie-break branches → 96.02%
- Cover codePoint>0x10FFFF branch in TOML \U escape parser
- Cover missing/null/non-object message field branch
- Cover lastProcessedIds fallback + empty-sessions watermark branches
- Cover stripHook non-array hooks + non-object filter branches
- Cover lookupPricing normalized-key match (models[norm] branch)
- Cover registerOrUpgrade equal-output and skip branches
- Cover non-Error KV throw → String(err) fallback branch
- Cover empty-line skip branch in JSONL reader
- Cover regex-no-match branches for workspace UUID + model
- Cover default-fn fallback branches (resolvePaths, removeNotify, uninstallAll)
- Cover non-string msg.type branch
- Cover 429 rate-limit + invalid-JSON-body branches
- Cover midnight/noon/wrap branches in format12h via detectPeakHours
- Cover non-object/non-string skip branches in estimateToolRoundTokens
- Add direct unit tests for extracted helpers (16 tests)
- Cover bronze===0 divide-by-zero guard branch
- Final session scoreboard - 62 experiments, branches +1.31%, files>400 -9
- Cover turn_context model bad-value branches
- Extract types to leaderboard-types.ts (504→398 LOC)
- Extract types to teams-types.ts (509→385 LOC)
- Extract types to users-types.ts (523→384 LOC)
- Record session summary - 94.19→95.49% branches, 6 file refactors
- Cover undefined-results fallback in getActiveForUser + listAssignments
- Cover non-Error rejection in getMembers fallback path
- Extract toQueueRecord + sourceKey to helpers (408→359 LOC)
- Cover top-level obj.usage fallback branch
- Cover non-string turn_context.model branch
- Cover forecastMonthlyCost default-now branch
- Cover non-string/empty-string id + empty cwd branches
- Cover missing-error fallback branches in 429/4xx responses
- Cover optional device_id non-empty/non-string branches
- Cover missing-error fallback + non-Error fetch reject branches
- Extract types to achievements-types.ts (422→336 LOC)
- Split types + helpers (427→329 LOC)
- Extract detectPeakHours suite to date-helpers-peaks.ts (451→354 LOC)
- Extract pure helpers to vscode-copilot-helpers.ts (406→305 LOC)
- Extract pure helpers to coordinator-helpers.ts (457→395 LOC)
- Cover provider/model tie-break sort branches
- Exclude __test-helpers__ from coverage (parallel to __tests__)
- Cover id-required validation branch in getInviteCodeById
- Cover non-Error rejection in storage GET
- Cover date-filtered branch in listUnassignedRefs
- Cover 429 rate-limit branch on /api/auth/code POST
- Cover null-row + undefined-results fallback branches
- Raise branches threshold 90→95 to lock in the gain
- Cover aliases-append + model-sort + OR-short-circuit branches → branches 95.00%
- Cover publicOnly filter branches in member snapshots + tokens
- Cover default fs/now branches and argv[1]-missing path in resolvePewBin
- Cover same-user grouping + undefined-results fallback branches
- Cover partial-dry-run shared-kept / not-selected detail branches
- Cover usage.get tzOffset/source/deviceId filter branches
- Add unit tests for 200/5xx/network-failure paths
- Add coverage for live.ping handler
- Cover owner-null fallback, empty-members compensate, cleanup-swallow branches
- Cover state.offset default-fallback branch
- Cover default driver-lookup branch with a real source (pi)
- Cover fmtHour midnight/noon/am/pm branches
- Cover currentUserId / orderBy / count-by-userId branches
- Cover getDeviceTimeline tzOffset + half-hour granularity branches
- Add unit tests for parseBoundedInt boundaries + null/default
- Cover kosmos/pmstudio/pi/unknown source classification branches
- Cover sort null/tie-break branches in pricing-table-helpers
- Pass --ignore-scripts to bun install (Shai-Hulud defense)
- Add overrides for fast-xml-builder (GHSA-5wm8-gmm8-39j9, GHSA-45c6-75p6-83cc)
- Upgrade next to 16.2.6
- Update test references from bun test to vitest

### Fixed
- Exit non-zero when coverage summary row can't be parsed

### Removed
- Cover delete-entire-plugins-block branch (only pew installed)
- Cover includeOther=false drop + cached price fallback

## v2.23.2

### Changed
- Add multicaCodexDirs to E2E status fixtures
- Reuse toErrorMessage in Admin Organizations mutation catches
- Reuse toErrorMessage in Admin Seasons mutation catches
- Reuse toErrorMessage in Admin Invites mutation catches
- Replace native confirm/alert in Admin Storage Clear All
- Replace native alert in Admin Showcases with MessageBanner
- Reuse message banner for settings save feedback
- Centralize hook error messages
- Reuse client timezone offset hook
- Migrate model-prices page to swr — last set-state-in-effect disable
- Migrate data-fetching hooks to swr
- Migrate use-fetch-data to swr
- Add swr and create shared fetcher
- Add L3 leaderboard data rendering tests
- Add L3 admin badges CRUD tests
- Add L3 admin seasons CRUD tests
- Add L3 dashboard data rendering tests

### Fixed
- Invalidate seasons:list KV cache after team register/withdraw
- Invalidate seasons:list KV cache after admin update
- Invalidate seasons:list KV cache after admin create
- Prune stale in-memory rate limit keys
- Prevent tooltip clipping by separating scroll and positioning containers
- Disable SWR focus revalidation on settings form
- Reset lazy-member refs when season changes in useSeasonLeaderboard
- Force global scope when unauthenticated in useLeaderboardScope
- Clear optimistic overrides and sticky mutation errors after swr migration
- Replace Radix multi-Tooltip with single floating tooltip in heatmap

### Removed
- Replace native alert in My Showcases delete with MessageBanner
- Migrate page-level fetches to swr and remove set-state-in-effect disables

## v2.23.1

### Changed
- Apply sumBy to session-helpers and cost-helpers
- Introduce sumBy helper and apply to admin storage summary
- Roll out loadMockedAuthHelpers across remaining 27 test files
- Pilot loadMockedAuthHelpers helper for resolveUser accessor
- Clean up parseBoundedInt JSDoc contract
- Extract parseBoundedInt() pure parser (pilot, 2 routes)
- Add forbiddenResponse() helper (pilot, 2 admin routes)
- Extend unauthorizedResponse() to Group B routes
- Extract unauthorizedResponse() helper (pilot, 7 routes)
- Extract useTzOffset() hook for browser timezone offset
- Extract ErrorBanner for top-level page error fallbacks
- Extract StatCardSkeleton for 3-row dashboard stat cards
- Extend ChartCardSkeleton to devices/projects/sessions/models
- Pilot ChartCardSkeleton in dashboard-skeleton.tsx
- Extract MessageBanner for inline success/error feedback
- Extract RowListSkeleton for admin row-list pages
- Consolidate display formatters into lib/format

### Fixed
- Add precise mode to formatDuration for admin storage

### Removed
- Remove unused chart-config constants

## v2.23.0

### Added
- Unify model matching — shared normalization for tooltip + cost
- Add provider icons and origin pills to model hover tooltip
- Level 4 suffix-stripped model matching
- Multi-dimension Daily Activity chart on Sessions page (commit B)
- Refresh Peak Hours card on Sessions page (commit A)
- Add model info hover card across dashboard lists (commit D)

### Changed
- Move Model Prices out of admin (commit C)
- Clarify which admin pricing surface migration 021 removes
- Collapse pricing core to dynamic-only (N1 step 2)
- Mention sourceModels overlay in pricing.ts header matching-strategy

### Fixed
- Add invalidatePricingEntries() for force-sync cache busting
- Add 5-minute TTL to pricing entries cache
- Decouple deviceLoading from sessions page skeleton
- Allow retry after transient pricing fetch error
- Multi-level model matching for pricing tooltip
- Compact inline sync status, no container stretch
- Strip tilde prefix from OpenRouter model IDs
- GitHub Copilot shows github icon, Bedrock maps to amazon
- Align provider icons with manifest conventions
- Scope (source, model) admin pricing overrides to sourceModels
- Unify achievements cost calc through estimateCost (no double-count, cached fallback)

### Removed
- Drop model_pricing table and update docs (N1 step 4)
- Remove admin pricing layer (N1 step 3)
- Remove old Token Pricing UI/API/nav (N1 step 1)

## v2.22.0

### Added
- Add Z.ai → zhipu icon alias for provider icon resolution
- Expand OpenRouter PROVIDER_DISPLAY to match manifest
- Add minimax, moonshot, zai to models-dev provider whitelist
- Add provider icon aliases and missing icons
- Show provider SVG icons in model-prices table
- Compact model-prices header layout
- Add pagination, dropdown filters, and formatting to pricing table
- Add formatPrice, formatContext, filterByFacets helpers
- C6 admin invalidation + force sync
- C5 cost cutover — dynamic pricing dataset feeds buildPricingMap
- C4 — admin model prices read API + dashboard page
- C3 — scheduled dynamic pricing sync + RPC + KV store
- C2 — sync-prices CLI + bundled baseline JSON
- C1 — pure parse/merge sync core

### Changed
- Extract memoryKv test helper to shared utility
- Cover parser + kv-store + admin-loader failure branches
- C4 polish — pin aliases passthrough + null-sort direction-invariant
- C6 — clarify rebuild RPC auth posture in opening bullet
- C6 — service-auth posture, request shape, rpc wrapper, 207 rule
- C6 spec — admin invalidation + force-sync
- C5 — DbRead helper signature, test note correction
- C5 — partial degradation, by-device, client-safe DTO
- Polish C4 ASCII + servedFrom casing; add C5 cost cutover spec
- Main doc — sync C4 path/route names with c4-web-page.md
- C4 fixes — admin no-store, /admin/model-prices, useAdmin pattern, inline DTO, pure-helper tests
- Add C4 web page spec
- C3 cleanup — defer rebuild RPC in main doc, sync last-fetch keys, servedFrom rename
- C3 fixes — per-source last-fetch, lastErrors[], servedFrom, defer rebuild RPC to C6
- Add C3 worker runtime spec
- C2 add --allow-removals, decouple regression test from web export
- Add C2 baseline script spec
- Fix C1 MergeResult duplication + admin source-set rule
- Add C1 sync core spec
- Refine N3 admin override semantics
- Revise dynamic model pricing per review (C0)
- Add Phase 0 — checkin baseline JSON as default pricing
- Add dynamic model pricing design doc (#40)
- Fix HTML title language to match UI (pew - AI Token Usage Dashboard)
- Unify HTML title to "pew - AI Token 用量面板"

### Fixed
- Model-prices UX polish — button layout, dropdowns, sidebar order
- Eliminate timing oracle in secureCompare length check
- Add per-million unit sanity guard for models.dev prices
- Read back from dbWrite after admin pricing POST/PUT
- Use setUTCDate/getUTCDate per DateTime Strategy in by-device route
- Add 7-day TTL to pricing:last-fetch:* KV keys
- Preserve three-way forceRefetch semantics in rebuild RPC
- C5 cost-path coverage — achievement APIs use loadPricingMap
- C3 — surface kv/d1 failures into SyncOutcome
- C1/C2 — alias-aware merge replacement
- C2 — fixtures cover all 14 LEGACY ids; alias-aware removal guard
- C1 — clone entries in merge to keep purity, prevent alias dup

### Removed
- Remove unused formatNullable helper
- Remove unused writeDynamic export from kv-store
- C4 cleanup — isAdminUser(authResult), useAdmin loading, drop stale conventions

## v2.21.0

### Added
- Add Z.ai → zhipu icon alias for provider icon resolution
- Expand OpenRouter PROVIDER_DISPLAY to match manifest
- Add minimax, moonshot, zai to models-dev provider whitelist
- Add provider icon aliases and missing icons
- Show provider SVG icons in model-prices table
- Compact model-prices header layout
- Add pagination, dropdown filters, and formatting to pricing table
- Add formatPrice, formatContext, filterByFacets helpers
- C6 admin invalidation + force sync
- C5 cost cutover — dynamic pricing dataset feeds buildPricingMap
- C4 — admin model prices read API + dashboard page
- C3 — scheduled dynamic pricing sync + RPC + KV store
- C2 — sync-prices CLI + bundled baseline JSON
- C1 — pure parse/merge sync core

### Changed
- Extract memoryKv test helper to shared utility
- Cover parser + kv-store + admin-loader failure branches
- C4 polish — pin aliases passthrough + null-sort direction-invariant
- C6 — clarify rebuild RPC auth posture in opening bullet
- C6 — service-auth posture, request shape, rpc wrapper, 207 rule
- C6 spec — admin invalidation + force-sync
- C5 — DbRead helper signature, test note correction
- C5 — partial degradation, by-device, client-safe DTO
- Polish C4 ASCII + servedFrom casing; add C5 cost cutover spec
- Main doc — sync C4 path/route names with c4-web-page.md
- C4 fixes — admin no-store, /admin/model-prices, useAdmin pattern, inline DTO, pure-helper tests
- Add C4 web page spec
- C3 cleanup — defer rebuild RPC in main doc, sync last-fetch keys, servedFrom rename
- C3 fixes — per-source last-fetch, lastErrors[], servedFrom, defer rebuild RPC to C6
- Add C3 worker runtime spec
- C2 add --allow-removals, decouple regression test from web export
- Add C2 baseline script spec
- Fix C1 MergeResult duplication + admin source-set rule
- Add C1 sync core spec
- Refine N3 admin override semantics
- Revise dynamic model pricing per review (C0)
- Add Phase 0 — checkin baseline JSON as default pricing
- Add dynamic model pricing design doc (#40)
- Fix HTML title language to match UI (pew - AI Token Usage Dashboard)
- Unify HTML title to "pew - AI Token 用量面板"

### Fixed
- Model-prices UX polish — button layout, dropdowns, sidebar order
- Eliminate timing oracle in secureCompare length check
- Add per-million unit sanity guard for models.dev prices
- Read back from dbWrite after admin pricing POST/PUT
- Use setUTCDate/getUTCDate per DateTime Strategy in by-device route
- Add 7-day TTL to pricing:last-fetch:* KV keys
- Preserve three-way forceRefetch semantics in rebuild RPC
- C5 cost-path coverage — achievement APIs use loadPricingMap
- C3 — surface kv/d1 failures into SyncOutcome
- C1/C2 — alias-aware merge replacement
- C2 — fixtures cover all 14 LEGACY ids; alias-aware removal guard
- C1 — clone entries in merge to keep purity, prevent alias dup

### Removed
- Remove unused formatNullable helper
- Remove unused writeDynamic export from kv-store
- C4 cleanup — isAdminUser(authResult), useAdmin loading, drop stale conventions

## v2.20.10

### Changed
- Enable no-constant-binary-expression for tests
- Enable no-require-imports for tests
- Upgrade next to 16.2.4
- Log runs 87-92 (branches 93.58→94.51)
- Add 2 tests for /api/devices null-column defaults + non-string alias rejection
- Add 8 tests: projects RPC 400-validation matrix + copilot-cli-session edge cases — branches 94.34→94.51
- Add 4 tests for showcases route (null columns, non-Error rejection) + claude-session (non-string coercion, empty-timestamp sessions) — branches 94.20→94.34
- Add 4 tests for usage-helpers default-argument paths and zero-day-total dominantShare — branches 94.14→94.20
- Add 6 tests for admin/showcases (null defaults) + admin/seasons (flag-false branches, non-Error throw) — branches 93.90→94.14
- Add 9 tests for leaderboard RPC: getUserTeams (untested), schema-fallback rethrow paths, non-Error throwables — branches 93.58→93.75
- Strengthen 22 weak toBeDefined() assertions in achievements API tests to type+domain checks (category/tier enum, progress \u2208[0,1], tiers monotonic, summary invariants)
- Export & test session-sync helpers (toQueueRecord, sourceKey): cover projectRef hash-fallback + all Source enum cases + exhaustiveness throw
- Add 11 tests for seasons RPC: aggregateTeamTokens & aggregateMemberTokens (success + 400 matrix + bind-arg verification)
- Add 18 tests for organizations RPC: listWithCount, getById/BySlug, checkMembership, listMembersAdmin, countMembers, listForUser 400
- Add 25 tests for teams RPC: listAll, getSeasonRegistrations, schema fallback (getById/getMembers), 400 validation matrix
- Add 22 tests for 6 untested users RPC handlers (getSlugOnly, getNicknameSlug, checkSharedTeam/Season, getFirstSeen, getPublicBySlugOrId)
- Branches=91.62, stmts=96.93, funcs=97.01, lines=97.61, 3698 tests
- Tighten achievements tests (secondary sort, currentStreak, SQL fingerprints)
- Include worker-read RPC handlers in coverage scope
- Deepen /api/achievements coverage (limit, tz, streak, SQL branches)
- Cover /api/admin/check E2E bypass guard branches
- Cover /api/live DB ping 3s timeout branch
- Upgrade fast-xml-parser and pin postcss override
- Bump eslint-plugin-react-hooks to 7.1.1

### Fixed
- Suppress react-hooks/set-state-in-effect for fetch effects
- Upgrade fast-xml-parser to fix CVE GHSA-gh4j-gqv2-49f6

### Removed
- Enable no-unused-vars + scope no-dynamic-delete to inline disables

## v2.20.9

### Fixed
- Stop double-counting cacheRead in total tokens
- Replace non-null assertion in bench-ut.ts with safe fallback

## v2.20.8

### Added
- Add security response headers

### Changed
- Cover batch params fallback and singleton env undefined branches
- Cover E2E admin bypass branches in resolveAdmin/isAdmin/isAdminUser
- Add getClientIp + inMemoryRateLimiter branch coverage
- Update jsonl with latest experiment runs
- Raise stmts/funcs/lines thresholds to 95 (lock in current 98%+ floor)
- Migrate test.cache.dir to top-level cacheDir (silence deprecation)
- Finalize UT session ideas backlog
- Exclude **/__tests__/** so test helpers don't dilute coverage stats
- Record UT speed/stability session findings
- Coverage.include=.ts only: median 4.14→4.02s (-2.9%), stddev 0.10→0.04 (-58%)
- Restrict include to packages/*/src/**/*.test.{ts,tsx} + scripts: 4.30→4.14s (-3.7%)
- Add UT autoresearch benchmark script
- Enhance L3 tests with meaningful assertions
- Add L3 tests for remaining dynamic pages
- Add L3 Playwright tests for public pages
- Add L3 Playwright tests for settings and projects pages
- Add L3 Playwright tests for admin pages
- Add L3 Playwright tests for teams
- Add L3 Playwright tests for device management
- Add L3 Playwright tests for data pages
- Add L3 Playwright tests for leaderboard pages
- Lock Bun version and enable osv-scanner config
- Migrate to base-ci with parallel execution
- Update autoresearch journal
- 0.28s — final converged state
- Re-validation: 4.85s cold, consistent with 4.80s previous
- Final validation: cold 4.80s (-47%) + warm 0.29s (-97%, 31x). Session complete.
- Final warm: 0.39s — sustained 25-30x speedup on cached path
- Enable ESLint --cache in lint-staged (small win on multi-file commits)
- Enable vitest experimentalAstAwareRemapping (lower variance)
- Validation cold: 4.77s — median-of-5 was 4.96s, all under 5.5s baseline
- Cold (subsequent runs, G1a/G2 cached): 5.43s — best stable cold figure
- Warm benchmark: 0.30s — 30x faster than 9.13s baseline (97% reduction)
- 5.12s stable cold (G1a cache reused across consecutive benchmarks)
- Update autoresearch ideas with caching results
- Skip lint-staged when no .ts/.tsx staged (saves ~0.15s)
- Cache G1a typecheck by source-file hash: 1.3s→0.04s when cached
- Cache L1 vitest result by source-file hash
- Cache osv-scanner result by bun.lock hash
- Pre-commit fast-path: skip L1/G1a/G1b for docs-only commits (5.5s→0.3s)
- Parallel pre-push: E2E + G2 security run concurrently (~4s saved per push)
- Parallel osv-scanner + gitleaks in run-security.ts (small win, ~0.3s)
- Combined baseline: pre-commit (5.4s) + G2 security (3.7s) = 9.1s sequential
- Re-baseline: 5.50s — bottleneck is L1 tests (5.4s)
- Skip inode-dependent sync tests in CI
- Update autoresearch ideas with pre-commit optimization results
- Parallel tsc via bash script with proper exit code handling
- Enable vitest caching — reduces variance
- Skip G0 lockfile check when no package changes staged
- Add lint-staged to parallel block (L1+G1a+G1b all concurrent)
- Add typecheck script + lint-staged

### Fixed
- Simplify tests for CI stability
- Optimize Playwright config to fit CI timeout
- Increase timeouts and add retries for CI stability
- Remove top-level concurrency to avoid deadlock with base-ci
- Stabilize L3 Playwright tests for CI
- Align worker tests with sanitized errors and Vitest runtime
- Correct step numbering in ingest handler
- Correct ingest rate limit documentation
- Remove accidentally committed coverage output
- Add rate limiting to auth and ingest routes
- Remove user input reflection in error messages
- Strengthen E2E auth bypass guard
- Use timingSafeEqual for worker secret comparison
- Sanitize D1 error messages in worker responses
- Align bg-card usage to B05 luminance spec

### Removed
- Drop json coverage reporter (no consumers): 4.02→3.92s (-2.5%)

## v2.20.7

### Added
- Add L2 E2E tests for 98.5% route coverage (64/65)
- Upgrade /api/live endpoints to surety standard (#106)
- Admins see all orgs and teams in scope dropdown

### Changed
- Mark L2 E2E coverage autoresearch as complete (98.5%)
- Add L2 E2E tests for 23 additional routes
- Initialize L2 coverage autoresearch
- Update autoresearch with safety fix notes
- Finalize autoresearch session with complete summary
- Update autoresearch experiment log
- Update autoresearch progress and add ideas file
- Enable vitest threads pool for better parallelization
- Reduce delays in session-sync and notify-command tests
- Reduce coordinator-integration.test.ts delays
- Reduce login.test.ts server startup delays from 100ms to 10ms
- Fix upload.test.ts Retry-After causing 1s delay
- Reduce sync.test.ts mtime delays from 50ms to 1ms
- Reduce notify-command.test.ts delays
- Reduce login.test.ts timeouts from 500ms to 50ms
- Initialize autoresearch for test speed optimization
- Add targeted tests to push 13 files above 95% coverage
- Improve coverage for log, logout, drivers, registry, and config manager
- Add tests for invites/by-device/sync-rosters/teams/github/verify-invite/season-helpers
- Add tests for projects/org/register/seasons routes to 100% coverage
- Add tests for compare, cache, lib files
- Add comprehensive tests for badges admin routes
- Fix flaky resolvePewBin test on macOS
- Add gitleaks allowlist and improve E2E showcase cleanup
- Add Bearer auth rejection test for account deletion

### Fixed
- Resolve TypeScript errors in CI
- Correct commit hash in autoresearch.jsonl run 17
- Tighten status code assertions in L2 E2E tests
- Restore safe timing values to avoid CI flakes
- Fix truncated teams-detail test and incorrect by-device assertion
- Button outline variant remove dark:bg-input
- Admins bypass membership check in leaderboard API
- Add no-cache headers to /api/organizations/mine and /api/teams
- Restore trustHost for Railway reverse proxy compatibility
- Use no-cache headers for health check endpoint
- Disable trustHost when NEXTAUTH_URL is configured and pin redirect origin
- Pin protocol and stop trusting forwarded headers
- Verify team/org membership for scoped leaderboard
- Add array size limits to project alias/tag inputs
- Harden health check endpoint
- Validate X-Forwarded-Host against allowlist
- Tighten E2E_MOCK_GITHUB gate to development-only
- Gate E2E_MOCK_GITHUB behind NODE_ENV !== production check
- Isolate showcase E2E with per-run unique repo_key
- Serialize showcase E2E for concurrent CI isolation
- Clean up stale showcase rows by repo_key before per-user cleanup
- Anchor gitleaks allowlist regex to reject real API keys
- Scope gitleaks allowlist to exact test tokens and paths
- Use real repo URL for showcase E2E and scope cleanup by user_id
- Narrow gitleaks allowlist to specific fake-token patterns
- Isolate showcase repo_key per E2E run to prevent concurrent CI collisions
- Isolate E2E test runs with per-run unique user IDs
- Remove useless initial assignment to regenerateInviteCode
- Add invite code regeneration for legacy weak codes
- Harden team invite code handling
- Reject API key auth on account deletion endpoint

### Removed
- Remove stale Next.js CVE ignore (GHSA-5f7q-jpqc-wp7h)

## v2.20.6

### Added
- Add legend isolate and cmd-click exclude filter

### Changed
- Rename Team.logo_url to Team.logoUrl (camelCase)
- Move scope types and storage utils to lib/leaderboard-scope.ts
- Move logo components to dedicated logo-icons.tsx
- Extract shared row layout constants to leaderboard-layout.ts
- Record PR operation in AGENTS.md

### Fixed
- Remove conflicting aria-activedescendant from scope dropdown
- Properly lazy-mount UserProfileDialog in season leaderboard
- Add listbox semantics and roving focus to scope dropdown
- Lazy-mount UserProfileDialog in leaderboard-page-shell
- Achievements page spacing, border-radius, and lazy dialog
- Use --radius-card token for showcases error block
- Use next/link for privacy nav in leaderboard layout
- Remove dead animationDelay and use CSS variable for header glow
- Replace custom scope-dropdown with shadcn Popover
- Use per-field fallback for v3 token estimation
- Correct by-agent area series render mapping
- Estimate tokens for v3 format when API-reported counts are absent

### Removed
- Remove AGENTS.md (not part of project)
- Remove unused exports from popover component

## v2.20.5

### Changed
- Break circular dependency between usage hooks
- Move PAGE_SIZE to shared leaderboard-constants module
- Extract LeaderboardPageTitle component
- Extract FilterDropdown component from agent/model selectors
- Add retrospective for TooltipProvider lift missing consumer path
- Migrate 14 hooks to shared useFetchData / throwApiError
- Add shared useFetchData hook
- Add shared parseApiError helper
- Pause season countdown interval when tab is hidden
- Extract shared useDerivedUsageData hook
- Memoize derived data in useSessionData
- Lift TooltipProvider to leaderboard shell level
- Wrap LeaderboardRow with React.memo

### Fixed
- Clear stale data on fetch error in useFetchData
- Keep stale data during URL-change refetch in useFetchData
- Add TooltipProvider to season leaderboard page
- Wrap records derivation in useMemo to satisfy exhaustive-deps
- Use memoized tzOffset in fetchData callback
- Reset lastFilterKeyRef when leaderboard is disabled
- Use ref for loadingTeamIds guard in loadTeamMembers
- Drop incomplete React.memo comparator on LeaderboardRow
- Preserve table header during pagination errors and add DST comment
- Hide skeleton and table header on leaderboard error
- Use setUTCDate for date range calculation
- Memoize tzOffset to prevent unnecessary re-renders

## v2.20.4

### Added
- Add Achievement cache type to Admin Storage page
- Add KV cache for achievement earners queries

### Changed
- Increase achievement cache TTL to 15 minutes

## v2.20.3

### Added
- Add logout command
- Add season-helpers module for time boundary consistency

### Changed
- Extract shared status config
- Rename to .ts and fix hydration flash
- Eliminate redundant fetches and eager mounts
- Extract shared page shell and scope hook
- Update subcommand count for logout command

### Fixed
- Improve pew login UX for SSH/headless sessions
- Inline tzOffset in compare route GROUP BY clause
- Inline tzOffset in GROUP BY clause
- Pass tzOffset to admin compare API
- Expand E2E cleanup to cover all FK-dependent tables
- Apply tzOffset to admin usage compare route
- Apply tzOffset to day-granularity SQL for correct local date bucketing
- Assorted consistency cleanups
- Add AbortController to 8 data-fetching hooks
- Count cacheRead+cacheWrite in inputTokens
- Restore keyboard accessibility for achievement avatars
- Check response.ok before marking orgs as loaded
- Eliminate render-time setState in logo components
- Use consistent end-time boundary across season surfaces
- Reset scope on sign-out and prevent API failure from wiping saved scope
- Achievements page bugs - profile key, nested interactive, empty states
- Resolve stale closure in useSeasons and useSeasonLeaderboard

### Removed
- Remove unused season-helper exports

## v2.20.2

### Added
- Add summary cards and fix table header in Storage page

### Changed
- Ignore .claude directory
- Redesign Storage page with two-column layout
- Split Compare Users into selection + result pages
- Add CI monitoring reminder after release
- Add railway up bypass warning to retrospective

### Fixed
- Improve Compare Users validation and accessibility
- Add Medal and GitCompareArrows icons to sidebar icon map
- Storage page color hierarchy and scroll behavior
- Improve Compare Users checkbox with purple checkmark
- Add lockfile sync check to pre-commit (G0 gate)
- Add @pew/core dependency for type imports

## v2.20.1

### Added
- Display badges on user profiles
- Integrate badges into leaderboard
- Add admin badges management page
- Add admin badges API routes
- Add badge icon component
- Add badges domain RPC handlers
- Add badge system type definitions
- Add badges and badge_assignments tables

### Changed
- Update badge-icon tests for shape→icon rename
- Refine badge icon design and limit text to 3 chars
- Rename shape to icon, upgrade to CSS-based design
- Mark badge system phases 1-3 as complete
- Sync all privacy references to canBypassPublic model
- Badge API uses canBypassPublic() like profile route
- Four-state assignment model for clean audit semantics
- Clean up assignment states and privacy semantics
- Clarify immutability and unique constraint semantics
- Fix badge system design issues
- Add badge system design (doc 39)

### Fixed
- Restore full session listing in sessions page
- Restore full invite code listing in admin page
- Sync cleared status type across db abstraction layer
- Add cleared status filter for badge assignments
- Profile popup shows fresh badges, revoke dialog collects reason

## v2.20.0

### Added
- Add KV cache management UI to admin storage page
- Add cache.* RPC domain for admin management
- Cache leaderboard.getGlobal for public requests
- Cache seasons.list and getSnapshots
- Cache pricing.listModelPricing with 24h TTL
- Add KV cache helper with tests
- Add test KV namespace binding
- Add user profile dialog on username click

### Changed
- Complete KV cache implementation retrospective
- Mark KV cache steps 10-11 complete
- Add Cloudflare KV cache design (doc 38)

## v2.19.1

### Added
- Add user profile dialog on username click

### Changed
- Add Cloudflare KV cache design (doc 38)

## v2.19.0

### Added
- Daily Usage left stacked area charts, right donut charts
- Add 4 timeline charts to Hourly Usage left column

### Changed
- Redesign Daily Usage page with 2-column layout
- Re-enable animation for first 3 timeline charts
- Fix Hourly Usage page animation jank
- Hourly Usage page to 2-column layout (3:1)

## v2.18.8

### Added
- Add copilot-cli session driver for session counting

## v2.18.7

### Fixed
- Make hermes and copilot-cli token uploads idempotent

## v2.18.6

### Added
- Reorder period selector, default to This Week

### Changed
- Restore period selector order and default to All Time
- Fix StatCard side layout text overlap
- Unify footer text size across hero cards
- Align hero card headers with fixed h-14 height
- Align hero card footers with fixed height
- Align hero card headers with h-7 placeholder
- Unify hero cards spacing and typography

### Fixed
- Show forecast cards for all periods
- TopAchievement max 2 rows (6 items on lg, 4 on sm)
- TopAchievement responsive grid with 4 rows max
- Limit TopAchievement grid to 2 columns max
- Improve TopAchievement readability on medium screens
- Update LeaderboardSkeleton to match row structure
- Update DashboardSkeleton to match current page structure

### Removed
- Remove interactive confirmation prompt

## v2.18.5

### Changed
- Trigger workflow to test 6DQ secrets configuration
- Add full 6DQ quality gate coverage
- Add members route error handling coverage
- Add join route error handling coverage
- Add leave route error handling coverage
- Add mine route error handling coverage
- Cover private profile bypass paths
- Extend profile route coverage
- Add logo route coverage
- Add preview route coverage
- Add route coverage
- Restore unrelated hook changes
- Add route edge-case coverage

### Fixed
- Fix Hermes profile discovery and Multica Codex status classification (#53)
- Hide scope dropdown on small screens in leaderboard pages
- Make leaderboard nav tabs horizontally scrollable on mobile
- Prevent double chart animation on hourly-usage page
- Correct gitleaks-action SHA

### Removed
- Remove L3 Playwright job (tests need fixing)
- Drop unrelated hook-generated tests

## v2.18.4

### Changed
- Trigger workflow to test 6DQ secrets configuration
- Add full 6DQ quality gate coverage
- Add members route error handling coverage
- Add join route error handling coverage
- Add leave route error handling coverage
- Add mine route error handling coverage
- Cover private profile bypass paths
- Extend profile route coverage
- Add logo route coverage
- Add preview route coverage
- Add route coverage
- Restore unrelated hook changes
- Add route edge-case coverage

### Fixed
- Fix Hermes profile discovery and Multica Codex status classification (#53)
- Hide scope dropdown on small screens in leaderboard pages
- Make leaderboard nav tabs horizontally scrollable on mobile
- Prevent double chart animation on hourly-usage page
- Correct gitleaks-action SHA

### Removed
- Remove L3 Playwright job (tests need fixing)
- Drop unrelated hook-generated tests

## v2.18.3

### Added
- Add centralized chart config constants

### Changed
- Add retrospective for CLI build before npm publish

### Fixed
- Align showcase-card border radius with design system
- Unify header margin to mb-4 in hourly-chart
- Unify legend text size to text-xs across charts
- Unify chart axis fontSize to 11 across all components

## v2.18.2

## v2.18.1

### Added
- Support Multica Codex extra session dirs in discovery
- Add view mode selector to 30-min usage chart
- Add hourly pattern charts to Hourly Usage page
- Add hourly chart components for device, model, and agent breakdowns
- Add hourly aggregation helpers for device, model, and agent breakdowns

### Changed
- Extract fmtHour to shared date-helpers
- Add tests for hourly aggregation helpers

### Fixed
- Upgrade Next.js to 16.2.3 for security fix
- Limit Hourly By Device chart to 50% width
- Add spacing between dropdown menu options
- Reduce dropdown menu gap in agent/model selectors

## v2.18.0

### Added
- Add Models leaderboard page
- Add Agents leaderboard page
- Add Agents and Models tabs to leaderboard nav
- Add source/model options to useLeaderboard hook
- Pipe source/model filters through db layer and API route
- Add source/model filters to global leaderboard RPC
- Add trend charts and section dividers to devices page
- Add DeviceModelTrendChart component
- Add DeviceAgentTrendChart component
- Add deviceId filter to usage API route and hook
- Add deviceId to DB abstraction and worker adapter
- Add deviceId filter to usage.get RPC
- Add agent × model drill-down charts to By Devices page

### Changed
- Add technical spec for leaderboard Agents & Models tabs
- Extract shared leaderboard components (ScopeDropdown, LeaderboardRow, PeriodTabs)
- Add leaderboard API tests for source/model params and cache policy
- Add tests for leaderboard.getGlobal and getUserSessionStats filters
- Add retro for worker-read RPC deploy requirement

### Fixed
- Update Models leaderboard dropdown to reflect actual usage
- Make agent/model selection derive from URL, not local state

## v2.17.0

### Added
- Add Models leaderboard page
- Add Agents leaderboard page
- Add Agents and Models tabs to leaderboard nav
- Add source/model options to useLeaderboard hook
- Pipe source/model filters through db layer and API route
- Add source/model filters to global leaderboard RPC
- Add trend charts and section dividers to devices page
- Add DeviceModelTrendChart component
- Add DeviceAgentTrendChart component
- Add deviceId filter to usage API route and hook
- Add deviceId to DB abstraction and worker adapter
- Add deviceId filter to usage.get RPC
- Add agent × model drill-down charts to By Devices page

### Changed
- Add technical spec for leaderboard Agents & Models tabs
- Extract shared leaderboard components (ScopeDropdown, LeaderboardRow, PeriodTabs)
- Add leaderboard API tests for source/model params and cache policy
- Add tests for leaderboard.getGlobal and getUserSessionStats filters
- Add retro for worker-read RPC deploy requirement

### Fixed
- Update Models leaderboard dropdown to reflect actual usage
- Make agent/model selection derive from URL, not local state

## v2.16.4

### Added
- Use in-page dialog for leaderboard user profiles

### Changed
- Unify profile content into shared ProfileContent component

### Fixed
- Widen profile dialog to match leaderboard and pass active tab

## v2.16.3

### Added
- Use in-page dialog for leaderboard user profiles

### Changed
- Unify profile content into shared ProfileContent component

### Fixed
- Widen profile dialog to match leaderboard and pass active tab

## v2.16.2

### Added
- Add Goal Tracker heatmap card
- Add longestStreak and activeDays to achievements summary
- Upgrade projects RPC with full session stats

### Changed
- Update supported tools list to 11 sources (add PM Studio)
- Split Activity and Achievements into two cards
- Undo 3-row Overview split, keep card style changes
- Undo Overview card layout changes
- Split Overview into 3 rows with hero metrics
- Adjust Overview card layout
- Add limit mode and parallelize RPC queries
- Reorganize Overview card layout
- Update worker-read migration progress
- Migrate api/projects from raw SQL to RPC
- Sync ProjectAliasStatsRow with worker-read

### Fixed
- Remove default accent bar, fix divider position

## v2.16.1

### Added
- Add Goal Tracker heatmap card
- Add longestStreak and activeDays to achievements summary
- Upgrade projects RPC with full session stats

### Changed
- Update supported tools list to 11 sources (add PM Studio)
- Split Activity and Achievements into two cards
- Undo 3-row Overview split, keep card style changes
- Undo Overview card layout changes
- Split Overview into 3 rows with hero metrics
- Adjust Overview card layout
- Add limit mode and parallelize RPC queries
- Reorganize Overview card layout
- Update worker-read migration progress
- Migrate api/projects from raw SQL to RPC
- Sync ProjectAliasStatsRow with worker-read

### Fixed
- Remove default accent bar, fix divider position

## v2.16.0

### Added
- Split kosmos into kosmos + pmstudio as separate sources (#48)
- Split kosmos into kosmos + pmstudio as separate sources
- Support v3 JSON session format (#42)
- Add admin compare users page
- Add admin usage compare API endpoint

### Fixed
- Only mark request as processed after successful delta
- Pass hermesProfileDbPaths through notify command
- Prevent token inflation on v3 incremental sync
- Add missing db source counts and clean up sync output (#47)
- Support hermes multi-profile token syncing (#45)
- Avoid non-null assertion in compare route

## v2.15.0

### Added
- Split kosmos into kosmos + pmstudio as separate sources (#48)
- Split kosmos into kosmos + pmstudio as separate sources
- Support v3 JSON session format (#42)
- Add admin compare users page
- Add admin usage compare API endpoint

### Fixed
- Only mark request as processed after successful delta
- Pass hermesProfileDbPaths through notify command
- Prevent token inflation on v3 incremental sync
- Add missing db source counts and clean up sync output (#47)
- Support hermes multi-profile token syncing (#45)
- Avoid non-null assertion in compare route

## v2.14.1

## v2.14.0

### Added
- Implement server-side pagination for leaderboard
- Migrate /api/seasons/[seasonId]/leaderboard to RPC
- Migrate /api/achievements/[id]/members to RPC
- Migrate Projects domain to typed RPC methods
- Migrate Organizations admin routes to typed RPC (Batch 8)
- Migrate Settings domain to typed RPC methods (Batch 7)
- Migrate Auth domain to typed RPC methods (Batch 6)
- Migrate Devices domain to typed RPC methods (Batch 5)
- Migrate Showcases domain to typed RPC methods (Batch 4)
- Migrate Teams domain to typed RPC methods (Batch 1)
- Add unified ChartTooltip component for Recharts
- Add organizations RPC methods for member count and admin
- Add Organizations + Showcases + Teams RPC to DbRead interface
- Add P3 RPC handlers for pricing, admin, live
- Add P2 RPC handlers for organizations, showcases, settings, auth, sessions, leaderboard
- Add seasons, usage, achievements, devices RPC handlers
- Add projects and teams RPC handlers
- Migrate users domain to typed RPC
- Add GitHub issue link for org requests on settings page
- Add week-over-week comparison and disambiguate period labels
- Add Kosmos / PM Studio as 10th source for token + session tracking

### Changed
- Consolidate leaderboard pagination state into hook
- Main into feature/phase2-rpc-handlers
- Use batch size 20 to match frontend page size
- Fix test assertions and improve coverage
- Update worker-read migration progress with Phase 5 tracking
- Migrate /api/leaderboard to RPC
- Migrate /api/users/[slug]/achievements to RPC
- Migrate /api/achievements to RPC
- Migrate /api/admin/storage to RPC
- Migrate /api/users/[slug] to RPC
- Migrate /api/sessions to RPC
- Migrate /api/usage to RPC
- Migrate by-device queries to RPC
- Migrate pricing query to listModelPricing RPC
- Migrate timeline query to RPC
- Migrate db.query to db.ping() RPC
- Migrate pricing and seasons list routes to typed RPC
- Migrate Users domain routes to typed RPC (Batch 2)
- Migrate Auth & Seasons remaining routes to typed RPC
- Migrate Seasons domain to typed RPC (Batch 3)
- Migrate admin/pricing to typed RPC methods
- Reorganize Phase 3 migration to batch approach
- Migrate all chart tooltips to unified ChartTooltip
- Migrate admin/pricing GET to listModelPricing RPC
- Migrate auth/cli to getUserApiKey RPC
- Migrate admin/check to getUserEmail RPC
- Migrate admin/users to searchUsers RPC
- Update Radix Tooltip to match chart tooltip style
- Migrate organizations list to listOrganizationsWithCount RPC
- Migrate organizations/mine to listUserOrganizations RPC
- Migrate organizations/leave to RPC methods
- Migrate organizations/join to RPC methods
- Update Phase 3 migration progress (M023,M027,M029-M031,M084-M085)
- Update Phase 3 migration checklist progress
- M023+M027+M031 migrate membership checks to RPC
- M030 migrate teams/[teamId] member count to RPC
- Update supported tools count to 10 (add Pi + Kosmos)
- Update doc 37 with Phase 3 migration checklist
- More branch coverage — achievement-helpers, admin-organizations, auto-register cleanup, openclaw parser, admin-members, admin-invites
- Branch coverage quick wins — coordinator ENOENT, registry non-Error, showcases, settings, invite, parsers, seasons, cost-helpers, auth, profile, by-device
- Cover error handling branches in admin-invites, verify-invite, and more routes
- Cover file cursor loss replay path with progress events
- Cover error handling branches in notifier hooks and handlers
- Cover error handling branches in showcases, teams, and season registration routes
- Cover edge case branches in gemini-session and opencode-session
- Cover undefined cursor field fallback branches in all token drivers
- Cover Hermes SQLite pre-check and DB driver loop branches
- Cover uncovered branches in multiple routes
- Cover uncovered branches in login and other routes
- Cover uncovered branches in multiple API routes
- Cover uncovered branches in teams/[teamId] route
- Cover uncovered branches in routes and notifier
- Cover vscode-copilot parser uncovered branches
- Add parser branch coverage for session collectors
- Cover non-Error instance branches in admin settings and pricing
- Cover non-Error instance branches in leaderboard, teams, teams-join
- Cover pi parser branches for non-string timestamp/model, non-object usage
- Cover non-Error instance branches in usage, settings, teams
- Cover error handling branches in seasons, invites, and by-device routes
- Cover pi-session parser branches and admin showcases nulls
- Cover admin showcases/seasons error & null branches
- Cover canBypassPublic branches and date validation in public profile
- Cover error handling branches in org routes
- Cover uncovered branches in user achievements route
- Add comprehensive tests for usage-helpers functions
- Update Phase 2 RPC migration progress tracking
- Expand doc 37 scope to include all getDbRead() consumers
- Fix doc 37 review findings
- Fix doc 37 - correct terminology and complete domain list
- Update doc 37 progress - Phase 1 tests and implementation complete
- Harden worker-read SQL validation against bypass attacks
- Add worker-read security hardening plan (doc 37)
- Update @nocoo/cli-base to 0.2.3
- Harden directory permissions to 0o700 for sensitive config dirs
- Rewrite kosmos design doc and update docs index

### Fixed
- Showcase upvote query uses user_id not visitor_id
- Wait for session before initializing leaderboard scope
- Leaderboard stale response and premature fetch issues
- Leaderboard pagination reset on scope change
- Sessions.list uses last_message_at instead of ended_at
- Teams fallback key, limit caps, and nickname in public user query
- Align RPC handlers with actual D1 schema
- Align auth RPC contract and gate achievements by is_public
- Unify Organizations icon to Building2 in sidebar
- Animate only newly loaded leaderboard entries
- Cap leaderboard at 100 entries and remove pagination opacity
- Stabilize leaderboard pagination state management
- Prevent duplicate entries on leaderboard pagination
- Use user.id as key for leaderboard rows
- Prevent empty state flash during leaderboard filter change
- Batch session stats queries to avoid Worker timeout
- Use conditional spread for optional RPC params
- Correct RPC call signatures after API change
- Expand RPC handlers to include all web-required fields
- Use fixed data windows for WoW/MoM and align week start to Sunday
- Standardize RPC response format to { result: ... }
- Add Globe2 and Building2 to sidebar icon map

### Removed
- Migrate account/delete to getUserById RPC
- Cover DELETE /api/devices and null branches in GET/PUT
- Cover admin org route branches (GET/PATCH/DELETE error handling)
- Remove OAuth token storage from linkAccount

## v2.13.0

### Added
- Implement server-side pagination for leaderboard
- Migrate /api/seasons/[seasonId]/leaderboard to RPC
- Migrate /api/achievements/[id]/members to RPC
- Migrate Projects domain to typed RPC methods
- Migrate Organizations admin routes to typed RPC (Batch 8)
- Migrate Settings domain to typed RPC methods (Batch 7)
- Migrate Auth domain to typed RPC methods (Batch 6)
- Migrate Devices domain to typed RPC methods (Batch 5)
- Migrate Showcases domain to typed RPC methods (Batch 4)
- Migrate Teams domain to typed RPC methods (Batch 1)
- Add unified ChartTooltip component for Recharts
- Add organizations RPC methods for member count and admin
- Add Organizations + Showcases + Teams RPC to DbRead interface
- Add P3 RPC handlers for pricing, admin, live
- Add P2 RPC handlers for organizations, showcases, settings, auth, sessions, leaderboard
- Add seasons, usage, achievements, devices RPC handlers
- Add projects and teams RPC handlers
- Migrate users domain to typed RPC
- Add GitHub issue link for org requests on settings page
- Add week-over-week comparison and disambiguate period labels
- Add Kosmos / PM Studio as 10th source for token + session tracking

### Changed
- Consolidate leaderboard pagination state into hook
- Main into feature/phase2-rpc-handlers
- Use batch size 20 to match frontend page size
- Fix test assertions and improve coverage
- Update worker-read migration progress with Phase 5 tracking
- Migrate /api/leaderboard to RPC
- Migrate /api/users/[slug]/achievements to RPC
- Migrate /api/achievements to RPC
- Migrate /api/admin/storage to RPC
- Migrate /api/users/[slug] to RPC
- Migrate /api/sessions to RPC
- Migrate /api/usage to RPC
- Migrate by-device queries to RPC
- Migrate pricing query to listModelPricing RPC
- Migrate timeline query to RPC
- Migrate db.query to db.ping() RPC
- Migrate pricing and seasons list routes to typed RPC
- Migrate Users domain routes to typed RPC (Batch 2)
- Migrate Auth & Seasons remaining routes to typed RPC
- Migrate Seasons domain to typed RPC (Batch 3)
- Migrate admin/pricing to typed RPC methods
- Reorganize Phase 3 migration to batch approach
- Migrate all chart tooltips to unified ChartTooltip
- Migrate admin/pricing GET to listModelPricing RPC
- Migrate auth/cli to getUserApiKey RPC
- Migrate admin/check to getUserEmail RPC
- Migrate admin/users to searchUsers RPC
- Update Radix Tooltip to match chart tooltip style
- Migrate organizations list to listOrganizationsWithCount RPC
- Migrate organizations/mine to listUserOrganizations RPC
- Migrate organizations/leave to RPC methods
- Migrate organizations/join to RPC methods
- Update Phase 3 migration progress (M023,M027,M029-M031,M084-M085)
- Update Phase 3 migration checklist progress
- M023+M027+M031 migrate membership checks to RPC
- M030 migrate teams/[teamId] member count to RPC
- Update supported tools count to 10 (add Pi + Kosmos)
- Update doc 37 with Phase 3 migration checklist
- More branch coverage — achievement-helpers, admin-organizations, auto-register cleanup, openclaw parser, admin-members, admin-invites
- Branch coverage quick wins — coordinator ENOENT, registry non-Error, showcases, settings, invite, parsers, seasons, cost-helpers, auth, profile, by-device
- Cover error handling branches in admin-invites, verify-invite, and more routes
- Cover file cursor loss replay path with progress events
- Cover error handling branches in notifier hooks and handlers
- Cover error handling branches in showcases, teams, and season registration routes
- Cover edge case branches in gemini-session and opencode-session
- Cover undefined cursor field fallback branches in all token drivers
- Cover Hermes SQLite pre-check and DB driver loop branches
- Cover uncovered branches in multiple routes
- Cover uncovered branches in login and other routes
- Cover uncovered branches in multiple API routes
- Cover uncovered branches in teams/[teamId] route
- Cover uncovered branches in routes and notifier
- Cover vscode-copilot parser uncovered branches
- Add parser branch coverage for session collectors
- Cover non-Error instance branches in admin settings and pricing
- Cover non-Error instance branches in leaderboard, teams, teams-join
- Cover pi parser branches for non-string timestamp/model, non-object usage
- Cover non-Error instance branches in usage, settings, teams
- Cover error handling branches in seasons, invites, and by-device routes
- Cover pi-session parser branches and admin showcases nulls
- Cover admin showcases/seasons error & null branches
- Cover canBypassPublic branches and date validation in public profile
- Cover error handling branches in org routes
- Cover uncovered branches in user achievements route
- Add comprehensive tests for usage-helpers functions
- Update Phase 2 RPC migration progress tracking
- Expand doc 37 scope to include all getDbRead() consumers
- Fix doc 37 review findings
- Fix doc 37 - correct terminology and complete domain list
- Update doc 37 progress - Phase 1 tests and implementation complete
- Harden worker-read SQL validation against bypass attacks
- Add worker-read security hardening plan (doc 37)
- Update @nocoo/cli-base to 0.2.3
- Harden directory permissions to 0o700 for sensitive config dirs
- Rewrite kosmos design doc and update docs index

### Fixed
- Showcase upvote query uses user_id not visitor_id
- Wait for session before initializing leaderboard scope
- Leaderboard stale response and premature fetch issues
- Leaderboard pagination reset on scope change
- Sessions.list uses last_message_at instead of ended_at
- Teams fallback key, limit caps, and nickname in public user query
- Align RPC handlers with actual D1 schema
- Align auth RPC contract and gate achievements by is_public
- Unify Organizations icon to Building2 in sidebar
- Animate only newly loaded leaderboard entries
- Cap leaderboard at 100 entries and remove pagination opacity
- Stabilize leaderboard pagination state management
- Prevent duplicate entries on leaderboard pagination
- Use user.id as key for leaderboard rows
- Prevent empty state flash during leaderboard filter change
- Batch session stats queries to avoid Worker timeout
- Use conditional spread for optional RPC params
- Correct RPC call signatures after API change
- Expand RPC handlers to include all web-required fields
- Use fixed data windows for WoW/MoM and align week start to Sunday
- Standardize RPC response format to { result: ... }
- Add Globe2 and Building2 to sidebar icon map

### Removed
- Migrate account/delete to getUserById RPC
- Cover DELETE /api/devices and null branches in GET/PUT
- Cover admin org route branches (GET/PATCH/DELETE error handling)
- Remove OAuth token storage from linkAccount

## v2.12.0

### Added
- Add member management UI to admin organizations page
- Upgrade leaderboard scope dropdown
- Add organization leaderboard API
- Add organizations settings page
- Add user organization APIs
- Add admin organization management page
- Add admin organization members API
- Add organization logo upload
- Add admin organizations CRUD API
- Add organization types to @pew/core
- Add organizations migration

### Changed
- Ignore worker migrations symlinks
- Add missing unit tests for organization admin APIs and fix coverage
- Resolve merge conflict in docs/README.md
- Change settings organizations icon from Building2 to Globe2
- Skip flaky filesystem/timing tests in CI
- Fix flaky tests for CI environment
- Mark organization E2E tests as done
- Add L2 E2E tests for organization flow
- Fix build order and tsbuildinfo cleanup
- Mark leaderboard scope dropdown upgrade as done
- Mark organization leaderboard tests as done
- Add L1 tests for organization leaderboard
- Mark organization leaderboard API as done
- Mark organizations settings page as done
- Run build before lint (tsc needs @pew/core)
- Mark user org API tests as done
- Add L1 tests for user organization APIs
- Use osv-scanner CLI instead of broken v2 action
- Mark user organization APIs as done
- Mark admin organization management page as done
- Update doc 36 verification record
- Add L1 tests for admin organizations API
- Pin actions to SHA and add OSV permissions
- Adjust coverage exclusions for 90% branch threshold
- Add organization system plan
- Add GitHub Actions CI plan (doc 36)
- Add GitHub Actions workflow for L1+G1+Build+G2a

### Fixed
- Align E2E tests with actual UI text
- Anonymous scoped leaderboard requests must not be publicly cached
- Resolve lint errors in sync.ts and pi-hook.ts

## v2.11.0

### Added
- Add member management UI to admin organizations page
- Upgrade leaderboard scope dropdown
- Add organization leaderboard API
- Add organizations settings page
- Add user organization APIs
- Add admin organization management page
- Add admin organization members API
- Add organization logo upload
- Add admin organizations CRUD API
- Add organization types to @pew/core
- Add organizations migration

### Changed
- Ignore worker migrations symlinks
- Add missing unit tests for organization admin APIs and fix coverage
- Resolve merge conflict in docs/README.md
- Change settings organizations icon from Building2 to Globe2
- Skip flaky filesystem/timing tests in CI
- Fix flaky tests for CI environment
- Mark organization E2E tests as done
- Add L2 E2E tests for organization flow
- Fix build order and tsbuildinfo cleanup
- Mark leaderboard scope dropdown upgrade as done
- Mark organization leaderboard tests as done
- Add L1 tests for organization leaderboard
- Mark organization leaderboard API as done
- Mark organizations settings page as done
- Run build before lint (tsc needs @pew/core)
- Mark user org API tests as done
- Add L1 tests for user organization APIs
- Use osv-scanner CLI instead of broken v2 action
- Mark user organization APIs as done
- Mark admin organization management page as done
- Update doc 36 verification record
- Add L1 tests for admin organizations API
- Pin actions to SHA and add OSV permissions
- Adjust coverage exclusions for 90% branch threshold
- Add organization system plan
- Add GitHub Actions CI plan (doc 36)
- Add GitHub Actions workflow for L1+G1+Build+G2a

### Fixed
- Align E2E tests with actual UI text
- Anonymous scoped leaderboard requests must not be publicly cached
- Resolve lint errors in sync.ts and pi-hook.ts

## v2.10.0

🎉 **Community Release** — Pi coding agent support contributed by [@stliu](https://github.com/stliu). Thank you!

### Added
- **Pi coding agent** — Added as 9th supported source for token tracking (#24, @stliu)
- Pi session driver and notification hook

### Changed
- Add source scanning principles and fix DB driver isolation
- Sort sources alphabetically across all packages

### Fixed
- Sort sources alphabetically (9 total) and add chart-9 color for consistent UI

## v2.9.0

🎉 **Community Release** — This release includes contributions from multiple community members. Thank you!

### Contributors

- [@LeePepe](https://github.com/LeePepe) — Auto season registration toggle, same-period comparison stats, GitHub Copilot CLI support (#31, #23, #22)
- [@huangjy](https://github.com/huangjy) — Tool call tokens & reasoning tokens for VS Code Copilot (#26)
- [@cangelzz](https://github.com/cangelzz) — OpenClaw plugin install fix for WSL/headless environments (#32)

### Added
- **Auto season registration** — Team owners can enable automatic registration for all new seasons (#31)
- **Same-period month comparison** — Dashboard stats now show "vs same period" alongside "vs last month" (#23)
- **GitHub Copilot CLI** — Added as 7th supported source for token tracking (#22)
- **Tool call & reasoning tokens** — VS Code Copilot now tracks tool call and reasoning tokens (#26)
- **Teams UI improvements** — InviteDialog, AvatarStack, member management on detail page
- **Leaderboard pagination** — Show 20 entries per page with "Show more" button (max 100)
- Hide season list when auto-register enabled

### Changed
- Simplify team list cards, move editing to detail page
- Use hover overlay for logo editing
- Improve E2E test reliability

### Fixed
- **OpenClaw WSL/headless fix** — Plugin install now works on WSL with `--dangerously-force-unsafe-install` (#32)
- **Login URL fallback** — Print auth URL when browser fails to open (WSL/headless support) (#32)
- **Leaderboard session stats** — Fix silent failure when querying 100+ users by batching requests
- Clean up season_teams before deleting team (FK constraint fix)
- Preserve partial success on read errors
- Enforce season eligibility rules
- Display "Hermes Agent" instead of raw "hermes" source slug

## v2.8.1

## v2.8.0

### Added
- Implement hermes notifier driver
- Implement hermes token driver
- Implement hermes SQLite parser with session-level diff
- Add hermes path resolution and sync orchestration
- Add hermes source to type system and validation
- Sort public showcases by upvote count descending

### Changed
- Boost branch coverage to 90% threshold
- Clarify Hermes requires manual plugin installation
- Document manual plugin installation and post-implementation fixes
- Update supported tools count from 7 to 8
- Mark hermes support implementation complete

### Fixed
- Add Hermes SQLite pre-check warnings (parity with OpenCode)
- Add Hermes to sync summary output
- Remove model IS NOT NULL filter (prevents data loss)
- OpenCode failure should not disable Hermes driver
- Remove broken Hermes notifier (manual install only)
- Correct Hermes SQL query to use sessions table
- RowCount should reflect raw query rows, not deltas
- Wire Hermes paths into CLI main entry points
- Separate cursor slots for opencode/hermes SQLite
- Reuse resolvePewBin() instead of new findPewBinary()
- CLI runtime guard + notifier pewBin injection
- Critical Web API validation + palette fixes
- Correct interface inconsistencies in hermes design

## v2.7.0

### Added
- Implement hermes notifier driver
- Implement hermes token driver
- Implement hermes SQLite parser with session-level diff
- Add hermes path resolution and sync orchestration
- Add hermes source to type system and validation
- Sort public showcases by upvote count descending

### Changed
- Boost branch coverage to 90% threshold
- Clarify Hermes requires manual plugin installation
- Document manual plugin installation and post-implementation fixes
- Update supported tools count from 7 to 8
- Mark hermes support implementation complete

### Fixed
- Add Hermes SQLite pre-check warnings (parity with OpenCode)
- Add Hermes to sync summary output
- Remove model IS NOT NULL filter (prevents data loss)
- OpenCode failure should not disable Hermes driver
- Remove broken Hermes notifier (manual install only)
- Correct Hermes SQL query to use sessions table
- RowCount should reflect raw query rows, not deltas
- Wire Hermes paths into CLI main entry points
- Separate cursor slots for opencode/hermes SQLite
- Reuse resolvePewBin() instead of new findPewBinary()
- CLI runtime guard + notifier pewBin injection
- Critical Web API validation + palette fixes
- Correct interface inconsistencies in hermes design

## v2.6.0

### Added
- Increase rate limit from 5 to 20/hour
- Store and display GitHub stats in database
- Fetch and display GitHub stats in preview
- Add pagination to My Showcases page
- Replace browser confirm() with custom ConfirmDialog component
- Add statistics cards to showcase moderation page
- Add rate limiting for showcase creation
- Add admin showcases moderation page
- Add user's my showcases settings page
- Add public showcases leaderboard page
- Add Showcases to navigation and leaderboard tabs
- Add showcase UI components
- Add useShowcases and useShowcasePreview hooks
- Implement admin showcases list endpoint
- Implement showcase upvote toggle endpoint
- Implement showcase refresh endpoint
- Implement showcase single CRUD endpoints
- Implement showcases list and create endpoints
- Implement showcase preview endpoint
- Add GitHub URL normalization and metadata fetch helpers
- Add showcases and upvotes tables (016-showcases.sql)

### Changed
- Update preview test for new GitHub stats fields
- Update fetchGitHubMetadata test for new stats fields
- Update tests for /settings/general route change
- Use resolveAdmin/isAdminUser for consistent auth
- Reorganize settings routes to /settings/general
- Move showcases to leaderboard layout
- Unify h1 styles across dashboard pages
- Extract showcase types and constants to shared module
- Add L2 API E2E tests for Showcase feature
- Mark Phase 2 (Frontend) complete in showcase system design
- Mark Phase 1 complete in showcase system design
- Fix SQL query and admin response type
- Address review feedback on pagination and consistency
- Add showcase system design (34-showcase-system.md)

### Fixed
- Update showcase test mocks for admin and github stats
- Sync UpvoteButton state when parent refetches data
- Invalidate preview when URL changes after successful fetch
- Fix useShowcases dependency issue

### Removed
- Remove upvote_count, add admin moderation, fix refresh conflict

## v2.5.0

### Added
- Increase rate limit from 5 to 20/hour
- Store and display GitHub stats in database
- Fetch and display GitHub stats in preview
- Add pagination to My Showcases page
- Replace browser confirm() with custom ConfirmDialog component
- Add statistics cards to showcase moderation page
- Add rate limiting for showcase creation
- Add admin showcases moderation page
- Add user's my showcases settings page
- Add public showcases leaderboard page
- Add Showcases to navigation and leaderboard tabs
- Add showcase UI components
- Add useShowcases and useShowcasePreview hooks
- Implement admin showcases list endpoint
- Implement showcase upvote toggle endpoint
- Implement showcase refresh endpoint
- Implement showcase single CRUD endpoints
- Implement showcases list and create endpoints
- Implement showcase preview endpoint
- Add GitHub URL normalization and metadata fetch helpers
- Add showcases and upvotes tables (016-showcases.sql)

### Changed
- Update preview test for new GitHub stats fields
- Update fetchGitHubMetadata test for new stats fields
- Update tests for /settings/general route change
- Use resolveAdmin/isAdminUser for consistent auth
- Reorganize settings routes to /settings/general
- Move showcases to leaderboard layout
- Unify h1 styles across dashboard pages
- Extract showcase types and constants to shared module
- Add L2 API E2E tests for Showcase feature
- Mark Phase 2 (Frontend) complete in showcase system design
- Mark Phase 1 complete in showcase system design
- Fix SQL query and admin response type
- Address review feedback on pagination and consistency
- Add showcase system design (34-showcase-system.md)

### Fixed
- Update showcase test mocks for admin and github stats
- Sync UpvoteButton state when parent refetches data
- Invalidate preview when URL changes after successful fetch
- Fix useShowcases dependency issue

### Removed
- Remove upvote_count, add admin moderation, fix refresh conflict

## v2.4.0

### Added
- Store and display GitHub stats in database
- Fetch and display GitHub stats in preview
- Add pagination to My Showcases page
- Replace browser confirm() with custom ConfirmDialog component
- Add statistics cards to showcase moderation page
- Add rate limiting for showcase creation
- Add admin showcases moderation page
- Add user's my showcases settings page
- Add public showcases leaderboard page
- Add Showcases to navigation and leaderboard tabs
- Add showcase UI components
- Add useShowcases and useShowcasePreview hooks
- Implement admin showcases list endpoint
- Implement showcase upvote toggle endpoint
- Implement showcase refresh endpoint
- Implement showcase single CRUD endpoints
- Implement showcases list and create endpoints
- Implement showcase preview endpoint
- Add GitHub URL normalization and metadata fetch helpers
- Add showcases and upvotes tables (016-showcases.sql)

### Changed
- Update preview test for new GitHub stats fields
- Update fetchGitHubMetadata test for new stats fields
- Update tests for /settings/general route change
- Use resolveAdmin/isAdminUser for consistent auth
- Reorganize settings routes to /settings/general
- Move showcases to leaderboard layout
- Unify h1 styles across dashboard pages
- Extract showcase types and constants to shared module
- Add L2 API E2E tests for Showcase feature
- Mark Phase 2 (Frontend) complete in showcase system design
- Mark Phase 1 complete in showcase system design
- Fix SQL query and admin response type
- Address review feedback on pagination and consistency
- Add showcase system design (34-showcase-system.md)

### Fixed
- Sync UpvoteButton state when parent refetches data
- Invalidate preview when URL changes after successful fetch
- Fix useShowcases dependency issue

### Removed
- Remove upvote_count, add admin moderation, fix refresh conflict

## v2.3.0

### Added
- Store and display GitHub stats in database
- Fetch and display GitHub stats in preview
- Add pagination to My Showcases page
- Replace browser confirm() with custom ConfirmDialog component
- Add statistics cards to showcase moderation page
- Add rate limiting for showcase creation
- Add admin showcases moderation page
- Add user's my showcases settings page
- Add public showcases leaderboard page
- Add Showcases to navigation and leaderboard tabs
- Add showcase UI components
- Add useShowcases and useShowcasePreview hooks
- Implement admin showcases list endpoint
- Implement showcase upvote toggle endpoint
- Implement showcase refresh endpoint
- Implement showcase single CRUD endpoints
- Implement showcases list and create endpoints
- Implement showcase preview endpoint
- Add GitHub URL normalization and metadata fetch helpers
- Add showcases and upvotes tables (016-showcases.sql)

### Changed
- Update fetchGitHubMetadata test for new stats fields
- Update tests for /settings/general route change
- Use resolveAdmin/isAdminUser for consistent auth
- Reorganize settings routes to /settings/general
- Move showcases to leaderboard layout
- Unify h1 styles across dashboard pages
- Extract showcase types and constants to shared module
- Add L2 API E2E tests for Showcase feature
- Mark Phase 2 (Frontend) complete in showcase system design
- Mark Phase 1 complete in showcase system design
- Fix SQL query and admin response type
- Address review feedback on pagination and consistency
- Add showcase system design (34-showcase-system.md)

### Fixed
- Sync UpvoteButton state when parent refetches data
- Invalidate preview when URL changes after successful fetch
- Fix useShowcases dependency issue

### Removed
- Remove upvote_count, add admin moderation, fix refresh conflict

## v2.2.10

### Added
- Add one-time code authentication for headless CLI login

### Changed
- Improve CLI Login Code modal design

### Fixed
- Handle JSON null body in code verification
- Remove code invalidation to prevent concurrent generation race
- Atomic conditional api_key generation to prevent race
- Consume code only after credentials are ready
- Regenerate code on collision and insert-before-invalidate
- Invalidate code on any failed verification attempt
- Resolve button nesting hydration error and improve progress bar visibility

## v2.2.9

### Added
- Add one-time code authentication for headless CLI login

### Changed
- Improve CLI Login Code modal design

### Fixed
- Handle JSON null body in code verification
- Remove code invalidation to prevent concurrent generation race
- Atomic conditional api_key generation to prevent race
- Consume code only after credentials are ready
- Regenerate code on collision and insert-before-invalidate
- Invalidate code on any failed verification attempt
- Resolve button nesting hydration error and improve progress bar visibility

## v2.2.8

### Added
- Add danger zone with account deletion
- Improve leaderboard token column and seasons timeline

### Fixed
- Remove bare fallback to enforce fail-closed on missing is_public
- Enforce is_public opt-out across all public leaderboard APIs
- Use fixed 280px token column width for alignment
- Add gap between season timeline cards

### Removed
- Remove admin mode from public leaderboard API

## v2.2.7

### Added
- Add danger zone with account deletion
- Improve leaderboard token column and seasons timeline

### Fixed
- Remove bare fallback to enforce fail-closed on missing is_public
- Enforce is_public opt-out across all public leaderboard APIs
- Use fixed 280px token column width for alignment
- Add gap between season timeline cards

### Removed
- Remove admin mode from public leaderboard API

## v2.2.6

### Fixed
- Use cli-base openBrowser instead of inline implementation

## v2.2.5

### Fixed
- Use cli-base openBrowser instead of inline implementation

## v2.2.4

### Changed
- Update @nocoo/cli-base to 0.2.2

## v2.2.3

### Changed
- Update @nocoo/cli-base to 0.2.2

## v2.2.2

### Added
- Add hourly usage chart split by weekday/weekend

## v2.2.1

### Added
- Add hourly usage chart split by weekday/weekend

## v2.2.0

### Added
- Add salary trend chart to Salary Estimator
- Add Salary Estimator card to dashboard Insights
- Migrate to cli-base 0.2.0 with mandatory CSRF

### Changed
- Sync all package versions to 2.0.5
- Use readVersion for dynamic version assertion

### Fixed
- Correct salary trend upper/lower bound calculation
- Salary estimator use primary theme color, prevent layout shift
- Read version from package.json via cli-base readVersion

### Removed
- Remove CLI version targets from release script

## v2.1.0

### Added
- Add salary trend chart to Salary Estimator
- Add Salary Estimator card to dashboard Insights
- Migrate to cli-base 0.2.0 with mandatory CSRF

### Changed
- Sync all package versions to 2.0.5
- Use readVersion for dynamic version assertion

### Fixed
- Correct salary trend upper/lower bound calculation
- Salary estimator use primary theme color, prevent layout shift
- Read version from package.json via cli-base readVersion

### Removed
- Remove CLI version targets from release script

## v2.0.2

### Changed
- Add unit tests for admin, auth, and teams endpoints
- Add from/to date filter test to reach 90% branch coverage
- Migrate to @nocoo/cli-base for shared dependencies

### Fixed
- Add .next-e2e-ui to eslint ignores

## v2.0.1

### Changed
- Add unit tests for admin, auth, and teams endpoints
- Add from/to date filter test to reach 90% branch coverage
- Migrate to @nocoo/cli-base for shared dependencies

### Fixed
- Add .next-e2e-ui to eslint ignores

## v2.0.0

### Added
- Add achievements section to public profile page
- Integrate UserProfileDialog for member clicks
- Add expandable card with member leaderboard
- Raise thresholds for heavy users (1B+/week baseline)
- Expand earnedBy to cover big-day, chatterbox, cache-master
- Integrate server-side achievements into dashboard
- Add Achievements page with category grid UI
- Add GET /api/achievements/[id]/members route
- Add GET /api/achievements route with tests
- Expand achievement definitions to 25 with new fields
- Add accent bar to all 4 core metric cards
- Integrate achievements into HeatmapHero sidebar
- Add StatCard variant prop for visual hierarchy
- Add EmptyState component for onboarding guidance
- Add HeatmapHero as dashboard primary visual

### Changed
- Widen layout from max-w-4xl to max-w-6xl
- Mark Achievement System Overhaul Phase 1-4 as completed
- Unify day-based achievements to UTC, document members 404
- Clarify tzOffset affects all day-based achievements
- Document tzOffset param and fix Phase 2 social exclusion
- Fix Decision 4 conclusion to include weekend-warrior
- Include weekend-warrior in timezone-dependent achievements
- Add Decision 5 for time-of-day achievement social limitations
- Fix inconsistencies in achievement system overhaul
- Add Data Model Decisions to achievement system overhaul
- Add achievement system overhaul plan (doc/33)
- Replace DM Sans with Space Grotesk for display font
- Replace teal/cyan palette with electric violet + acid lime
- Add osv-scanner config to ignore false positive

### Fixed
- Exclude test files from stale version check
- Resolve syntax and type errors
- Address spending source + earnedAt precision issues
- Address 5 review issues
- Remove orphaned computeCurrentMonthTokens tests
- Change achievements to 2-column grid, max 6 items
- Change Hero layout from fixed width to 6:4 ratio
- Improve Hero layout and move period selector
- Boost light mode color contrast for accessibility
- Align dark mode input background with B-5 spec

### Removed
- Remove unused AchievementShelf component
- Remove monthly budget feature

## v1.15.1

### Added
- Add same-period month comparison to dashboard stat cards (#23)

### Fixed
- Use cost field for cost growth comparison condition

## v1.15.0

### Added
- Improve profile page layout and leaderboard UX
- Add invite code toggle, improve profile pages and leaderboard
- Default is_public to ON and hide 0-token users from leaderboard

### Changed
- Update leaderboard slogan
- Align Dockerfile port to 7020
- Migrate dev port 7030 → 7020

## v1.14.11

### Fixed
- Remove card layer anti-patterns and add aria-sort to sortable headers

## v1.14.10

### Fixed
- Remove card layer anti-patterns and add aria-sort to sortable headers

## v1.14.9

### Fixed
- Override brace-expansion to fix GHSA-f886-m6hf-6m8v
- Align web package version with monorepo root (1.14.7)
- Harden callbackUrl validation and fix logo upscale blur
- Remove ghost logo assets per basalt B-3 spec
- Align dashboard framework with basalt B-2 spec
- Validate callbackUrl to prevent open redirect

## v1.14.8

### Fixed
- Override brace-expansion to fix GHSA-f886-m6hf-6m8v
- Align web package version with monorepo root (1.14.7)
- Harden callbackUrl validation and fix logo upscale blur
- Remove ghost logo assets per basalt B-3 spec
- Align dashboard framework with basalt B-2 spec
- Validate callbackUrl to prevent open redirect

## v1.14.7

### Added
- Add automated release script replacing bump-version.ts
- Show earliest data date in admin profile dialog
- Enlarge profile dialog and stabilize tab transitions
- Bypass is_public for admin/teammate/season peers
- Add user profile popup dialog with charts

### Changed
- Add dev server run command to superset config
- Sanitize real paths and domains in test fixtures
- Add doc 32 proxy token gap investigation
- Sanitize real IDs, paths, and domains with placeholders
- Re-enable no-non-null-assertion ESLint rule and fix all violations
- Rewrite README following personal project specification
- Update publish procedure for new release script
- Make G2 security gate hard-fail when tools missing
- Add lint-staged for incremental eslint on pre-commit
- Unify profile dialog tab system across all entry points
- Add bump-version script for batch version updates

### Fixed
- Resolve picomatch and yaml vulnerabilities via overrides
- Allow profile dialog for users without slug

## v1.14.6

### Added
- Add automated release script replacing bump-version.ts
- Show earliest data date in admin profile dialog
- Enlarge profile dialog and stabilize tab transitions
- Bypass is_public for admin/teammate/season peers
- Add user profile popup dialog with charts

### Changed
- Add dev server run command to superset config
- Sanitize real paths and domains in test fixtures
- Add doc 32 proxy token gap investigation
- Sanitize real IDs, paths, and domains with placeholders
- Re-enable no-non-null-assertion ESLint rule and fix all violations
- Rewrite README following personal project specification
- Update publish procedure for new release script
- Make G2 security gate hard-fail when tools missing
- Add lint-staged for incremental eslint on pre-commit
- Unify profile dialog tab system across all entry points
- Add bump-version script for batch version updates

### Fixed
- Resolve picomatch and yaml vulnerabilities via overrides
- Allow profile dialog for users without slug

## v1.14.5

### Quality

- **D1 test isolation (Dimension D1)** — Created dedicated test Cloudflare resources (pew-db-test D1 database, pew-ingest-test and pew-test Workers) with a four-layer guard (existence, DB non-equality, Worker URL non-equality, `_test_marker` table). E2E runners automatically validate isolation before starting, preventing accidental writes to production D1. Completes the six-dimension quality system (L1+L2+L3+G1+G2+D1 = Tier S).

### UI

- **Landing page redesign** — Rewritten landing page to clarify that `pew init` installs auto-sync hooks. Added usage examples for `sync`, `reset`, and `update` commands. Fresher, more concise copy.
- **Loading skeleton alignment** — Fixed skeleton loading states on 5 pages (Models, Devices, Projects, Sessions, Profile) that no longer matched their actual rendered layouts. Each skeleton now mirrors the real grid structure (stat cards, chart grids, tables) to eliminate layout shift.

## v1.14.4

### UI

- **Team button consistency** — Unified all team management buttons to icon+text format. Replaced the `Trash2` (trash can) icon on the member "leave team" button with `LogOut` — leaving a team is a departure, not a deletion. Added text labels to previously icon-only buttons (Leave/Delete/Remove/Details) and icons to previously text-only buttons (form Create/Join, season Register/Withdraw).

## v1.14.3

### UI

- **Heatmap empty cell visibility** — Added a subtle border outline to zero-value and future-date cells in the Activity heatmap calendar. Previously these cells blended into the background in both light and dark themes.

### CLI

- **Aligned CLI output** — Replaced consola with a custom logger that uses a consistent 2-character icon column (icon + space). All message text now starts at the same column. Removed right-aligned timestamps that added visual noise. Dropped `consola` dependency.

## v1.14.2

### Quality System Upgrade

- **Upgrade to new quality system** — Migrated from legacy "four-layer test architecture" (L1 UT / L2 Lint / L3 API E2E / L4 BDD) to "quality system" (L1 Unit / L2 Integration / L3 System / G1 Static Analysis / G2 Security). See [docs/30-quality-system-upgrade.md](docs/30-quality-system-upgrade.md).
- **G1 ESLint strict enforcement** — Added `--max-warnings=0` to lint script. Added `no-restricted-syntax` rule banning `.skip` and `.only` in test files.
- **G2 security gate** — New `scripts/run-security.ts` runs osv-scanner (dependency CVE scan) + gitleaks (secret leak scan) on pre-push. Dynamic upstream branch detection via `@{u}`.
- **L3 Playwright E2E** — Installed `@playwright/test`, created `packages/web/e2e/playwright.config.ts`, and added 10 specs across 4 files (smoke, auth bypass, dashboard, navigation).
- **Shared `loadEnvLocal`** — Extracted from `run-e2e.ts` to `e2e-utils.ts`; both API and UI runners now load `.env.local` for D1 credentials.

### Fixes

- **15 dependency CVEs resolved** — Direct upgrades: next 16.1.6→16.2.1, undici 7.18.2→7.24.5. Transitive overrides: cookie 0.6.0→1.1.1, flatted 3.4.1→3.4.2, fast-xml-parser 5.4.1→5.5.8.

## v1.14.1

### Fixes

- **Season date range query format mismatch** — Leaderboard and snapshot queries used space-separated date format (`2026-03-21 16:00:00`) to compare against `hour_start` values stored as ISO 8601 (`2026-03-21T16:00:00.000Z`). SQLite lexicographic comparison treats `T` (ASCII 84) > ` ` (ASCII 32), causing all records on the boundary date to match regardless of time. This leaked entire days of pre-season data into rankings — S01 frozen snapshot had wrong totals and swapped 2nd/3rd place.
- **Admin breadcrumb 404** — The `admin` segment in breadcrumbs was lowercase and clickable, leading to a 404 page. Now displays as "Admin" (capitalized) and is non-clickable. Also added proper labels for all admin sub-pages (Token Pricing, Invite Codes, Seasons, Storage).

### UI

- **Season status column redesign** — Replaced cryptic `+reg`/`+roster`/`+wd` tags with polished UI: pulsing green dot for active seasons, clock icon for upcoming, check-circle for ended. Rules shown as bordered pills with descriptive icons. Active seasons show a progress bar with elapsed percentage and days remaining.

### Refactoring

- **Shared test utilities** — Extracted `createMockClient`, `createMockDbRead`, `createMockDbWrite`, and shared request builders into `test-utils.ts`. Migrated 41 test files to use shared mock factories, eliminating ~800 lines of duplicated mock setup.
- **Pre-commit lint** — Moved ESLint from pre-push to pre-commit hook for faster feedback. Resolved 2 lint warnings for zero-warning policy. Removed dead lint-staged config.

## v1.14.0

### Refactoring

- **Remove D1 REST API read fallback** — Worker is now the sole read path. Removed the `WORKER_READ_URL` feature flag branch from `getDbRead()`, deleted `createRestDbRead()` from `db-rest.ts`, and migrated 4 test files from transitive `@/lib/d1` mock to direct `@/lib/db` mock. Net removal of ~115 lines of dead code.
- **Unify worker health check routes** — Ingest worker health check changed from `/health` to `/api/live` for consistency with read worker.
- **Ingest worker custom domain** — Added `pew-ingest.worker.hexly.ai` custom domain to ingest worker.

## v1.13.0

### Features

- **Worker Read Migration** — Migrated all D1 database reads from the Cloudflare REST API (`api.cloudflare.com`) to a dedicated `pew` Worker with native D1 bindings. Reduces read latency from ~50-150ms to ~15-30ms per query, eliminates REST API rate limit risk, and achieves a uniform Worker-based data layer.
- **DbRead/DbWrite abstraction** — Extracted `DbRead` and `DbWrite` interfaces from the monolithic `D1Client`, enabling the read path to be swapped between REST API and Worker adapter via a single environment variable (`WORKER_READ_URL`).
- **WorkerDbRead adapter** — HTTP adapter that sends read queries to the `pew` Worker. Auto-switches based on `WORKER_READ_URL` env var; absent → REST fallback (zero-downtime rollback).
- **pew read Worker** — Cloudflare Worker (`packages/worker-read`) with native D1 binding, shared secret auth, SQL write-statement guard, and health check at `/api/live`. Custom domain: `pew.worker.hexly.ai`.

### Fixes

- **Typecheck for worker-read** — Fixed `CfProperties` vs `IncomingRequestCfProperties` type mismatch in worker tests; added `worker-read` to root `lint` and `lint:typecheck` scripts.
- **Health check "ok" sanitization** — Read worker `/api/live` now strips "ok" from error messages (`.replace(/\bok\b/gi, "***")`), aligning with the existing monitoring convention.

### Refactoring

- **37 production files migrated** — All `getD1Client()` call sites replaced with `getDbRead()` / `getDbWrite()` pattern.
- **25+ test files migrated** — All `vi.mock("@/lib/d1")` replaced with `vi.mock("@/lib/db")` using `mockResolvedValue` for async singleton.
- **Worker routes standardized** — Changed `/live` → `/api/live` and `/query` → `/api/query` for consistency.

### UI

- **Season countdown** — Show countdown for active/upcoming seasons, static dates for ended.
- **Shared SiteFooter** — Extracted common footer with GitHub link, fixed dead URLs.
- **Header polish** — Reduced header title size, increased spacing, unified pill styles.

### Docs

- **Doc 29: Worker read migration plan** — Full migration design with 4 phases, route contracts, test matrix, security analysis, and architecture diagrams.

## v1.12.1

### Features

- **Admin snapshot alert dialog** — Dashboard now shows a dismissible dialog to admin users when ended seasons haven't been snapshotted. Prevents forgotten snapshots from leaving leaderboard results in live aggregation mode indefinitely. Self-contained component with conditional data fetching (no API calls for non-admin users).

## v1.12.0

### Features

- **O_EXCL lockfile for notify coordination (Phase 1)** — Replaced the non-functional `FileHandle.lock()` with a portable `O_EXCL` lockfile (`sync.lock`) with PID-based stale detection. 100% of `pew notify` runs now achieve mutual exclusion instead of silently degrading to `runUnlocked()`. Fail-closed: if the lock cannot be acquired, sync is skipped — never runs unlocked.
- **5-minute cooldown for notify (Phase 3)** — After a successful sync, subsequent `pew notify` calls within 5 minutes are skipped (returning in ~5ms). Reduces ~130 redundant sync cycles per 4-hour window to ~48 sequential runs. Configurable via `CoordinatorOptions.cooldownMs`.
- **Trailing-edge sync guarantee** — When cooldown fires, a single background process sleeps until cooldown expires and runs a final sync to ensure no data is lost if no further hooks arrive. Uses a separate `trailing.lock` with PID-based stale detection to ensure only one trailer sleeps at a time.
- **`cooldownRemainingMs` in coordinator result** — `CoordinatorRunResult` and `RunLogEntry.coordination` now include `skippedReason` and `cooldownRemainingMs` for observability.

### Fixes

- **Cooldown reads `last-success.json` instead of `last-run.json`** — The original design used `last-run.json` which is written on every run (including cooldown-skipped runs). A skipped run would overwrite the success timestamp, causing subsequent runs to bypass cooldown. Now uses a dedicated `last-success.json` written only on `status === "success"`.
- **Trailing lock PID stale detection** — A crashed trailing sync process no longer permanently blocks future trailing syncs. Dead PIDs are detected via `process.kill(pid, 0)` and stale locks are removed.
- **Node.js engine requirement** — Lowered from >=20 to >=18.0.0 for broader compatibility.
- **Token tier badge digit cap** — Removed artificial cap and rotated colors through 24 hues.
- **Season register/withdraw buttons** — Show buttons for active seasons with late registration flags.

### Docs

- **Doc 28: Notify concurrency dirty-key loss** — Full investigation, root cause analysis, and three-phase fix design. Phase 1 (lock) and Phase 3 (cooldown + trailing-edge) are complete; Phase 2 (idempotent queue) is deferred.

### Tests

- **O_EXCL lockfile** — 17 unit tests covering acquire, release, stale PID detection, and concurrent contention.
- **Coordinator cooldown** — 10 unit tests + 4 integration tests covering skip, expiry, disabled, corrupted state, and `last-success.json` write semantics.
- **Trailing-edge** — 6 tests covering schedule/no-schedule, single-waiter, stale recovery, and live-PID respect.

## v1.11.1

### Features

- **GitHub Copilot CLI support** — Added `copilot-cli` as the 7th supported AI tool with full token sync pipeline: telemetry log parser, multi-file discovery, file driver, CLI status/sync display, and dashboard source enumerations

### Fixes

- **Copilot CLI parser endOffset rewind** — Fixed state machine bug where `lastCompletedOffset` advanced past the telemetry marker line, causing incomplete trailing JSON blocks to be permanently skipped on resume instead of retried
- **CRLF line ending offset drift** — Added `detectEolSize()` to probe the first 4 KB of log files for `\r\n` vs `\n`, replacing the hardcoded `+1` byte assumption that caused cumulative offset drift on Windows-generated logs
- **Phantom session sync keys** — Removed `vscodeCopilot` and `copilotCli` keys from `SessionSyncResult` interface since no session drivers exist for these sources; `sourceKey()` now returns `null` to skip them cleanly
- **Copilot CLI parser stream cleanup** — Added `try/finally` with `rl.close()` and `stream.destroy()` for consistent resource cleanup on parse errors
- **isSource() guard** — Added `copilot-cli` to the `isSource()` type guard so copilot-cli records pass validation
- **Palette fallback** — Removed dead `copilot-vscode` palette key, updated fallback to `chart-8`
- **Peak hours bar overflow** — Fixed mini bar chart overflowing container on right side by removing `w-full` from a container with `ml-6` offset

### Refactor

- **Rename Recent → Hourly Usage** — Renamed the "Recent" page to "Hourly Usage" with updated route path `/hourly-usage`, navigation label, and tests

### Docs

- **7 supported tools** — Updated all references from 6 to 7 supported AI tools across CLAUDE.md, README, and docs
- **Retrospective** — Added copilot-cli parser endOffset rewind lesson to CLAUDE.md

### Tests

- **Copilot CLI L1 coverage** — Added 13 new tests: discovery (4), parser edge cases (model fallback, timestamp fallback, malformed JSON, no-telemetry, bad metrics, CRLF single/resume), and status fixtures (copilot-cli/vscode-copilot classification)

## v1.11.0

### Features

- **Asset-notation tier badges** — Replaced K/M/B token badges with asset-style notation (e.g. A8.3 = 30M–39M tokens). Each digit-count magnitude has a distinct color from the project chart palette, making it easy to compare users at a glance. Badges now appear on season member rows too.
- **Team logo on season leaderboard** — Season leaderboard team rows now display the uploaded team logo. When no logo is available, falls back to a Users icon with a deterministic color hashed from the team name (supports CJK/Unicode).

### Improvements

- **Season leaderboard alignment** — Member rows now use the same column structure as team rows (rank spacer, 8×8 avatar, fixed-width Sessions/Duration/Tokens columns, chevron spacer). Values use consistent font sizes for easy vertical comparison.
- **Table header alignment** — Season table header now uses `gap-3` matching the data rows' flex gap, fixing misaligned Sessions/Duration/Tokens column headers.
- **Hidden profile badge** — Simplified from "icon + hidden" pill to icon-only on the leaderboard, saving horizontal space.

### Visual

- **Heatmap percentile bucketing** — Switched heatmap color assignment from fixed thresholds to percentile-based bucketing for better visual distribution.
- **WeekdayWeekend chart** — Replaced dual Y-axis line chart with comparison bar chart for clearer weekday vs weekend patterns.
- **Chart polish** — Unified cached color to `chartMuted`, normalized WeekdayWeekend header/legend/tooltip, prefixed SVG gradient IDs to avoid collisions, capped leaderboard row animation stagger, replaced RankBadge raw colors with design tokens.

## v1.10.7

### Fixes

- **CLI login fails on some Macs** — The local callback server was bound to IPv4 `127.0.0.1`, but on Macs where `localhost` resolves to IPv6 `::1` the browser redirect would hit the wrong address family, causing "connection refused". Now binds to `localhost` so Node picks the correct address family automatically.

## v1.10.6

### Features

- **Season roster backfill** — Added `syncAllRostersForSeason()` for bulk roster sync. When `allow_roster_changes` is toggled from off to on for an active season, all registered teams' rosters are automatically backfilled. Also added a manual "Sync Rosters" button (RefreshCw icon) on the admin seasons page and a `POST /api/admin/seasons/[seasonId]/sync-rosters` endpoint.

### Fixes

- **CLI login broken since v1.8.2** — The `/api/auth/cli` endpoint silently discarded the `state` nonce parameter, causing every `pew login` to fail with "Invalid or missing state parameter". The state is now read from the incoming request and forwarded in the callback redirect.
- **Project chart line breaks** — Filled dates had `projects: {}`, making all project keys `undefined` in Recharts (line breaks, collapsed stacked areas). Now all known project names are backfilled to 0 across every date point.
- **Roster backfill skipped on upcoming→active transition** — The auto-backfill check used pre-update dates to derive season status. A single PATCH that changed dates (upcoming→active) and enabled roster changes would skip the backfill. Now uses post-update dates.

## v1.10.5

### Fixes

- **Trend chart date gaps** — All time-series charts (dashboard, models, devices, projects, sessions) now fill missing dates with zero values and always extend to the user's local "today". Previously charts ended abruptly at the last day with data, making recent idle days invisible. Added `fillDateRange()` and `fillTimelineGaps()` utilities in `date-helpers.ts`.

## v1.10.4

### Features

- **Leaderboard session columns** — Replaced input/output token breakdown (In/Out) with session count and total duration on both individual and season leaderboards. APIs now query `session_records` and return `session_count` + `total_duration_seconds` alongside token totals.

## v1.10.3

### Features

- **Season datetime precision** — Upgraded season `start_date`/`end_date` from `YYYY-MM-DD` to ISO 8601 UTC datetime with minute precision (e.g. `2026-03-15T00:00:00Z`). Resolves timezone ambiguity where UTC+8 users saw "upcoming" on the actual start day.

### Fixes

- **Migration end_date semantics** — End dates now migrate to `T23:59:00Z` (not `T00:00:00Z`) to preserve inclusive whole-day semantics
- **SQL datetime format mismatch** — Wrapped season date comparisons in `datetime()` to normalize ISO `T` format vs SQLite space-separated format in roster sync queries
- **Admin datetime-local inputs** — Inputs now display local timezone and convert to UTC on submit via `utcToLocalDatetimeValue()`/`localDatetimeValueToUtc()`, matching the project's UTC-in/local-out strategy
- **API date comparison** — Switched `end_date < start_date` validation from string comparison to epoch ms, fixing unstable ordering with mixed `HH:mmZ` / `HH:mm:ssZ` formats

### Refactor

- **DateTime helpers** — Moved `utcToLocalDatetimeValue()`/`localDatetimeValueToUtc()` to `date-helpers.ts` as project-wide utilities

### Docs

- **DateTime Strategy** — Updated CLAUDE.md with form input conversion rules, date comparison rules, and removed stale "interpreted as UTC" claim

## v1.10.2

### Features

- **Season toggle switches** — Added three per-season configurable flags: `allow_late_registration`, `allow_roster_changes`, `allow_late_withdrawal`. All default to off, preserving existing behavior. Admin can toggle from the season management page regardless of season status.
- **Season roster sync** — New `syncSeasonRosters` helper automatically syncs team member changes to frozen season rosters for active seasons with roster changes enabled. Integrated into team join, kick, and leave endpoints.
- **Admin UI for season toggles** — Checkbox controls in create/edit season forms, with `+reg`/`+roster`/`+wd` status badges in the season table.

### Docs

- **Docs index** — Renumbered conflicting doc files and created docs index README

## v1.10.1

### Fixes

- **Chart focus outline** — Removed blue highlight border on chart click via global CSS reset
- **Chart tooltip animation** — Disabled recharts tooltip slide-in animation across all 16 dashboard charts so tooltips appear instantly at cursor position
- **Leaderboard responsive overflow** — Fixed token columns overflowing on narrow screens with responsive column hiding and compact number formatting
- **Leaderboard design alignment** — Unified spacing, badge sizing, and rank medal alignment across leaderboard pages

## v1.10.0

### Features

- **Projects analytics page** — New dedicated Projects page with stat grid, share chart, trend chart, summary table with inline tag editing, and tag filtering
- **Project tags** — CRUD support for project tags via API with D1 migration (`011-project-tags.sql`)
- **Projects timeline API** — New `/api/projects/timeline` endpoint for project trend data with date range filtering
- **Dirty-keys upload optimization** — Track which token buckets changed during sync and upload only dirty records, reducing redundant uploads by ~99.9%

### Fixes

- **Token queue full re-upload** — Fixed bug where every incremental sync re-uploaded all records by introducing `dirtyKeys` tracking in `queue.state.json`
- **Projects page ESLint** — Resolved `react-hooks/set-state-in-effect` warning in projects page
- **Sidebar ordering** — Moved Projects below Sessions in analytics sidebar navigation
- **Tag rollback and period filtering** — Fixed tag rollback logic and period date range filtering in projects API

### Refactor

- **Management page relocation** — Moved project management to `/manage-projects`, keeping `/projects` for analytics

### Docs

- **Vitest sole test runner** — Clarified in CLAUDE.md that vitest is the only supported test runner; `bun test` causes false failures
- **Design docs** — Added doc 23 (By Project analytics) and doc 24 (Token queue full re-upload plan)

## v1.9.0

### Features

- **Leaderboard armory refactor** — Extracted shared layout and reusable components (`LeaderboardTable`, `LeaderboardTabs`, `PageHeader`) for all leaderboard pages
- **Underline-style tabs** — Replaced pill-style nav with underline tabs for a cleaner leaderboard navigation
- **Teal gradient header** — Added subtle teal gradient glow to leaderboard page header
- **Token tier badges** — Display token counts with K/M/B tier badges on leaderboard rows
- **Table polish** — Compact density, input/output color coding, and improved header styling across individual and season leaderboard pages

### Tests

- **UUID vs slug coverage** — Added branch coverage for UUID vs slug season parameter in leaderboard API

## v1.8.2

### Features

- **Health check endpoint** — Added `/api/live` endpoint to both web and worker, returning version and uptime for monitoring

### Fixes

- **TOML escape sequences** — Added missing `\b`, `\f`, `\uXXXX`, `\UXXXXXXXX` escape handling in `parseTomlStringArray` and codex-notifier parser
- **Corrupt queue infinite loop** — Advance upload offset past all-corrupt queue lines to prevent sync from looping forever
- **Token tooltip order** — Unified tooltip ordering in dashboard charts (#18)
- **Corrupt line warnings** — Added `onCorruptLine` callback to `BaseQueue` and wired it to `consola.warn` in all CLI commands
- **Login callback security** — Hardened login callback with nonce verification, loopback binding (`127.0.0.1`), and HTML escaping
- **Crash-safety ordering** — Write session queue before cursor update to prevent data loss on crash

### Refactor

- **Sync progress callbacks** — Extracted sync progress callbacks into reusable functions

## v1.8.1

### Features

- **Admin storage columns** — Replaced input/output token columns with total, 7-day, and 30-day token columns for more actionable usage visibility

### Fixes

- **ISO8601 datetime normalization** — Wrapped `hour_start` in `datetime()` for 7d/30d SQL queries to prevent over-counting caused by string comparison mismatch between `T`-separated and space-separated ISO formats
- **Recent page time window** — Changed from bare-date params (which expanded to ~96 hours via API +1 day logic) to full ISO timestamps for a true 72-hour rolling window
- **Leaderboard period labels** — Changed "This Week"/"This Month" to "Last 7 Days"/"Last 30 Days" to accurately reflect the rolling-window backend semantics
- **Dashboard weekday/weekend date** — Replaced `new Date().toISOString().slice(0, 10)` (UTC date) with `getLocalToday(tzOffset)` for correct local-date comparison in weekday vs weekend analysis
- **Devices active cutoff** — Changed 7-day active device cutoff from bare date string to full ISO timestamp for precise comparison against `last_seen`

## v1.8.0

### Features

- **Recent page overhaul** — Replaced simple list with half-hour granularity stacked bar chart (`RecentBarChart`) and expandable per-day detail table with model breakdown; changed nav icon to Clock
- **Admin Storage page** — New admin page showing per-user D1 database usage with record counts, date ranges, team count, and device count; sortable columns
- **D1 index optimization** — Migration to add targeted indexes and drop redundant ones based on query analysis (doc 22)
- **Sessions API improvements** — Separate summary query for accurate totals independent of row LIMIT; protective LIMIT 5000 on list query (later reverted in favor of summary-only approach)
- **Device management** — Show alias-only devices and allow deleting zero-record devices

### Fixes

- **Date range off-by-one** — Bare-date `to` params in usage, sessions, and by-device APIs now correctly include the entire `to` date (was excluding it because `new Date("2026-03-13")` resolves to midnight UTC)
- **Timezone double-shift** — `toLocalDateStr()` no longer applies timezone offset to bare date strings from day-granularity queries (was shifting to wrong day)
- **Leaderboard spacing** — Increased ranking item spacing from 8px to 12px; added `display:block` to Link wrapper for proper `space-y` gap
- **Storage table alignment** — Sort header buttons aligned to match right-aligned cell values
- **Sessions layout** — Equalized working/peak hours column width; show 5 peak slots
- **Windows compatibility** — Use `where.exe` instead of `which` for pew binary resolution on Windows

### Infrastructure

- **Leaderboard caching** — HTTP cache headers on leaderboard API (60s TTL)
- **Documentation** — D1 query optimization analysis (doc 22) with 7 slow-query recommendations

## v1.7.1

### Fixes

- **Timezone: daily aggregation** — Apply timezone offset to 7 daily aggregation functions (`toDailyPoints`, `toDailyCostPoints`, `toDailyCacheRates`, `groupByDate`, `toSourceTrendPoints`, `toDominantSourceTimeline`, `toModelEvolutionPoints`) with shared `toLocalDateStr()` helper
- **Timezone: current month tokens** — Apply timezone offset to `computeCurrentMonthTokens` month boundary filtering
- **Timezone: east-of-UTC date range** — Pad `periodToDateRange` `from`-boundary for east-of-UTC timezones to prevent missing edge-day data
- **Timezone: working hours label** — Remove stale "UTC" label from working hours heatmap (data is already local)
- **Timezone: month-over-month growth** — Apply timezone offset to `computeMoMGrowth` month assignment (was using UTC year/month)
- **Timezone: session daily stats** — Apply timezone offset to `toMessageDailyStats` day bucketing

### Infrastructure

- **Timezone helper** — Centralized `toLocalDateStr(hourStart, tzOffset)` utility in `usage-helpers.ts` for consistent UTC→local date conversion
- **Test suite** — 26 new timezone-aware tests across 6 test files

## v1.7.0

### Features

- **`pew update` command** — Self-update via `npm install -g @nocoo/pew@latest` with version comparison and restart guidance
- **`pew reset` command** — Clear all sync/upload state files for a clean full rescan
- **Version gate** — Server rejects uploads from CLI versions below `MIN_CLIENT_VERSION` (1.6.0) via `X-Pew-Client-Version` header
- **Atomic queue overwrite** — `BaseQueue.overwrite()` method for crash-safe full-scan writes (write-tmp-rename pattern)

### Fixes

- **Token inflation on inode change** — Full rescan now triggered when file inode changes (e.g. log rotation), preventing SUM-on-overwrite double-counting
- **Token inflation on no-op sync** — No-op sync no longer re-marks already-uploaded records as pending
- **Token inflation on file cursor loss** — `knownFilePaths` tracking distinguishes "new file" from "cursor entry lost", triggering full rescan on the latter
- **Token inflation on SQLite cursor loss** — `knownDbSources` tracking detects OpenCode SQLite cursor loss and triggers full rescan
- **Cursor backfill edge case** — `knownDbSources` backfill triggers full rescan when SQLite cursor is already lost (not silently initialized to empty)
- **Shared device ID** — `deviceId` migrated from per-env config to shared `~/.config/pew/device.json` (dev/prod use same device ID)
- **Reset command cleanup** — Removed unused `--dev` argument from reset command
- **Full-scan/incremental dual-branch** — Queue uses full-scan (overwrite) vs incremental (append) branches to prevent SUM inflation from replayed data

### Docs

- **Token inflation audit** — `docs/19-token-inflation-audit.md` with root cause analysis, fix plan, and implementation details
- **E2E validation record** — `docs/20-e2e-validation-record.md` documenting full pipeline verification against live D1
- **Session queue growth analysis** — `docs/21-session-queue-growth.md` analyzing unbounded append-only queue growth

### Infrastructure

- **E2E verified** — Token pipeline (5 sources × 6 fields = 30 values) and session pipeline (4 sources × 5 fields = 20 values) exact match between local and D1, idempotent across 4 syncs
- **Test suite** — 115 test files, 1862 tests passing

## v1.5.1

### Fixes

- **ESM/require SQLite bug** — Fixed `pew sync` failing to open OpenCode's SQLite database when running under Node.js ESM context; `require()` is undefined in ESM modules, causing silent fallback to null

### Refactoring

- **Zero native deps** — Replaced `better-sqlite3` with `node:sqlite` (Node.js >= 22.5) for SQLite access, eliminating ~20 transitive native dependencies and the `prebuild-install` deprecation warning during `npm install -g @nocoo/pew`
- **Engine requirement** — Added `"engines": { "node": ">=22.5.0" }` to CLI package

## v1.5.0

### Features

- **By Device analytics** — New "By Device" page with device usage aggregation, trend charts, and share charts; GET `/api/usage/by-device` endpoint
- **Devices management** — Manage page for device aliases with inline editing, relative time display, and per-device stats; GET/PUT `/api/devices` endpoint
- **Device chart components** — Device trend chart and device share chart with zero-fill and largest-remainder rounding
- **Daily messages** — Renamed User/Assistant labels to Human/Agent across daily message views
- **ESLint L2 pipeline** — ESLint 10 with typescript-eslint strict, React hooks, and Next.js plugins integrated into lint and pre-commit hooks
- **lint-staged** — Incremental ESLint on staged files via lint-staged for faster pre-commit feedback

### Fixes

- **Dockerfile build** — Added `--ignore-scripts` to `bun install` to skip `better-sqlite3` native compilation in Bun Docker image
- **DeviceTrendPoint unused import** — Removed unused type import that broke Next.js production build
- **React purity** — Suppressed `react-hooks/purity` for intentional `Date.now()` in relative time display
- **Coverage enforcement** — Pre-commit hook now runs `test:coverage` instead of `test` to enforce 90% threshold
- **Coverage exclusions** — Excluded UI hooks, auth config, R2 client, and proxy from UT coverage (covered by E2E)
- **Node.js SQLite** — Restored try/catch guard for native SQLite import with updated warning messages
- **Device pricing** — Use merged DB pricing overrides for by-device estimated cost
- **Device trend zero-fill** — Zero-fill missing devices in trend and share chart helpers

### Refactoring

- **Git hooks restructured** — pre-commit runs UT only (fast); pre-push runs UT + lint + E2E (full gate to catch remote merge issues)
- **Unified UI components** — Shared FilterDropdown component, unified agent pill colors across By Model and Projects pages, unified season/leaderboard page styles
- **Invite codes** — Status filter and copy-available button on invite codes page

### Infrastructure

- **D1 migration** — `device_aliases` table for per-device custom names
- **Husky v9** — Migrated from legacy `.husky/_` to modern v9 hook format
- **Test suite** — 113 test files, 1817 tests passing, 95%+ coverage
- **README** — Added Testing & Git Hooks documentation section

## v1.4.0

### Features

- **Privacy policy page** — New `/privacy` page with Privacy icon (ShieldCheck) linked from landing, leaderboard, and dashboard
- **Enhanced project stats** — Projects API now returns `total_messages`, `total_duration`, and `models` arrays; responsive columns on projects table
- **hashProjectRef** — SHA-256 truncated hash utility applied to all parsers for consistent 16-char hex project references
- **formatDuration helper** — Human-readable duration formatting for session/project display

### Fixes

- **CLI no-subcommand usage** — Running `pew` without a subcommand now shows usage instead of citty's "No command specified" error

### UI

- **Unified public page styling** — Privacy ShieldCheck icon and `© {year} pew.md · Privacy` footer consistent across landing, leaderboard, and dashboard header

### Infrastructure

- **D1 migration 008** — Null out legacy unhashed `project_ref` values; re-sync repopulates with valid 16-char hex hashes

## v1.3.0

### Features

- **VS Code Copilot support** — Full end-to-end integration as the 6th supported AI tool: CRDT JSONL parser, multi-directory file discovery, token driver, session driver, CLI sync/notify/status wiring, and dashboard source enumerations
- **Team owner controls** — Member list view, kick members, rename team, leave guard for owners
- **Team logo upload** — R2-backed logo upload with unique keys, compensating R2 delete on DB failure, cache busting, and error state reset

### Fixes

- **Worker ON CONFLICT mismatch** — Redeployed Worker after migration 006 added `device_id` to UNIQUE constraint (was causing all token ingests to silently fail with 500)

### Infrastructure

- **npm keywords** — Added `openclaw`, `copilot`, `vscode-copilot` for discoverability
- **Documentation** — All tool lists updated to reflect 6 supported AI tools across CLAUDE.md, docs, and test assertions
- **Retrospective** — Documented Worker deploy-after-migration lesson in CLAUDE.md

## v1.2.0

### Features

- **Projects page** — Two-layer project model (projects + aliases) with session-based project stats, project breakdown chart, and project filter on sessions page
- **Multi-device sync** — Added `device_id` column to usage records for per-device deduplication
- **Team member limit** — `app_settings` table with configurable `max_team_members` (default 5)

### Fixes

- **Team join race condition** — Atomic INSERT...SELECT prevents duplicate team memberships
- **Project alias deduplication** — PATCH projects deduplicates `add_aliases` to prevent UNIQUE constraint errors
- **Project rollback safety** — Rollback logic in projects API prevents partial updates; pre-existing aliases preserved during rollback
- **Admin settings validation** — `max_team_members` validated as positive integer
- **UI polish** — Unified lowercase "pew" brand with handwriting font, leaderboard z-index and font sizing fixes

### Infrastructure

- **D1 migration 006** — `device_id TEXT NOT NULL DEFAULT 'default'` on `usage_records` with updated UNIQUE constraint (5 columns)
- **Squashed schema sync** — `001-init.sql` updated with projects, device index, and renumbered migrations

## v1.1.1

### Fixes

- **Landing install command** — Changed from `bun add -g` to `npm install -g` for broader compatibility (CLI is pure Node.js, no Bun dependency required)
- **CLI login redirect** — Use `x-forwarded-host`/`x-forwarded-proto` headers for public origin instead of container-internal `request.url` (`0.0.0.0:8080` → `pew.md`)

### Infrastructure

- **D1 database ID** — Fixed Railway env var pointing to deleted D1 database
- **Retrospective** — Documented `request.url` internal hostname pitfall in CLAUDE.md

## v1.1.0

### Features

- **Public leaderboard overhaul** — Leaderboard moved out of dashboard layout into standalone public page with landing-page-style design (logo, GitHub link, theme toggle, fade-up animations)
- **Privacy toggle** — `is_public` column on users table; settings page toggle controls leaderboard visibility; public profiles gated by opt-in
- **Admin leaderboard mode** — Admin users see all users regardless of `is_public` status via scope dropdown (Global / Teams / All Users)
- **Sidebar external links** — Navigation items support `external?: boolean` flag, rendering as `<a target="_blank">` with ArrowUpRight icon
- **Leaderboard UI polish** — Period tabs (This Week / This Month / All Time), scope dropdown with Lucide icons (Globe / Users / ShieldCheck), check-style ruling on rows, handwriting font (`text-3xl`) for token numbers with full comma formatting

### Fixes

- **Login card clipping** — Auto-height fix prevents footer from clipping the login button
- **Admin fallback** — Admin bare endpoint returns `is_public: false` instead of `null`
- **Migration backfill** — Settings and leaderboard fallback for existing users without `is_public`
- **Smooth dashboard resize** — Dashboard resize and sidebar logo rendering improvements
- **Handwriting vertical alignment** — `leading-none` on `text-3xl` token numbers fixes baseline shift
- **Leaderboard skeleton flash** — `use-leaderboard` hook keeps stale data visible during refetch (`refreshing` state)

### Refactoring

- **Leaderboard layout** — Extracted from dashboard into `app/leaderboard/page.tsx` as standalone route
- **Default leaderboard limit** — Changed from 50 to 10

### Infrastructure

- **D1 migration** — `005-is-public.sql` adds `is_public INTEGER NOT NULL DEFAULT 0` to users table
- **Squashed schema** — `001-init.sql` updated with `is_public` column
- **Test suite** — 1545 tests passing, proxy tests updated for `/leaderboard`, L1 tests for `is_public` settings and admin leaderboard

## v1.0.0

### Features

- **Achievement badge system** — 6 gamified badges (On Fire, Big Day, Power User, Big Spender, Veteran, Cache Master) with bronze/silver/gold/diamond tiers, progress rings, and pill card UI on the dashboard
- **Dashboard segments** — Dashboard restructured into 4 named sections (Achievements, Overview, Trends, Insights) with `DashboardSegment` dividers for clear visual hierarchy
- **Budget tracking** — Full budget lifecycle: set monthly token budgets via dialog, progress bar with threshold alerts, budget status API (GET/PUT/DELETE), and Clear Budget button
- **Time analysis** — Streak tracker (local timezone), peak hours detection, weekday vs weekend comparison chart with dual Y-axes, month-over-month growth metrics
- **Cost analytics** — Cost trend chart, cache savings estimation, monthly cost forecast, cost-per-token breakdown, and forecast stat card on dashboard
- **Cache & I/O visualization** — Cache rate chart showing daily hit rates, I/O ratio donut chart for input/output token balance
- **Tool comparison** — Source trend chart (agent usage over time), model evolution chart (model adoption timeline) on Models page
- **Landing page redesign** — Single-viewport layout with motion animations, streamlined CTA hierarchy, usage steps, theme toggle, and 512px logo

### Refactoring

- **Dashboard layout** — Two-column chart layout (trends left, donut/ratio right) with By Agent chart flex-stretching to fill container height; side-by-side bottom row (heatmap + weekday/weekend)
- **Stat card grid** — Consolidated into clean 4+4 (lg) or 4+2 (md) responsive grid layout
- **Achievement UI** — Redesigned from vertical cards to horizontal pill cards with tier-colored icons and compact progress rings; replaced InsightCards and StreakBadge
- **Apps → Agents** — Renamed "By App" to "By Agent" across navigation, routes, and UI labels
- **Landing page** — Stripped card grid, condensed feature descriptions, rebranded slogan to "show your tokens"

### Fixes

- **Budget scope** — Budget status now uses current-month tokens instead of period-scoped total
- **Streak timezone** — Streak "today" comparison uses local timezone instead of UTC
- **Weekday/weekend scale** — Added separate cost Y-axis for proper dual-axis scaling
- **Login page encoding** — Added `<meta charset="utf-8">` and replaced em dash with hyphen to fix character display
- **Proxy matcher** — Leaderboard filter dropdown uses Lucide ChevronDown with proper padding

### Infrastructure

- **Database rename** — Renamed `zebra-db` to `pew-db` with new APAC-region D1 instance
- **Migration squash** — Consolidated 5 migration files into single `001-init.sql` (9 tables, 8 indexes)
- **Test suite** — 50+ test files, 1508 tests passing, 90% coverage thresholds enforced

## v0.6.2

### Features

- **Notifier automation** — Added installable notifier drivers for Claude Code, Gemini CLI, OpenCode, OpenClaw, and Codex, plus shared `notify.cjs`, coordinated `pew notify`, `pew init`, and `pew uninstall`
- **Notifier lifecycle visibility** — `pew status` now reports installed / not-installed / error notifier state per source

### Fixes

- **Coordinator runtime fallback** — `pew notify` now degrades safely when Bun runtime file handles do not expose `lock()`, avoiding crash-on-notify under Bun
- **OpenClaw trigger control** — Generated OpenClaw plugin now includes a 15s trigger throttle and better config/CLI error handling
- **Dry-run and uninstall safety** — `pew init --dry-run` no longer creates directories, and `pew uninstall` only removes generated `notify.cjs` files that match the pew marker

## v0.6.1

### Fixes

- **Version display** — CLI help text now correctly shows v0.6.1 (v0.6.0 was published with stale build artifacts showing v0.5.0)

## v0.6.0

### Features

- **Shared validation layer** — `@pew/core` upgraded from pure types to runtime package with shared constants (`SOURCES`, `MAX_INGEST_BATCH_SIZE`, `MAX_STRING_LENGTH`) and validation functions (`validateIngestRecord`, `validateSessionIngestRecord`) used by both Next.js API routes and Cloudflare Worker for defense-in-depth
- **Generic upload engine** — `createUploadEngine<T>()` factory with configurable preprocessing, retry, batching, and progress callbacks; eliminates duplicate upload logic between token and session pipelines

### Fixes

- **ISO date validation** — Added `$` anchor and semantic `Date.parse()` check; previously accepted trailing garbage like `2026-01-01T00:00:00Zfoo` and impossible timestamps like `9999-99-99T99:99:99`
- **Integer enforcement** — Token and message count fields now reject floats (e.g. `1.5` tokens)
- **String length limits** — Model, session_key, and other string fields capped at 1024 chars to prevent abuse
- **Byte offset queue reads** — `BaseQueue.readFromOffset()` uses `Buffer.subarray()` instead of `String.slice()`, fixing incorrect cursor advancement on non-ASCII content (e.g. CJK model names)
- **Corrupted JSONL handling** — Per-line `JSON.parse` error handling in queue reads; a single malformed line no longer blocks all subsequent uploads
- **429 double-sleep** — Rate-limit retry no longer sleeps twice (Retry-After sleep + exponential backoff); `sleptFor429` flag skips redundant backoff
- **Worker validation parity** — Worker now validates source enum, ISO date format, non-negative integers, and string lengths (previously accepted any values)

### Refactoring

- `createIngestHandler<T>()` factory reduces two Next.js ingest routes from 169+210 lines to 17+31 lines
- `BaseQueue<T>` generic class reduces two queue implementations from 84+77 lines to 13+13 lines
- Token upload (282→90 lines) and session upload (278→85 lines) rewritten as thin wrappers around upload engine
- Worker rewritten from 302 to 207 lines using `@pew/core` validators

### Infrastructure

- `@pew/core` now has runtime exports (constants + validation), remains zero external dependencies
- Test suite: 50 test files, 725 tests passing (+95 tests, +4 files vs v0.5.0)

## v0.5.0

### Features

- **Codex CLI support** — Full token and session parsing for OpenAI Codex CLI (`~/.codex/sessions/`); cumulative diff strategy with counter-reset detection, SHA-256 hashed projectRef for privacy, incremental byte-offset cursors, and `$CODEX_HOME` env var support
- **Session statistics** — End-to-end session tracking pipeline: per-tool collectors (Claude, Gemini, OpenCode, OpenClaw, Codex), session-sync orchestrator, session-upload with queue, `POST /api/ingest/sessions` and `GET /api/sessions` API routes, Sessions dashboard page with overview cards, activity heatmap, and message chart
- **OpenCode SQLite sync** — Enabled by default (feature flag removed); reads token usage directly from OpenCode's SQLite database for higher fidelity data

### Fixes

- **Status source classification** — Refactored `classifySource()` from substring matching to prefix matching using resolved source directories, correctly handling `$CODEX_HOME` and other env var overrides
- **Codex privacy** — Hash `cwd` path with SHA-256 (first 12 chars) for projectRef to prevent absolute path leakage in uploads
- **OpenCode SQLite dedup** — Watermark boundary dedup and silent skip for warnings during SQLite incremental reads

### Infrastructure

- Codex added to web validation, display labels (`SOURCE_LABELS`), and pricing defaults (`$2/$8/$0.50 per MTok`)
- D1 schema migration for `session_records` table
- Worker extended with session ingest handler and path routing
- Test suite: 46 test files, 630 tests passing

## v0.4.0

### Fixes

- **Token accounting** — Include `cached_input_tokens` in `total_tokens` computation; previously only summed `input + output + reasoning`, now correctly sums `input + cached + output + reasoning`

### Docs

- **Token accounting spec** — Added `docs/05-token-accounting.md` documenting per-source token field mappings, formulas, and billing semantics
- **Read-only constraint** — Codified raw data read-only rule in `CLAUDE.md` (never modify `~/.claude/`, `~/.gemini/`, etc.)

### Chores

- Added `sync` and `sync:prod` shortcut scripts to root `package.json`

## v0.3.0

### Features

- **Sidebar overhaul** — 3 collapsible NavGroups (Overview, Analytics, Account) using Radix Collapsible + CSS Grid animation; collapsed mode flattens to icon-only tooltipped buttons
- **Dashboard period selector** — "All Time / This Month / This Week" pill selector with dynamic stat cards and charts
- **Daily Usage page** — Usage trend chart, source + model filter dropdowns, monthly pagination with prev/next buttons
- **By Model page** — Added ModelBreakdownChart (horizontal stacked bar) above the detail table
- **`useUsageData` hook** — Now supports explicit `from`/`to` date params for flexible date range queries
- **D1 schema** — Added `nickname` column to `users`, created `teams` and `team_members` tables for upcoming team features

### Refactoring

- Renamed "Daily Details" → "Daily Usage" across sidebar and route labels
- Removed ModelBreakdownChart from dashboard (moved to dedicated By Model page)
- Sidebar rewritten from flat nav list to data-driven `NavGroup[]` architecture

### Infrastructure

- Test suite: 32 test files, 403 tests passing

## v0.2.0

### Breaking Changes

- **Project rename** — Renamed from "zebra" to "pew" across all packages, types, config paths, API key prefixes (`zk_` → `pk_`), and domains
- **CLI package** — Now published as `@nocoo/pew` (was `@nocoo/zebra`)
- **Config directory** — Moved from `~/.config/zebra/` to `~/.config/pew/`

### Features

- **Worker ingest** — Cloudflare Worker with native D1 bindings replaces REST API, reducing 60 sequential HTTP calls to a single batched request
- **CLI pre-aggregation** — Idempotent upload pipeline with multi-row INSERT and chunked batches (20 rows / 180 params)
- **429 retry** — CLI retries on rate limit with `Retry-After` header support
- **Dev mode** — `--dev` flag with separate `config.dev.json`, `DEFAULT_HOST`/`DEV_HOST` constants, and `resolveHost` helper
- **Sync improvements** — Files scanned per source in summary, directory-level mtime skip for OpenCode, batch size tuned to 50 for D1 Free plan limits
- **Logo assets** — Asset pipeline (`scripts/resize-logos.py`), file-based metadata icons, OpenGraph images in layout

### Fixes

- Exclude API routes from proxy matcher to allow Bearer token auth
- Pass env vars as Docker build args for Next.js page data collection
- Chunk ingest into 20-row batches to avoid D1 999-param limit
- Skip TLS verification in dev mode for mkcert certs

### Refactoring

- Remove standalone `upload` and `init` commands (merged into `sync`)
- Extract testable pure functions from `auth.ts` and `proxy.ts`
- Replace `--api` string flag with `--dev` boolean

### Infrastructure

- Cloudflare Worker workspace (`packages/worker`) with wrangler config
- Dockerfile for Railway deployment with Bun workspaces
- Test suite expanded: 32 test files, 400 tests passing

## v0.1.1

### Features

- **Dashboard** — Overview with stat cards, usage trend chart, source donut, model breakdown bar chart, and GitHub-style activity heatmap
- **Cost estimation** — Static pricing table with cache savings calculation
- **Public profiles** — `/u/:slug` pages with SEO metadata and full usage widgets
- **Leaderboard** — Public ranking by total tokens with week/month/all periods
- **CLI upload** — Auto-upload on sync with batch retry and offset tracking
- **CLI login** — Browser-based OAuth flow with API key storage

### Fixes

- Fix Google OAuth redirect using `localhost` instead of reverse proxy domain — added `trustHost: true` and secure cookie config
- Fix D1 batch sending array to REST API (no batch endpoint) — send individual queries in loop
- Add `pew.dev.hexly.ai` to `allowedDevOrigins`

### Infrastructure

- Auth.js v5 with Google OAuth, JWT strategy, and D1 adapter
- Cloudflare D1 HTTP API client
- Basalt design system foundation (3-tier luminance, chart colors, shadcn/ui primitives)
- Four-layer test architecture: 25 test files, 256 tests passing
- L3 API E2E tests for ingest, usage, and CLI auth endpoints

## v0.1.0

Initial development — monorepo skeleton, core types, CLI parsers (Claude Code, Gemini CLI, OpenCode, OpenClaw), SaaS backend with D1 storage.
