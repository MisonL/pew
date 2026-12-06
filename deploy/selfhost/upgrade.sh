#!/usr/bin/env bash
# One-shot selfhost upgrade: back up, rebuild with provenance, restart, verify.
#
# Usage: bash upgrade.sh [--dry-run] [--skip-backup]
#
# Why a script: the upgrade is three commands that must be run together and in
# order, and one of them (the build) silently produces a useless image if its
# provenance build args are omitted — the OCI revision/version labels come out
# empty, so `docker image inspect` can no longer map a running container back
# to a commit. That omission has already shipped once. Folding the steps into
# one entry point removes the "read the README correctly" dependency.
#
# Steps, in order:
#   1. precondition checks (.env permissions, rendered rqlite auth file) —
#      these abort before any side effect
#   2. rqlite backup into ~/pew-backups (skipped with --skip-backup)
#   3. docker compose build with PEW_REVISION/PEW_VERSION
#   4. docker compose up -d
#   5. wait for web to report healthy
#   6. verify the running image carries the revision label, and exit non-zero
#      if it does not — a build that lost its build args must not be treated
#      as a successful deploy.
#
# Set PEW_UPGRADE_NO_RESTART=1 to build and verify the labels without
# touching running containers (useful to pre-warm an image during a window).
set -eu
umask 077

# Keep the invocation path before `cd`. `--help` used to sed "$0" AFTER the cd,
# so a relative invocation (the documented `bash deploy/selfhost/upgrade.sh
# --help`) printed nothing and exited 0; an absolute one printed only lines
# 2-20 and silently omitted the variables below.
cd "$(dirname "$0")"

usage() {
  cat <<'USAGE'
One-shot selfhost upgrade: back up, rebuild with provenance, restart, verify.

Usage: bash upgrade.sh [--dry-run] [--skip-backup]

  --dry-run       Print every side-effecting command instead of running it.
  --skip-backup   Skip the rqlite backup (the README explains when that is OK).
  -h, --help      Show this help.

Environment:
  PEW_UPGRADE_HEALTH_TIMEOUT_S  Seconds to wait for the web healthcheck (default 300).
  PEW_UPGRADE_NO_RESTART=1      Build and verify labels, leave containers running.
                                Rollback tags are not touched in this mode.
  PEW_UPGRADE_ALLOW_DIRTY=1     Proceed despite uncommitted changes (the OCI
                                revision label then does not describe the tree).
  PEW_BACKUP_DIR                Backup target directory (default ~/pew-backups).
  PEW_BACKUP_LOCK               flock path shared with the backup cron job.

Before a restarting build, the image each container is ACTUALLY running is
tagged as pew-selfhost:previous / pew:standalone.previous with a pure
`docker tag` (no image is rebuilt), so the README rollback sequence has the
old image to restore. Tagging the mutable :local / :standalone names
instead would grab a pre-warm build that never ran.

Deployments that start the stack with a compose overlay
(docker-compose.caddy.yml / docker-compose.proxy.yml) must pin
COMPOSE_FILE=docker-compose.yml:docker-compose.<overlay>.yml in .env:
every compose call here and in plain `docker compose up -d` uses the base
file otherwise, republishing 7020 on 0.0.0.0 and orphaning the proxy
container — while the health and provenance checks still pass.
USAGE
}

DRY_RUN=0
SKIP_BACKUP=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --skip-backup) SKIP_BACKUP=1 ;;
    -h|--help)
      usage
      exit 0 ;;
    *)
      echo "upgrade.sh: unknown argument: $arg" >&2
      exit 1 ;;
  esac
done

run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'DRY-RUN:'
    printf ' %s' "$@"
    printf '\n'
    return 0
  fi
  # A marker, not the bare argv: the argv log also records
  # `docker compose config` / `config --services` probes, and "was the stack
  # actually brought up" must not be answered by one of those.
  printf 'RUN' >> "${PEW_UPGRADE_ARGV_LOG:-/dev/null}"
  printf ' %s' "$@" >> "${PEW_UPGRADE_ARGV_LOG:-/dev/null}"
  printf '\n' >> "${PEW_UPGRADE_ARGV_LOG:-/dev/null}"
  "$@"
}

