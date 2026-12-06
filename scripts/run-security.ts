#!/usr/bin/env bun
/**
 * G2 Security Gate
 * 1. osv-scanner: dependency CVE scan (bun.lock)
 * 2. gitleaks: secret leak scan (unpushed commits)
 *
 * Single source of truth — called by both `bun run test:security`
 * and `.husky/pre-push`.
 *
 * Default: tool missing → hard failure with install instructions.
 * Set PEW_G2_SOFT=1 for soft-degrade mode (warn and skip).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveGitInfoDir } from "./git-admin-dir";
import { parsePushRefs, rangesFromPushRefs } from "./lib/push-refs";

const softMode = process.env.PEW_G2_SOFT === "1";
const noCache = process.env.PEW_G2_NO_CACHE === "1";

// Cache successful osv-scanner runs keyed by bun.lock hash + tool version.
// Stored under the git admin dir's `info` (gitignored by default). Skips
// network on no-op pushes. Resolved through the worktree pointer: in a linked
// worktree `.git` is a file, and `<repo>/.git/info` cannot be created, which
// silently lost the cache (writeCache is best-effort).
//
// The lock hash alone is not a safe key: advisories get disclosed against
// versions that are already locked, so an unchanged bun.lock can turn from
// clean to vulnerable without the hash moving. Entries therefore also expire,
// and a stale entry forces a fresh scan.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = resolveGitInfoDir(REPO_ROOT);
// PEW_G2_CACHE_FILE lets the gate's own test run against a scratch cache
// instead of the developer's real one.
const CACHE_FILE = process.env.PEW_G2_CACHE_FILE ?? resolve(CACHE_DIR, "g2-cache.json");
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface G2Cache {
  osvLockHash?: string;
  osvToolVersion?: string;
  osvCheckedAt?: number;
}

function readCache(): G2Cache {
  try {
    return JSON.parse(readFileSync(CACHE_FILE, "utf-8"));
  } catch {
    return {};
  }
}

function writeCache(c: G2Cache): void {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify(c));
  } catch {
    // Best-effort; cache failures should never break the scan.
  }
}

function hashFile(p: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(p)).digest("hex");
  } catch {
    return null;
  }
}

function toolVersion(tool: string): string {
  const r = spawnSync(tool, ["--version"], { encoding: "utf-8" });
  return (r.stdout || r.stderr || "").trim();
}

interface ToolSpec {
  name: string;
  install: string;
}

const TOOLS: Record<string, ToolSpec> = {
  "osv-scanner": {
    name: "osv-scanner",
    install: [
      "  brew install osv-scanner                                              # macOS",
      "  go install github.com/google/osv-scanner/v2/cmd/osv-scanner@latest   # Go",
      "  https://google.github.io/osv-scanner/installation/",
    ].join("\n"),
  },
  gitleaks: {
    name: "gitleaks",
    install: [
      "  brew install gitleaks                                                 # macOS",
      "  go install github.com/gitleaks/gitleaks/v8@latest                     # Go",
      "  https://github.com/gitleaks/gitleaks#installing",
    ].join("\n"),
  },
};

function hasCommand(name: string): boolean {
  // Probing the tool itself works on every platform. `command -v` needs a
  // POSIX shell — on Windows cmd/pwsh there is no `command`, so both
  // scanners read as missing and the gate failed closed on every push.
  const r = spawnSync(name, ["--version"], { stdio: "ignore", timeout: 10_000, cwd: REPO_ROOT });
  return r.status === 0;
}

/** The ref git names for this branch upstream, or `origin/main`. */
function defaultBase(): string {
  const r = spawnSync(
    "git",
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    { encoding: "utf-8", cwd: REPO_ROOT },
  );
  return r.status === 0 ? r.stdout.trim() : "origin/main";
}

/**
 * What the secret scan must cover: exactly what this push publishes.
 * pre-push hands git's ref lines over in PEW_G2_PUSH_REFS; without them
 * (a direct `bun run test:security`) the scan covers `@{u}..HEAD` as before.
 */
function resolveScanRange(): string {
  const raw = process.env.PEW_G2_PUSH_REFS ?? "";
  const base = defaultBase();
  if (raw.trim() === "") return `${base}..HEAD`;
  const refs = parsePushRefs(raw);
  const ranges = rangesFromPushRefs(refs, base, (sha) =>
    spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: REPO_ROOT, stdio: "ignore" }).status === 0);
  // A push of only deletions publishes nothing to scan; keep the historical
  // range so the gate still reports a scan that ran.
  return ranges.length > 0 ? ranges.join(" ") : `${base}..HEAD`;
}

/** Returns true if tool is available, false if missing. Exits in hard mode. */
function requireTool(key: string): boolean {
  const tool = TOOLS[key];
  if (hasCommand(tool.name)) return true;

  if (softMode) {
    console.warn(`⚠️  ${tool.name} not installed, skipping (PEW_G2_SOFT=1)`);
    return false;
  }

  console.error(`❌ ${tool.name} is required but not installed.\n`);
  console.error(`Install ${tool.name} (v2+ required for bun.lock support):\n`);
  console.error(tool.install);
  console.error(
    `\nTo skip this check (not recommended), set PEW_G2_SOFT=1:\n  PEW_G2_SOFT=1 git push\n`,
  );
  return false;
}

let failed = false;
let hardMissing = false;

interface ScanJob {
  label: string;
  cmd: string;
  args: string[];
  successMsg: string;
  failMsg: string;
}

/** Scanners are network tools; without a bound a stalled lookup hangs the push. */
const SCAN_TIMEOUT_MS = Number(process.env.PEW_G2_SCAN_TIMEOUT_MS ?? 120_000) || 120_000;

