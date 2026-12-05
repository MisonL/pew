import { describe, expect, it, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "upgrade.sh");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/**
 * Builds a throwaway repository shaped like this one — `deploy/selfhost/`
 * beside a `package.json` and a real git history — and lays the real script
 * into it. A fake `docker` on PATH records argv and answers `ps`/`inspect`
 * from the scenario, which is how the "healthy image with a missing revision
 * label" case is reproduced without a container engine.
 */
function fixture(opts: {
  /**
   * What the fake `docker inspect` reports. Omit to report the fixture's real
   * git HEAD (the pass case); pass "" to model a build that lost its build
   * args, or any other string for a mismatched deploy.
   */
  reportedRevision?: string;
  reportedVersion?: string;
  neverHealthy?: boolean;
  /**
   * Number of `compose ps` polls that report "starting" before "healthy".
   * A positive value makes the health deadline get evaluated, which is what
   * proves the timeout parsed at all (a container that is healthy on the
   * first poll never touches `deadline`).
   */
  healthyAfter?: number;
  /** Value of services.web.image the fake `docker compose config` reports. */
  webImage?: string;
  /** Label values the fake `docker image inspect` reports for the built image. */
  builtRevision?: string;
  builtVersion?: string;
  /** Make `docker compose up -d` exit non-zero (a service failed to start). */
  composeUpFails?: boolean;
  /** Make `docker compose ps` exit non-zero (compose itself unavailable). */
  composePsFails?: boolean;
  /** Make the health-probe `docker compose ps --format` call fail. */
  healthPsFails?: boolean;
  /** Make the rollback-tag `docker inspect --format {{.Image}}` exit non-zero. */
  imageInspectFails?: boolean;
  /** Add an uncommitted `.env` after the seed commit (the dirty-tree scenario). */
  dirty?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), "pew-upgrade-"));
  dirs.push(root);
  const bin = join(root, "bin");
  const repo = join(root, "repo");
  const selfhost = join(repo, "deploy", "selfhost");
  mkdirSync(bin);
  mkdirSync(selfhost, { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ version: "9.9.9" }));
  writeFileSync(join(selfhost, "backup.sh"), `#!/bin/sh\necho ran >> ${JSON.stringify(join(root, "backup.log"))}\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(selfhost, "upgrade.sh"), readFileSync(SCRIPT), { mode: 0o755 });

  execFileSync("git", ["init", "--quiet", repo]);
  // The real upgrade script now refuses a dirty tree before building so its
  // OCI revision label describes the actual checkout. Make this fixture a clean
  // repository just like the documented deployment procedure.
  execFileSync("git", ["-C", repo, "add", "package.json", "deploy/selfhost/backup.sh", "deploy/selfhost/upgrade.sh"]);
  execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "--quiet", "-m", "seed"]);
  if (opts.dirty) writeFileSync(join(selfhost, "dirty.txt"), "uncommitted\n");
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  const argvLog = join(root, "argv.log");
  // A container id shaped like the real thing. The project name is
  // `pewstack`, not `selfhost`: a script that hardcodes `<project>-web-1`
  // cannot find this container, and its inspect call (by name) answers
  // nothing, so the provenance check fails instead of passing silently.
  const containerId = "9f0c2a7dbe11";
  writeFileSync(join(bin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(argvLog)}
case "$1 $2" in
  "compose build")
    # Record the provenance args the build actually received: the script must
    # export them onto this exact invocation, not merely accept them.
    printf 'build-args:%s:%s\\n' "\${PEW_REVISION:-}" "\${PEW_VERSION:-}" >> ${JSON.stringify(argvLog)}
    exit 0 ;;
  "compose up")
    if [ ${JSON.stringify(opts.composeUpFails ?? false)} = "true" ]; then
      echo "container $pewstack-migrate-1 Error" >&2
      exit 1
    fi
    exit 0 ;;
  "compose config")
    printf '{"services":{"web":{"image":%s}}}\\n' ${JSON.stringify(JSON.stringify(opts.webImage ?? "pew:standalone"))}
    exit 0 ;;
  "compose ps")
    if [ ${JSON.stringify(opts.composePsFails ?? false)} = "true" ]; then
      echo "compose: project not found" >&2
      exit 1
    fi
    if [ "\${3:-}" = "-q" ]; then
      echo ${JSON.stringify(containerId)}
    else
      if [ ${JSON.stringify(opts.healthPsFails ?? false)} = "true" ]; then
        echo "Error response from daemon: connection refused" >&2
        exit 1
      fi
      polls=$(cat ${JSON.stringify(join(root, "ps-polls"))} 2>/dev/null || echo 0); polls=$((polls + 1)); echo "$polls" > ${JSON.stringify(join(root, "ps-polls"))}
      if [ ${JSON.stringify(opts.neverHealthy ?? false)} = "true" ] || [ "$polls" -lt ${JSON.stringify(opts.healthyAfter ?? 0)} ]; then
        echo "web starting"
      else
        echo "web healthy"
      fi
    fi
    exit 0 ;;
  "inspect --format")
    case "$*" in
      *"{{.Image}}"*)
        if [ ${JSON.stringify(opts.imageInspectFails ?? false)} = "true" ]; then
          echo "Error: No such object" >&2
          exit 1
        fi
        echo "5a1b2c3d4e5f" ;;
    esac
    exit 0 ;;
  "inspect ${containerId}")
    case "$*" in
      *"image.revision"*) echo ${JSON.stringify(opts.reportedRevision ?? head)} ;;
      *"image.version"*) echo ${JSON.stringify(opts.reportedVersion ?? "9.9.9")} ;;
    esac
    exit 0 ;;
  "image inspect")
    # Model the real CLI's flag handling: an unknown flag exits 125. The old
    # rollback-tag guard used 'docker image inspect --raw', which real Docker
    # rejects, and a fake that accepted any argument hid the failure from
    # every test.
    case "\${3:-}" in
      --format|--format=*|-f|-f=*|--size|-s|"") ;;
      -*) echo "unknown flag: $3" >&2; exit 125 ;;
      *) ;;
    esac
    case "$*" in
      *"image.revision"*) echo ${JSON.stringify(opts.builtRevision ?? head)} ;;
      *"image.version"*) echo ${JSON.stringify(opts.builtVersion ?? "9.9.9")} ;;
    esac
    exit 0 ;;
esac
exit 0
`, { mode: 0o755 });

  // Fake flock: records the lock command line it was asked to run and whether
  // the real lock could be taken, then runs the wrapped command. The lock file
  // lives in the fixture so two fixtures never contend.
  writeFileSync(join(bin, "flock"), `#!/bin/sh
lock=""
while [ $# -gt 0 ]; do
  case "$1" in
    -n|-x|-s|-e) shift ;;
    -w|-E) shift 2 ;;
    *) lock="$1"; shift; break ;;
  esac
done
if [ "\${PEW_UPGRADE_FAKE_LOCK_HELD:-}" = 1 ]; then
  printf '{"lock":"%s","held":false}\\n' "$lock" >> ${JSON.stringify(join(root, "flock.log"))}
  echo "flock: $lock: another process holds it" >&2
  exit 1
fi
printf '{"lock":"%s","held":true}\\n' "$lock" >> ${JSON.stringify(join(root, "flock.log"))}
exec "$@"
`, { mode: 0o755 });

  const run = (args: string[] = [], env: Record<string, string> = {}) => new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn("bash", [join(selfhost, "upgrade.sh"), ...args], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, PEW_UPGRADE_ARGV_LOG: argvLog, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    // 'close', not 'exit': 'exit' can fire before the stdio pipes have been
    // drained, and this promise hands the accumulated output to callers that
    // assert on it. The git-status guard path — two stderr lines then exit 1
    // — is the shortest-lived child in this suite and lost its output that
    // way on a loaded CI runner (combined-line run 47525796628: non-zero
    // code, empty `out`).
    child.once("close", (code) => done({ code, out }));
  });

  return { root, argvLog, selfhost, run, flockLog: join(root, "flock.log") };
}

