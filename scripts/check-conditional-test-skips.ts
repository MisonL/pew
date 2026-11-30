#!/usr/bin/env bun
/**
 * Static guard against conditionally-disabled tests.
 *
 * Rationale: `it.skipIf(cond)` / `it.runIf(cond)` disable a test for some
 * environments and not others. When the condition is `process.env.CI`, the
 * test runs locally and vanishes in CI — or the reverse — so the two gates
 * measure different code. A real instance: three inode-change tests were
 * skipped under CI, which left `sync.ts`'s inode-replay branch uncovered
 * there, and CI failed the 95% branch floor at 94.9988% on a commit that
 * passed locally at 95.0200%. Nothing in the gate reported the skip.
 *
 * biome 2.5's `noSkippedTests` / `noFocusedTests` catch `.skip` and `.only`
 * but not the conditional forms — verified by probe, they pass clean. This
 * script closes that gap so the same divergence cannot come back unnoticed.
 *
 * Fix the underlying environment dependence instead of skipping: replace the
 * filesystem/timing assumption the test rests on, as the inode tests now do
 * by renaming a replacement over the live file.
 *
 * Extend ALLOWED_SITES with justified sites (each entry requires a reason).
 * Keys are `${repoRelPath}:${1-indexed-line}` — per-line, NOT per-file, so
 * a new conditional skip in the same file still triggers.
 */

import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { walkSourceFiles } from "./lib/source-walk";
import { scanSource, type Violation } from "./lib/conditional-test-skips";

const REPO_ROOT = join(import.meta.dir, "..");

// Whole-repo scan; pre-commit runs this gate with cwd set to a temp
// snapshot of the Git index (see .husky/pre-commit), so `import.meta.dir/..`
// is that snapshot.
const ROOTS = [REPO_ROOT];

const ALLOWED_SITES: Record<string, string> = {};

interface ReportedViolation extends Violation {
  path: string;
}

async function main(): Promise<void> {
  const violations: ReportedViolation[] = [];
  let scannedCount = 0;

  for await (const full of walkSourceFiles(REPO_ROOT, { match: /\.(tsx|ts|mts|cts)$/ })) {
    scannedCount++;
    const src = readFileSync(full, "utf-8");
    const repoRel = relative(REPO_ROOT, full);
    let found: Violation[];
    try {
      found = scanSource(full, src);
    } catch (err) {
      console.error(`✗ parse error ${repoRel}: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    for (const v of found) {
      if (`${repoRel}:${v.line}` in ALLOWED_SITES) continue;
      violations.push({ ...v, path: repoRel });
    }
  }

  if (scannedCount === 0) {
    console.error(
      `FATAL: scanned 0 files under ${ROOTS.join(", ")} — misconfigured?`,
    );
    process.exit(1);
  }

  if (violations.length === 0) {
    console.log(
      `✓ no conditional test skip found (${scannedCount} files scanned, ${Object.keys(ALLOWED_SITES).length} whitelisted)`,
    );
    process.exit(0);
  }

  console.error(
    `✗ conditional test skip forbidden (${violations.length} site${violations.length === 1 ? "" : "s"}):\n`,
  );
  for (const v of violations) {
    console.error(`  ${v.path}:${v.line}:${v.col}`);
    console.error(`    ${v.snippet}`);
  }
  console.error(
    "\n  skipIf/runIf make local and CI measure different code. Remove the",
  );
  console.error(
    "  environment dependence (filesystem assumption, dead PID, timing) so",
  );
  console.error("  the test runs everywhere.");
  console.error(
    "  If truly necessary, add a `" + "$" + "{repoRelPath}:$" + "{line}` entry to ALLOWED_SITES with a reason.",
  );
  process.exit(1);
}

void main();