function runJob(job: ScanJob): Promise<{ output: string; status: number }> {
  return new Promise((resolve) => {
    const child = spawn(job.cmd, job.args, { stdio: ["ignore", "pipe", "pipe"], cwd: REPO_ROOT });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, SCAN_TIMEOUT_MS);
    child.stdout?.on("data", (d) => (output += d.toString()));
    child.stderr?.on("data", (d) => (output += d.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ output: `${output}\n[${job.label} timed out after ${SCAN_TIMEOUT_MS}ms]`, status: 1 });
      } else {
        resolve({ output, status: code ?? 1 });
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ output: String(err), status: 1 });
    });
  });
}

const jobs: { job: ScanJob; promise: Promise<{ output: string; status: number }> }[] = [];

const cache = readCache();
const lockPath = resolve(REPO_ROOT, "bun.lock");
const lockHash = hashFile(lockPath);
const osvNow = Date.now();

// osv-scanner
const hasOsv = requireTool("osv-scanner");
if (hasOsv) {
  // Fail closed when the scan target is absent or not a real Bun lockfile:
  // osv-scanner's exit code for "no package sources found" has varied across
  // releases, and a silent pass here would report a dependency scan that
  // never looked at anything.
  let lockLooksReal = false;
  try {
    lockLooksReal = readFileSync(lockPath, "utf-8").includes("lockfileVersion");
  } catch {
    lockLooksReal = false;
  }
  if (!lockLooksReal) {
    console.error(`❌ osv-scanner: ${lockPath} is missing or not a Bun lockfile — cannot scan dependencies.`);
    process.exit(1);
  }
  const osvVer = toolVersion("osv-scanner");
  const cacheAge = osvNow - (cache.osvCheckedAt ?? 0);
  const cacheHit =
    !noCache &&
    lockHash !== null &&
    cache.osvLockHash === lockHash &&
    cache.osvToolVersion === osvVer &&
    cacheAge >= 0 &&
    cacheAge < CACHE_MAX_AGE_MS;

  if (cacheHit) {
const lockHashShort = lockHash ? lockHash.slice(0, 12) : "unknown";
    console.log(
      `⚡ osv-scanner: cached clean for bun.lock ${lockHashShort} (set PEW_G2_NO_CACHE=1 to force)`,
    );
  } else {
    if (lockHash !== null && cache.osvLockHash === lockHash && !cacheHit) {
      console.log("🔍 osv-scanner: cached result is older than 24h, rescanning...");
    }
    // The tracked config carries every deliberate ignore (each with an
    // expiry). CI scans with it; scanning without it here made the local gate
    // fail on advisories CI accepts, blocking pushes for no reason.
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const osvConfig = resolve(repoRoot, "osv-scanner.toml");
    const job: ScanJob = {
      label: "osv-scanner",
      cmd: "osv-scanner",
      args: existsSync(osvConfig)
        ? ["--lockfile=bun.lock", `--config=${osvConfig}`]
        : ["--lockfile=bun.lock"],
      successMsg: "✅ osv-scanner: clean",
      failMsg: "❌ osv-scanner found vulnerabilities.",
    };
    console.log("🔍 osv-scanner: scanning bun.lock...");
    jobs.push({ job, promise: runJob(job) });
  }
} else if (!softMode) {
  hardMissing = true;
}

// gitleaks
const hasGitleaks = requireTool("gitleaks");
if (hasGitleaks) {
  const range = resolveScanRange();
  console.log(`🔍 gitleaks: scanning commits ${range}...`);
  const gitleaksArgs = ["git", `--log-opts=${range}`];
  // Use repo-level .gitleaks.toml if it exists (allowlists test files)
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const configPath = resolve(repoRoot, ".gitleaks.toml");
  if (existsSync(configPath)) {
    gitleaksArgs.push("--config", configPath);
  }
  const job: ScanJob = {
    label: "gitleaks",
    cmd: "gitleaks",
    args: gitleaksArgs,
    successMsg: "✅ gitleaks: clean",
    failMsg: "❌ gitleaks found secrets in commits.",
  };
  jobs.push({ job, promise: runJob(job) });
} else if (!softMode) {
  hardMissing = true;
}

// Run osv-scanner and gitleaks in parallel; print results in deterministic order
const results = await Promise.all(jobs.map((j) => j.promise));
for (let i = 0; i < jobs.length; i++) {
  const { job } = jobs[i];
  const { output, status } = results[i];
  if (output.trim().length > 0) {
    process.stdout.write(output);
    if (!output.endsWith("\n")) process.stdout.write("\n");
  }
  if (status !== 0) {
    console.error(job.failMsg);
    failed = true;
  } else {
    console.log(job.successMsg);
    // Persist cache for osv-scanner success (only path that benefits from
    // caching). PEW_G2_NO_CACHE=1 ("force a fresh scan") must not then write
    // a fresh timestamp back — that would defeat the point of forcing.
    if (job.label === "osv-scanner" && lockHash !== null && !noCache) {
      writeCache({
        ...cache,
        osvLockHash: lockHash,
        osvToolVersion: toolVersion("osv-scanner"),
        osvCheckedAt: osvNow,
      });
    }
  }
}

if (hardMissing) {
  console.error("\n❌ G2 security gate FAILED: required tools missing.");
  process.exit(1);
}

if (failed) {
  console.error("\n❌ G2 security gate FAILED: vulnerabilities or secrets found.");
  process.exit(1);
}

console.log("\n✅ G2 security gate passed");
process.exit(0);