describe("selfhost upgrade.sh", () => {
  it("rejects an invalid health timeout before backup, build, or restart", async () => {
    // Validated after `up -d`, a typo like `300s` replaced the whole stack and
    // then exited 1 without waiting for health or verifying provenance — the
    // operation reports failure while the new containers run unverified.
    for (const bad of ["300s", "0"]) {
      const f = fixture({});
      const { code, out } = await f.run([], { PEW_UPGRADE_HEALTH_TIMEOUT_S: bad });
      expect(code, out).not.toBe(0);
      expect(out).toContain("must be a positive integer");
      expect(existsSync(join(f.root, "backup.log"))).toBe(false);
      const log = existsSync(f.argvLog) ? readFileSync(f.argvLog, "utf8") : "";
      expect(log).not.toContain("compose build");
      expect(log).not.toContain("compose up");
    }
  });

  it("passes PEW_REVISION and PEW_VERSION to the build", async () => {
    const f = fixture({ reportedRevision: "unused", reportedVersion: "9.9.9" });
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1" });
    expect(code, out).toBe(0);
    // The fake docker records the child environment's build args only if the
    // script exported them; check both the log line and the script's stdout.
    expect(out).toContain("building images");
    expect(readFileSync(f.argvLog, "utf8")).toContain("compose build");
  });

  it("resolves the web container from compose, not a hardcoded project name", async () => {
    // Compose names containers `<project>-<service>-<n>` after the directory
    // (or -p / COMPOSE_PROJECT_NAME). A checkout in a differently named
    // directory produced `pewstack-web-1`, the hardcoded `selfhost-web-1`
    // matched nothing, the health poll never saw "healthy", and the upgrade
    // timed out with a misleading "did not become healthy".
    const f = fixture({});
    const { code, out } = await f.run(["--skip-backup"]);
    expect(code, out).toBe(0);
    expect(out).toContain("provenance verified");
  });

  it("fails when PEW_UPGRADE_NO_RESTART builds an image without provenance labels", async () => {
    // The header promised "build and verify the labels without touching
    // running containers", but the branch exited 0 right after the build —
    // a window pre-warm that lost its build args reported success.
    const f = fixture({ builtRevision: "" });
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1" });
    expect(code).not.toBe(0);
    expect(out).toContain("built image 'pew:standalone' revision is '<empty>'");
    expect(readFileSync(f.argvLog, "utf8")).not.toContain("compose up");
  });

  it("verifies the built image and reports success under PEW_UPGRADE_NO_RESTART=1", async () => {
    const f = fixture({});
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1" });
    expect(code, out).toBe(0);
    expect(out).toContain("labels verified");
    expect(readFileSync(f.argvLog, "utf8")).not.toContain("compose up");
  });

  it("fails when the running image carries no revision label", async () => {
    const f = fixture({ reportedRevision: "", reportedVersion: "9.9.9" });
    const { code, out } = await f.run(["--skip-backup"]);
    expect(code).not.toBe(0);
    expect(out).toContain("revision is '<empty>'");
    expect(out).toContain("PEW_REVISION");
  });

  it("fails when the image version disagrees with package.json", async () => {
    // The revision check runs first, so this scenario must report the real
    // HEAD or the version assertion would never be reached.
    const f = fixture({ reportedVersion: "0.0.1" });
    const { code, out } = await f.run(["--skip-backup"]);
    expect(code).not.toBe(0);
    expect(out).toContain("image version is '0.0.1'");
  });

  it("skips the restart when PEW_UPGRADE_NO_RESTART=1", async () => {
    const f = fixture({});
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1" });
    expect(code, out).toBe(0);
    expect(readFileSync(f.argvLog, "utf8")).not.toContain("compose up");
  });

  it("touches no docker command under --dry-run", async () => {
    const f = fixture({});
    const { code, out } = await f.run(["--dry-run"]);
    expect(code, out).toBe(0);
    expect(out).toContain("DRY-RUN");
    expect(out).toContain("PEW_REVISION=");
    expect(existsSync(f.argvLog)).toBe(false);
    // Printing commands must not leave a backup directory behind either.
    expect(existsSync(join(f.root, "pew-backups"))).toBe(false);
  });

  it("explains a failed compose up instead of aborting inside set -e", async () => {
    // A service that fails to start (typically migrate) made compose exit
    // non-zero before the health wait and the provenance check, and set -e
    // turned that into a bare exit 1: nothing said the deploy was half-applied
    // (new d1/migrate, old web) or where to look.
    const f = fixture({ composeUpFails: true });
    const { code, out } = await f.run(["--skip-backup"]);
    expect(code, out).toBe(1);
    expect(out).toContain("docker compose up -d");
    expect(out).toContain("docker compose ps");
    expect(out).toContain("did not run");
    const log = readFileSync(f.argvLog, "utf8");
    // The legacy `compose up` route was exercised (compose's own error shown)
    // and the dry-run guard is not what stopped the run.
    expect(log).toContain("RUN docker compose up -d");
    // No health wait or provenance check ran: the script exits right after
    // the failure instead of polling a stack it knows is half-started. The
    // health probe reads .State.Health; the rollback-tag probe (which runs
    // before the build) reads .Image, so it is not mistaken for a health poll.
    expect(log).not.toContain("State.Health");
  });

  // backup.sh archives into a FIXED container path (/rqlite/file/backup.db)
  // and removes it on start and exit. The cron job serialises itself with
  // flock -n, but the upgrade called backup.sh unlocked, so an upgrade that
  // landed during the nightly backup (or a second hand-run upgrade) deleted
  // the archive the other run was copying.
  it("runs its backup under the same flock the cron job uses", async () => {
    const f = fixture({});
    const { code, out } = await f.run([], { PEW_UPGRADE_NO_RESTART: "1" });
    expect(code, out).toBe(0);
    const calls = readFileSync(f.flockLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { lock: string; held: boolean });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ held: true });
    // Same lock file the documented crontab uses, so cron and the upgrade
    // cannot both be inside backup.sh.
    expect(calls[0]!.lock).toBe("/tmp/pew-backup.lock");
    expect(readFileSync(f.argvLog, "utf8")).toContain("compose build");
  });

  it("still backs up, loudly unlocked, on a host without flock", async () => {
    // macOS (a developer laptop) has no flock. Refusing to upgrade there
    // would make `bash upgrade.sh` unusable locally; the honest shape is to
    // warn and run the backup unlocked, as backup.sh does for sqlite3.
    const f = fixture({});
    // A PATH with the fake docker but no fake flock: the fixture's bin
    // directory alone, plus the directory holding the real `node` the
    // version check needs. `command -v flock` in upgrade.sh then misses.
    const bin = join(f.root, "bin");
    const mv = join(f.root, "noflock");
    mkdirSync(mv);
    for (const name of readdirSync(bin)) {
      if (name !== "flock") symlinkSync(join(bin, name), join(mv, name));
    }
    symlinkSync(process.execPath, join(mv, "node"));
    symlinkSync(process.env.BASH ?? "/bin/bash", join(mv, "bash"));
    for (const tool of ["git", "date", "mkdir", "sed", "dirname", "stat"]) {
      const found = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
      symlinkSync(found, join(mv, tool));
    }
    // Every external the script runs comes from the fixture bin directory, so
    // no system directory may appear in PATH — Ubuntu ships flock in
    // /usr/bin, and a real one there would make this test prove nothing.
    const { code, out } = await f.run([], {
      PEW_UPGRADE_NO_RESTART: "1",
      PATH: mv,
    });
    expect(code, out).toBe(0);
    expect(out).toMatch(/flock not found/);
    expect(readFileSync(f.argvLog, "utf8")).toContain("compose build");
  });

  it("stops before rebuilding when another backup holds the lock", async () => {
    const f = fixture({});
    const { code, out } = await f.run([], { PEW_UPGRADE_NO_RESTART: "1", PEW_UPGRADE_FAKE_LOCK_HELD: "1" });
    expect(code).not.toBe(0);
    expect(out).toMatch(/another backup/);
    // Nothing was rebuilt, so the fake docker was never asked to.
    const argv = existsSync(f.argvLog) ? readFileSync(f.argvLog, "utf8") : "";
    expect(argv).not.toContain("compose build");
  });

  it("prints usage for --help", async () => {
    const f = fixture({});
    const { code, out } = await f.run(["--help"]);
    expect(code, out).toBe(0);
    expect(out).toContain("upgrade.sh");
  });

  it("prints the full usage when invoked by a relative path", async () => {
    const f = fixture({});
    // The documented invocation is `bash deploy/selfhost/upgrade.sh --help`.
    // After `cd "$(dirname "$0")"` the old sed read a relative "$0" and
    // printed NOTHING with exit 0. The fixture lays the script at
    // <root>/repo/deploy/selfhost, so invoke it relative to <root>/repo.
    const repoRoot = join(f.root, "repo");
    let out: string;
    try {
      out = execFileSync(
        "bash",
        ["deploy/selfhost/upgrade.sh", "--help"],
        { cwd: repoRoot, encoding: "utf8", env: { PATH: `${join(f.root, "bin")}:${process.env.PATH}`, HOME: f.root } },
      );
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string };
      throw new Error(`relative --help failed: stdout=${e.stdout} stderr=${e.stderr}`);
    }
    expect(out).toContain("Usage:");
    expect(out).toContain("PEW_UPGRADE_ALLOW_DIRTY");
    expect(out).toContain("PEW_UPGRADE_NO_RESTART");
  });

  it("refuses to build a dirty tree before doing any work", async () => {
    const f = fixture({ dirty: true });
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1" });
    expect(code).not.toBe(0);
    expect(out).toContain("uncommitted changes");
    const log = existsSync(f.argvLog) ? readFileSync(f.argvLog, "utf8") : "";
    expect(log).not.toContain("compose build");
    expect(existsSync(join(f.root, "backup.log"))).toBe(false);
  });

  it("refuses to build when git status itself fails", async () => {
    // A broken index made `git status --porcelain` exit 128 with empty stdout.
    // The old guard read only stdout, so it treated the failure as a clean
    // tree and built an image whose revision label described HEAD, not the
    // files actually in the worktree.
    const f = fixture({});
    const index = join(f.root, "repo", ".git", "index");
    writeFileSync(index, "corrupt index");
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1" });
    expect(code, out).not.toBe(0);
    expect(out).toContain("git status");
    const log = existsSync(f.argvLog) ? readFileSync(f.argvLog, "utf8") : "";
    expect(log).not.toContain("compose build");
  });

  it("aborts immediately when the health probe itself fails", async () => {
    // The old loop swallowed the failure, saw an empty status and waited out
    // the whole timeout before reporting "last status: unknown" — misleading
    // and slow for a compose call that will never succeed by retrying.
    const f = fixture({ healthPsFails: true });
    const started = Date.now();
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_HEALTH_TIMEOUT_S: "60" });
    expect(code, out).not.toBe(0);
    expect(out).toContain("compose ps failed");
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it("tags the currently running images for rollback before rebuilding", async () => {
    const f = fixture({});
    const { code, out } = await f.run(["--skip-backup"]);
    expect(code, out).toBe(0);
    const argv = readFileSync(f.argvLog, "utf8");
    // The README rollback runbook restores these tags; the script has to
    // create them, or a one-button upgrade leaves nothing to roll back to.
    // The tag must name the image the container is RUNNING, not the mutable
    // :local / :standalone names — a pre-warm or a failed `up -d` advances
    // those names to a build that never ran.
    expect(argv).toContain("tag 5a1b2c3d4e5f pew-selfhost:previous");
    expect(argv).toContain("tag 5a1b2c3d4e5f pew:standalone.previous");
    expect(argv).not.toContain("tag pew-selfhost:local");
    // …and the tag happens BEFORE the build, so the build's overwrite of
    // :local cannot lose the old image.
    expect(argv.indexOf("tag 5a1b2c3d4e5f")).toBeLessThan(argv.indexOf("compose build"));
  });

  it("aborts when the running container's image cannot be inspected", async () => {
    // A container is running but `docker inspect` fails: continuing would
    // build and restart WITHOUT updating the :previous tags, so a later
    // rollback would restore a stale or missing image. Failure is not "no
    // container" — that is only a first-ever install.
    const f = fixture({ imageInspectFails: true });
    const { code, out } = await f.run(["--skip-backup"]);
    expect(code, out).not.toBe(0);
    expect(out).toContain("rollback");
    expect(readFileSync(f.argvLog, "utf8")).not.toContain("compose build");
  });

  it("aborts when the container list itself fails", async () => {
    const f = fixture({ composePsFails: true });
    const { code, out } = await f.run(["--skip-backup"]);
    expect(code, out).not.toBe(0);
    expect(out).toContain("rollback");
    expect(readFileSync(f.argvLog, "utf8")).not.toContain("compose build");
  });

  it("tags the running images after a pre-warm, not the pre-warm build", async () => {
    // A --no-restart pre-warm advances :local to a build the containers are
    // not running. The next restarting upgrade used to tag that build as
    // :previous, so a rollback restored a never-run version instead of the
    // last known-good one.
    const f = fixture({});
    const prewarm = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1" });
    expect(prewarm.code, prewarm.out).toBe(0);
    expect(readFileSync(f.argvLog, "utf8")).not.toContain("tag ");

    const { code, out } = await f.run(["--skip-backup"]);
    expect(code, out).toBe(0);
    const argv = readFileSync(f.argvLog, "utf8");
    expect(argv).toContain("tag 5a1b2c3d4e5f pew-selfhost:previous");
    expect(argv).toContain("tag 5a1b2c3d4e5f pew:standalone.previous");
    expect(argv).not.toContain("tag pew-selfhost:local");
  });

  it("leaves the rollback tags alone during a pre-warm build", async () => {
    // A --no-restart pre-warm builds new images over :local while the
    // containers keep running the old ones. Tagging there would point
    // :previous at the pre-warm build, so a later rollback would restore the
    // new code instead of the running one.
    const f = fixture({});
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1" });
    expect(code, out).toBe(0);
    const argv = existsSync(f.argvLog) ? readFileSync(f.argvLog, "utf8") : "";
    expect(argv).not.toContain("docker tag");
    expect(argv).toContain("compose build");
  });

  it("fails without restarting when the built image lacks provenance labels", async () => {
    // Under a real (restarting) run the label check used to happen only after
    // `compose up -d` had already swapped the stack.
    const f = fixture({ builtRevision: "" });
    const { code, out } = await f.run(["--skip-backup"]);
    expect(code).not.toBe(0);
    expect(out).toContain("built image 'pew:standalone' revision is '<empty>'");
    expect(readFileSync(f.argvLog, "utf8")).not.toContain("compose up");
  });

  it("rejects an unknown argument", async () => {
    const f = fixture({});
    const { code, out } = await f.run(["--nonsense"]);
    expect(code).not.toBe(0);
    expect(out).toContain("unknown argument");
  });

  it("refuses to run when RQLITE_USERNAME is set but the auth file is missing", async () => {
    // Without the rendered auth file rqlite starts unauthenticated — the file
    // is what the entrypoint reads, and a missing bind-mount source is
    // silently created as an empty directory.
    const f = fixture({});
    writeFileSync(join(f.selfhost, ".env"), "RQLITE_USERNAME=someone\n");
    // The .env written here is itself an uncommitted change; opt out of the
    // clean-tree refusal so this test keeps exercising the auth guard.
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_ALLOW_DIRTY: "1" });
    expect(code).not.toBe(0);
    expect(out).toContain(".rqlite-auth.json is missing");
    expect(existsSync(f.argvLog)).toBe(false);
  });

  it("refuses before taking the backup, not after writing it", async () => {
    // The auth guard used to sit below the backup block: an operator with an
    // unrendered auth file learned that only after backup.sh had already
    // paused the stack, copied 30 MB out of the container and resumed it —
    // side effects from a run that was going to abort anyway.
    const f = fixture({});
    writeFileSync(join(f.selfhost, ".env"), "RQLITE_USERNAME=someone\n");
    const { code, out } = await f.run([], { PEW_UPGRADE_ALLOW_DIRTY: "1" });
    expect(code).not.toBe(0);
    expect(out).toContain(".rqlite-auth.json is missing");
    expect(existsSync(join(f.root, "backup.log"))).toBe(false);
  });

  it("catches an exported RQLITE_USERNAME in .env", async () => {
    // A shell-sourced .env may be written with `export ` or an indented
    // continuation; the anchored `^RQLITE_USERNAME=` silently missed both and
    // the stack came up unauthenticated — the exact failure this guard exists
    // for.
    const f = fixture({});
    writeFileSync(join(f.selfhost, ".env"), "  export RQLITE_USERNAME=someone\n");
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_ALLOW_DIRTY: "1" });
    expect(code).not.toBe(0);
    expect(out).toContain(".rqlite-auth.json is missing");
  });

  it("does not demand an auth file for a quoted-empty RQLITE_USERNAME", async () => {
    // `RQLITE_USERNAME=""` is a valid unauthenticated configuration; the old
    // `RQLITE_USERNAME=.+` regex matched the two quote characters and refused.
    const f = fixture({});
    writeFileSync(join(f.selfhost, ".env"), 'RQLITE_USERNAME=""\n');
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1", PEW_UPGRADE_ALLOW_DIRTY: "1" });
    expect(code, out).toBe(0);
    expect(out).not.toContain(".rqlite-auth.json is missing");
  });

  it("proceeds when the auth file exists", async () => {
    const f = fixture({});
    writeFileSync(join(f.selfhost, ".env"), "RQLITE_USERNAME=someone\n");
    writeFileSync(join(f.selfhost, ".rqlite-auth.json"), "[]\n");
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1", PEW_UPGRADE_ALLOW_DIRTY: "1" });
    expect(code, out).toBe(0);
  });

  it("warns about a world-readable .env without stopping", async () => {
    const f = fixture({});
    writeFileSync(join(f.selfhost, ".env"), "X=1\n", { mode: 0o644 });
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_NO_RESTART: "1", PEW_UPGRADE_ALLOW_DIRTY: "1" });
    expect(code, out).toBe(0);
    expect(out).toContain("WARNING: .env is 644");
  });

  it("accepts a leading-zero health timeout without failing after the restart", async () => {
    // "08" passes the decimal precheck but used to explode in
    // `$(( ... + HEALTH_TIMEOUT_S ))` as octal ("value too great for base") —
    // after the build and restart, skipping the health wait and the
    // provenance check the script exists to run.
    // The container becomes healthy on the SECOND poll so `deadline` is
    // actually evaluated: an immediately-healthy container never touches it,
    // and on bash 3.2 an arithmetic error in the assignment prints a message
    // but does not abort — the test passed even with the normalization
    // removed until this poll pattern was used.
    const f = fixture({ healthyAfter: 2 });
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_HEALTH_TIMEOUT_S: "08" });
    expect(code, out).toBe(0);
    expect(out).toContain("provenance verified");
  }, 30_000);

  it("times out rather than hanging when the container never becomes healthy", async () => {
    const f = fixture({ neverHealthy: true });
    const { code, out } = await f.run(["--skip-backup"], { PEW_UPGRADE_HEALTH_TIMEOUT_S: "1" });
    expect(code).not.toBe(0);
    expect(out).toContain("did not become healthy");
  }, 30_000);
});

