import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  cacheDir: "node_modules/.cache/vitest",
  resolve: {
    alias: {
      "@": resolve(__dirname, "packages/web/src"),
      "@pew/core": resolve(__dirname, "packages/core/src/index.ts"),
    },
  },
  test: {
    globals: true,
    pool: "threads",
    isolate: true,
    // Hang detectors, not performance budgets: the CI unit lane runs the
    // whole suite beside everything else (the pre-commit hook is the static
    // gate only), and the vitest defaults (5s/10s) failed real child-process
    // cases that complete in well over five seconds even unloaded. A
    // genuinely wedged test still fails; a slow one no longer does.
    // Individual tests may still override.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // A worker killed mid-test must be replaced, not silently drop its file.
    teardownTimeout: 60_000,
    include: [
      "packages/*/src/**/*.test.{ts,tsx}",
      "scripts/**/*.test.{ts,tsx}",
      "deploy/**/*.test.ts",
    ],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.next/**",
      "**/__tests__/e2e/**",
      "**/e2e/**",
      // Real-runner integrations: these spawn scripts/run-e2e.ts as a real
      // child (one boots a full `next dev`) and measured 99–305 s alone on
      // an idle machine — they dominated the whole L1 lane. They keep
      // running in CI through their own job (bun run test:runner-integration,
      // vitest.runner.config.ts), not by being skipped.
      "scripts/__tests__/e2e-runner-integration.test.ts",
    ],
    coverage: {
      provider: "v8",
      // experimentalAstAwareRemapping reduces variance and slightly improves
      // wall-clock by avoiding the legacy source-map-based remap path.
      experimentalAstAwareRemapping: true,
      reporter: ["text", "html", "json-summary"],
      // deploy/selfhost/**/*.ts is part of the threshold. Until round 71 it
      // sat outside it (77.6 / 69.9 / 75.9 / 77.8, round 70 measurement);
      // the gap was closed with main()-level tests for verify-migrations and
      // reset-password plus adapter/edge-case batteries. The five
      // module-load entry points are exempted by explicit path below.
      include: ["packages/*/src/**/*.ts", "deploy/selfhost/**/*.ts"],
      exclude: [
        "**/*.test.ts",
        "**/*.test.tsx",
        "**/*.d.ts",
        "**/__tests__/**",
        "**/__test-helpers__/**",
        // Barrel-only entry points: pure `export * from` re-exports with no
        // runtime logic.
        "packages/core/src/index.ts",
        "packages/cli/src/index.ts",
        // The CLI wire-up — command registration and main() assembly, not a
        // barrel. It is exercised by cli.test.ts / cli-entry.test.ts but not
        // counted here; the command implementations themselves stay in
        // coverage. Listed explicitly (a `**/cli.ts` glob used to match this
        // 1000+-line file under a comment claiming it was a re-export).
        "packages/cli/src/cli.ts",
        "packages/cli/src/bin.ts",
        // Pure type-definition files, listed explicitly so a runtime
        // constant in some future types.ts is not silently exempted:
        // packages/core/src/types.ts stays IN coverage because it exports
        // ACCOUNTING_SCHEMA_VERSION.
        // ---------------------------------------------------------------------------
        // deploy/selfhost service entry points — the module itself wires
        // process.env into the adapters and starts a server/process on import
        // (same class as packages/cli/src/cli.ts and bin.ts above). They are
        // exercised by the compose flow (migrate, health checks, upgrade.sh)
        // rather than unit tests; the handlers and adapters they assemble stay
        // in coverage.
        // ---------------------------------------------------------------------------
        "deploy/selfhost/server-ingest.ts",
        "deploy/selfhost/server-read.ts",
        "deploy/selfhost/server-scheduler.ts",
        "deploy/selfhost/server-d1-http.ts",
        "deploy/selfhost/migrate-cli.ts",
        "packages/cli/src/drivers/types.ts",
        "packages/worker-read/src/sync/types.ts",
        // Pure type-definition siblings extracted from large RPC handler files
        // (e.g. users-types.ts). They contain only `interface`
        // and `type` declarations — no runtime code — and show as 0% in the
        // coverage report, polluting the per-file view.
        "**/*-types.ts",
        // bun:sqlite adapter — untestable in vitest (Node runtime).
        // All logic is exercised through DI in sync.test.ts / session-sync.test.ts.
        "**/opencode-sqlite-db.ts",
        "**/hermes-sqlite-db.ts",
        // ---------------------------------------------------------------------------
        // Platform-specific path resolution — contains process.platform branches
        // that cannot all be covered in a single test run. The logic is trivial
        // (join paths based on OS) and verified by E2E tests on each platform.
        // ---------------------------------------------------------------------------
        "**/cli/src/utils/paths.ts",
        // ---------------------------------------------------------------------------
        // CLI command entry points — these orchestrate system calls (child_process,
        // file system operations, network requests) that are difficult to fully
        // branch-cover in unit tests. Core logic is extracted into testable modules.
        // Only init/update/notify are excluded here; they are covered by focused
        // unit tests (init-command.test.ts, update.test.ts, notify-command*.test.ts).
        // The sync/status/reset entry points stay in the coverage set and are also
        // exercised end to end by the CLI E2E CI job.
        // ---------------------------------------------------------------------------
        "**/cli/src/commands/init.ts",
        "**/cli/src/commands/update.ts",
        "**/cli/src/commands/notify.ts",
        // NextAuth catch-all route — pure re-export, no custom logic.
        "**/\\[...nextauth\\]/route.ts",
        // ---------------------------------------------------------------------------
        // TSX files — UI components, pages, and layouts.
        //
        // All business logic from tsx files has been extracted into testable
        // lib/*.ts modules (cost-helpers, date-helpers, usage-helpers, etc.).
        // The remaining tsx files are purely presentational React components
        // (JSX layout, Recharts wrappers, shadcn/ui primitives, page shells)
        // that belong in E2E / visual regression tests, not unit tests.
        // ---------------------------------------------------------------------------
        "**/*.tsx",
        // ---------------------------------------------------------------------------
        // React hooks — client-side data-fetching / state hooks ("use client").
        //
        // These hooks (use-budget, use-leaderboard, etc.) wrap
        // fetch calls with React state management (useState/useEffect/useCallback).
        // They have zero extractable business logic and belong in L4 BDD E2E
        // tests via Playwright, not L1 unit tests.
        // ---------------------------------------------------------------------------
        "**/hooks/use-*.ts",
        // ---------------------------------------------------------------------------
        // NextAuth config — framework-level auth setup with Google OAuth,
        // JWT callbacks, and D1 adapter. The testable helpers (jwtCallback,
        // sessionCallback, shouldUseSecureCookies) are already tested in
        // auth.test.ts; the remaining untested code is NextAuth(() => config)
        // initialization which requires the full Next.js runtime.
        // ---------------------------------------------------------------------------
        "**/web/src/auth.ts",
        // ---------------------------------------------------------------------------
        // Cloudflare R2 client — S3-compatible object storage for team logos.
        // Requires real AWS credentials and R2 endpoint; untestable in unit
        // tests without mocking the entire S3 SDK. Covered by L3 API E2E.
        // ---------------------------------------------------------------------------
        "**/lib/r2.ts",
        // ---------------------------------------------------------------------------
        // Next.js proxy (middleware replacement) — request-time auth routing.
        // Requires Next.js server runtime and NextAuth session resolution.
        // Core logic (URL matching, redirect building) tested in proxy.test.ts;
        // remaining uncovered lines are the NextAuth integration path.
        // ---------------------------------------------------------------------------
        "**/web/src/proxy.ts",
        // ---------------------------------------------------------------------------
        // RPC types — pure TypeScript type definitions with no runtime code.
        // Shared between worker-read and web packages for type-safe RPC calls.
        // ---------------------------------------------------------------------------
        "**/lib/rpc-types.ts",
        // ---------------------------------------------------------------------------
        // DbWorker RPC adapter — thin HTTP client calling worker-read /api/rpc.
        // Requires real Worker runtime to test; covered by L2 API E2E tests.
        // All business logic is in the Worker handlers (tested in workers/).
        // ---------------------------------------------------------------------------
        "**/lib/db-worker.ts",
      ],
      thresholds: {
        statements: 95,
        branches: 95,
        functions: 95,
        lines: 95,
      },
    },
  },
});