# Resolve provenance values from the repository, not from the caller's cwd.
REPO_ROOT=$(cd .. && cd .. && pwd)
REVISION=$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null) \
  || { echo "upgrade.sh: cannot read the git revision of the repository" >&2; exit 1; }
VERSION=$(node -p "require('$REPO_ROOT/package.json').version" 2>/dev/null) \
  || { echo "upgrade.sh: cannot read package.json version" >&2; exit 1; }

# The provenance label claims REVISION, but an uncommitted tree builds
# something else — the exact "running image does not match its label"
# confusion this script exists to prevent. Refuse by default; an operator who
# knows what they are doing can opt out.
if [ "${PEW_UPGRADE_ALLOW_DIRTY:-0}" != "1" ]; then
  # An empty stdout is only "clean" when git status SUCCEEDED. A corrupt
  # index or unreadable worktree exits non-zero with empty stdout; treating
  # that as clean built an image whose revision label described HEAD while
  # the worktree held something else.
  if ! status=$(git -C "$REPO_ROOT" status --porcelain 2>&1); then
    echo "upgrade.sh: git status failed; cannot verify the worktree is clean:" >&2
    echo "$status" >&2
    exit 1
  fi
  if [ -n "$status" ]; then
    echo "upgrade.sh: the repository has uncommitted changes; the PEW_REVISION label would not describe what is built." >&2
    echo "  Commit or stash them first, or set PEW_UPGRADE_ALLOW_DIRTY=1 if this is intentional." >&2
    exit 1
  fi
fi

# Validate every override before the first side effect (backup, build, up -d).
# Discovered after `up -d`, a typo leaves the new stack running while the
# script reports failure and skips the health and provenance checks that
# justify the restart — the one thing this script exists to verify.
HEALTH_TIMEOUT_S="${PEW_UPGRADE_HEALTH_TIMEOUT_S:-300}"
case "$HEALTH_TIMEOUT_S" in
  ''|*[!0-9]*) echo "upgrade.sh: PEW_UPGRADE_HEALTH_TIMEOUT_S must be a positive integer" >&2; exit 1 ;;
esac
# Normalize to base 10 BEFORE any arithmetic: the decimal `[ -le ]` above
# accepts "08", but `$(( ... + 08 ))` later reads it as octal and aborts with
# "value too great for base" after the build and restart, skipping the health
# wait and the provenance check this script exists to run.
HEALTH_TIMEOUT_S=$((10#$HEALTH_TIMEOUT_S))
if [ "$HEALTH_TIMEOUT_S" -le 0 ]; then
  echo "upgrade.sh: PEW_UPGRADE_HEALTH_TIMEOUT_S must be a positive integer" >&2
  exit 1
fi

# The two preconditions the manual procedure documents. Both are warnings or
# hard stops rather than silent conditions, because each one has produced a
# broken deploy: a missing .rqlite-auth.json makes rqlite start without auth,
# and a world-readable .env exposes every secret on the host. These run BEFORE
# the backup: an unrendered auth file aborts the upgrade anyway, and the
# backup's side effects (pause, container copy, resume) must not be paid for a
# run that was going to fail at this check.
if [ -f .env ]; then
  perms=$(stat -c '%a' .env 2>/dev/null || stat -f '%Lp' .env)
  [ "$perms" = "600" ] || echo "WARNING: .env is $perms, expected 600 — chmod 600 .env" >&2
fi
# A shell-sourced .env can carry `export RQLITE_USERNAME=...` or an indented
# continuation; anchoring on `^RQLITE_` missed both spellings and the stack
# came up unauthenticated — the exact failure this guard exists to stop.
# The value must be non-empty AFTER stripping surrounding quotes: the old
# `RQLITE_USERNAME=.+` matched a quoted-empty `RQLITE_USERNAME=""` (two quote
# characters) and demanded an auth file for an unauthenticated configuration.
rqlite_username_is_set() {
  [ -f .env ] || return 1
  local value
  value=$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?RQLITE_USERNAME=(.*)$/\2/p' .env | tail -n 1)
  # Drop one layer of matching quotes, then trim whitespace.
  value=$(printf '%s' "$value" | sed -E "s/^[\"']//; s/[\"']\$//" | tr -d '[:space:]')
  [ -n "$value" ]
}
if rqlite_username_is_set && [ ! -f .rqlite-auth.json ]; then
  echo "upgrade.sh: RQLITE_USERNAME is set but .rqlite-auth.json is missing." >&2
  echo "  Re-render it first (see the Quickstart sequence in README.md), or rqlite" >&2
  echo "  will start without authentication." >&2
  exit 1
fi

if [ "$SKIP_BACKUP" -eq 0 ]; then
  BACKUP_DIR="${PEW_BACKUP_DIR:-$HOME/pew-backups}"
  # A dry run must not leave the host the way it found it: creating the backup
  # directory (and, before the run guard below, a fixed archive path inside it)
  # is a side effect on a flag that only prints commands.
  if [ "$DRY_RUN" -eq 0 ]; then
    mkdir -p "$BACKUP_DIR"
  fi
  STAMP=$(date +%F-%H%M%S)
  echo "==> backing up rqlite to $BACKUP_DIR/backup-$STAMP.db"
  # Same lock file the README's crontab uses. backup.sh archives into a FIXED
  # container path and deletes it on start and exit, so two runs — the nightly
  # cron job and this upgrade — cannot be inside it at once: whichever ends
  # first removes the archive the other is copying. Holding the lock here
  # closes that window for every path this script documents; --dry-run only
  # prints the locked command instead of taking the lock.
  BACKUP_LOCK="${PEW_BACKUP_LOCK:-/tmp/pew-backup.lock}"
  # flock lives on the Linux hosts this stack targets; macOS (a developer
  # laptop) ships none. Without it a manual upgrade can race the cron job on
  # the shared container path, so say so loudly and keep going rather than
  # refuse to upgrade — same rule as backup.sh's missing-sqlite3 branch.
  # `command -v` is asked of the target interpreter, not the file system, so
  # the probe matches what `flock` below would actually run.
  CAN_LOCK=1
  if [ "$DRY_RUN" -eq 0 ] && ! command -v flock >/dev/null 2>&1; then
    CAN_LOCK=0
    echo "WARNING: flock not found — the backup will NOT be serialised with the cron job;" >&2
    echo "  do not run an upgrade while a scheduled backup is in progress." >&2
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    run flock -n "$BACKUP_LOCK" bash backup.sh "$BACKUP_DIR/backup-$STAMP.db"
  elif [ "$CAN_LOCK" -eq 0 ]; then
    bash backup.sh "$BACKUP_DIR/backup-$STAMP.db" \
      || { echo "upgrade.sh: the backup failed" >&2; exit 1; }
  elif ! flock -n "$BACKUP_LOCK" bash backup.sh "$BACKUP_DIR/backup-$STAMP.db"; then
    echo "upgrade.sh: the backup did not run or failed (another backup may hold $BACKUP_LOCK — wait for it, or pass --skip-backup to upgrade without one)" >&2
    exit 1
  fi
fi

# The README rollback runbook restores pew-selfhost:previous /
# pew:standalone.previous. Pure `docker tag` (no rebuild); a first-ever
# install simply has nothing to tag.
#
# Tag the image each container is ACTUALLY running. Tagging the mutable
# `:local` / `:standalone` names instead assumed they still described the
# running images; a --no-restart pre-warm (or a failed `up -d`) advances
# those names to a build that never ran, so a later restarting upgrade tagged
# that build as `:previous` and a rollback restored it instead of the last
# known-good version. `--raw` is not a flag of `docker image inspect` (it
# belongs to buildx's imagetools and exits 125), which is why the older
# existence probe here never tagged anything.
#
# Done only by a restarting upgrade: a --no-restart pre-warm touches no
# running container, so it leaves the rollback tags alone.
tag_for_rollback() {
  for pair in "web pew:standalone.previous" "ingest pew-selfhost:previous"; do
    set -- $pair
    service=$1
    target=$2
    # A failing engine call is not "no container": only an empty answer from
    # a successful `compose ps` may skip the tag (first-ever install). Silently
    # mapping the error to "" used to build and restart without refreshing
    # :previous, so the documented rollback restored a stale image.
    if ! container=$(docker compose ps -q "$service"); then
      echo "ERROR: could not list the '$service' container for the rollback tag; refusing to upgrade without a verified rollback target" >&2
      exit 1
    fi
    if [ -z "$container" ]; then
      # No running container (first-ever install): nothing to roll back to.
      continue
    fi
    if ! image=$(docker inspect --format '{{.Image}}' "$container"); then
      echo "ERROR: could not inspect the image running in '$service' ($container) for the rollback tag; refusing to upgrade without a verified rollback target" >&2
      exit 1
    fi
    if [ -z "$image" ]; then
      echo "ERROR: the running '$service' container ($container) has no image id; refusing to upgrade without a verified rollback target" >&2
      exit 1
    fi
    run docker tag "$image" "$target"
  done
}
if [ "${PEW_UPGRADE_NO_RESTART:-0}" = "1" ]; then
  echo "==> pre-warm build: leaving the rollback tags alone (containers keep running the current images)"
elif [ "$DRY_RUN" -eq 1 ]; then
  echo "DRY-RUN: docker tag <image running in web> pew:standalone.previous"
  echo "DRY-RUN: docker tag <image running in ingest> pew-selfhost:previous"
else
  echo "==> tagging the current images for rollback"
  tag_for_rollback
fi

echo "==> building images (revision $REVISION, version $VERSION)"
if [ "$DRY_RUN" -eq 1 ]; then
  echo "DRY-RUN: PEW_REVISION=$REVISION PEW_VERSION=$VERSION docker compose build"
else
  PEW_REVISION="$REVISION" PEW_VERSION="$VERSION" docker compose build
fi

# Prove the built image is traceable BEFORE it replaces the running one. A
# build that lost its PEW_REVISION starts fine and only fails later, and the
# old post-up check had already swapped the stack by the time it could say so.
verify_built_image() {
  WEB_IMAGE=$(docker compose config --format json 2>/dev/null \
    | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).services.web.image" 2>/dev/null) || WEB_IMAGE=""
  if [ -z "$WEB_IMAGE" ]; then
    echo "upgrade.sh: cannot resolve the web image from docker compose config" >&2
    exit 1
  fi
  built_revision=$(docker image inspect "$WEB_IMAGE" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)
  if [ "$built_revision" != "$REVISION" ]; then
    echo "upgrade.sh: built image '$WEB_IMAGE' revision is '${built_revision:-<empty>}', expected '$REVISION'" >&2
    echo "  The image was built without PEW_REVISION. Containers were not restarted; rebuild before using it:" >&2
    echo "    PEW_REVISION=$REVISION PEW_VERSION=$VERSION docker compose build" >&2
    exit 1
  fi
  built_version=$(docker image inspect "$WEB_IMAGE" --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null || true)
  if [ "$built_version" != "$VERSION" ]; then
    echo "upgrade.sh: built image '$WEB_IMAGE' version is '${built_version:-<empty>}', expected '$VERSION'" >&2
    exit 1
  fi
  # The migrate service builds its own image from the same args; provenance
  # here must not silently cover only half the stack.
  selfhost_revision=$(docker image inspect pew-selfhost:local --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)
  if [ "$selfhost_revision" != "$REVISION" ]; then
    echo "upgrade.sh: built image 'pew-selfhost:local' revision is '${selfhost_revision:-<empty>}', expected '$REVISION'" >&2
    exit 1
  fi
  selfhost_version=$(docker image inspect pew-selfhost:local --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null || true)
  if [ "$selfhost_version" != "$VERSION" ]; then
    echo "upgrade.sh: built image 'pew-selfhost:local' version is '${selfhost_version:-<empty>}', expected '$VERSION'" >&2
    exit 1
  fi
}

if [ "$DRY_RUN" -eq 1 ]; then
  echo "DRY-RUN: docker inspect <built web image> --format revision/version labels"
else
  verify_built_image
fi

if [ "${PEW_UPGRADE_NO_RESTART:-0}" = "1" ]; then
  echo "==> PEW_UPGRADE_NO_RESTART=1 — not restarting containers"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "DRY-RUN complete"
    exit 0
  fi
  # The documented reason for this mode is a window pre-warm: build now, swap
  # later. It must still prove the image it just built is traceable, which is
  # exactly the failure this script exists to catch — a build that lost
  # PEW_REVISION starts fine and only fails later, at the next real upgrade.
  echo "✅ built $REVISION ($VERSION); labels verified (containers untouched)"
  exit 0
fi

echo "==> starting the stack"
# `set -e` used to abort here with only compose's own output, which hides the
# two things that actually matter: the health wait and the provenance check are
# now skipped, and a service that failed to start (typically migrate) leaves
# the dependent web container on its OLD image — a "deployed" stack where part
# of the version moved and part did not.
if ! run docker compose up -d; then
  echo "upgrade.sh: 'docker compose up -d' failed; the health and provenance checks below did not run" >&2
  echo "  A service that failed to start (e.g. migrate) leaves the dependent web container on its old image." >&2
  echo "  Inspect the stack with 'docker compose ps' and 'docker compose logs <service>', fix it, then re-run." >&2
  exit 1
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "DRY-RUN complete"
  exit 0
fi

# Resolve the web container by compose service, not by a hardcoded name:
# compose names containers `<project>-<service>-<n>` after the checkout
# directory (or -p / COMPOSE_PROJECT_NAME), so a checkout in a differently
# named directory never matched `selfhost-web-1` and the health poll timed out.
WEB_CONTAINER_ID=$(docker compose ps -q web 2>/dev/null || true)
if [ -z "$WEB_CONTAINER_ID" ]; then
  echo "upgrade.sh: docker compose ps -q web returned no container" >&2
  exit 1
fi

# Wait for the web container to report healthy. The healthcheck interval is
# 10s (see docker-compose.yml), so 5 minutes is generous for a normal start
# without hanging forever on a wedged one. PEW_UPGRADE_HEALTH_TIMEOUT_S
# overrides it for tests; it was validated before the backup/build/restart.
echo "==> waiting for the web container to become healthy"
deadline=$(( $(date +%s) + HEALTH_TIMEOUT_S ))
while :; do
  if ! ps_out=$(docker compose ps --format '{{.Service}} {{.Health}}'); then
    echo "upgrade.sh: docker compose ps failed while waiting for the web container; cannot verify health" >&2
    echo "$ps_out" >&2
    exit 1
  fi
  status=$(printf '%s\n' "$ps_out" | grep '^web ' | awk '{print $2}')
  [ "$status" = "healthy" ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "upgrade.sh: web did not become healthy within ${HEALTH_TIMEOUT_S}s (last status: ${status:-unknown})" >&2
    exit 1
  fi
  sleep 3
done

# The provenance check. This is the reason the script exists: an image built
# without PEW_REVISION still starts and passes its healthcheck, so nothing
# downstream notices that it cannot be traced back to a commit.
echo "==> verifying image provenance"
actual=$(docker inspect "$WEB_CONTAINER_ID" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)
if [ "$actual" != "$REVISION" ]; then
  echo "upgrade.sh: running image revision is '${actual:-<empty>}', expected '$REVISION'" >&2
  echo "  The image was probably built without PEW_REVISION. Rebuild and redeploy:" >&2
  echo "    PEW_REVISION=$(git -C "$REPO_ROOT" rev-parse HEAD) PEW_VERSION=$VERSION docker compose build && docker compose up -d" >&2
  # A service that failed to start (typically migrate) makes compose leave the
  # dependent web container on its OLD image; the mismatch then blames the
  # build even though the build was fine. Point at the real cause.
  echo "  If 'docker compose ps' shows a failed service (e.g. migrate), the old web container is still serving — fix it and re-run." >&2
  exit 1
fi

actual_version=$(docker inspect "$WEB_CONTAINER_ID" --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null || true)
if [ "$actual_version" != "$VERSION" ]; then
  echo "upgrade.sh: image version is '${actual_version:-<empty>}', expected '$VERSION'" >&2
  exit 1
fi

echo "✅ upgraded to $REVISION ($VERSION); web healthy, provenance verified"
