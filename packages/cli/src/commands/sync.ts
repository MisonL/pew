import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  CodexScopeState,
  ContinuityAnchor,
  CursorState,
  EvidenceRecord,
  FileCursor,
  FileCursorBase,
  HermesSqliteCursor,
  QueueRecord,
  Source,
  TokenDelta,
} from "@pew/core";

/**
 * Local copy of @pew/core's ACCOUNTING_SCHEMA_VERSION. @pew/core is a
 * types-only package classified as devDependency, so runtime `import
 * { ... }` from it breaks in published npm installs where devDeps are
 * absent. Keep this in sync with packages/core/src/types.ts.
 */
const ACCOUNTING_SCHEMA_VERSION = 2;

/**
 * How long a file whose clear-and-rescan could not re-read it waits before
 * the rescan is paid again. A persistently unreadable file otherwise put
 * every sync through the same incremental-then-full-scan pair; the deferral
 * keeps correctness (the full scan replaces rather than SUMs) and bounds the
 * waste to one rescan per window while the file stays unchanged.
 */
const REPLAY_DEFER_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Identity of a SQLite database for the replay deferral window. The main file
 *'s inode can change on a normal WAL checkpoint, so identity is the file's
 * own inode plus the -wal sidecar's size and mtime; no sidecar (rolled back
 * cleanly) adds nothing.
 */
async function databaseFingerprint(dbPath: string): Promise<string> {
  const main = await stat(dbPath).catch(() => null);
  const wal = await stat(`${dbPath}-wal`).catch(() => null);
  // The main file's size and mtime are part of the identity: a rollback-journal
  // database (no -wal sidecar) is rewritten in place and keeps its inode, and
  // leaving it out skipped a repaired database for the whole window.
  return `${main?.ino ?? 0}:${main?.size ?? 0}:${main?.mtimeMs ?? 0}:${wal?.ino ?? 0}:${wal?.size ?? 0}:${wal?.mtimeMs ?? 0}`;
}

/** Identity of a file's current version, for the replay deferral window. */
function fingerprintKey(f: { inode: number; mtimeMs: number; size: number }): string {
  return `${f.inode}:${f.mtimeMs}:${f.size}`;
}
import { CursorStore } from "../storage/cursor-store.js";
import { LocalQueue } from "../storage/local-queue.js";
import { EvidenceQueue } from "../storage/evidence-queue.js";
import { AccountingQueue, accountingJson, accountingKey, planAccountingUpdates } from "../storage/accounting-queue.js";
import { commitSync, recoverSyncCommit, syncCommitPending } from "../storage/sync-commit.js";
import { withStateLock } from "../storage/state-lock.js";
import { toEvidenceRecord } from "../utils/usage-evidence.js";
import { appendAll } from "../utils/append.js";
import { pruneAliasCursors } from "../storage/prune-alias-cursors.js";
import type { OnCorruptLine } from "../storage/base-queue.js";
import type { QueryMessagesFn } from "../parsers/opencode-sqlite.js";
import type { HermesQueryHandle } from "../parsers/hermes-sqlite.js";

import type { ParsedDelta } from "../parsers/claude.js";
import { toUtcHalfHourStart, bucketKey, addTokens, emptyTokenDelta } from "../utils/buckets.js";
import { createTokenDrivers } from "../drivers/registry.js";
import type { SyncContext, FileFingerprint } from "../drivers/types.js";
import {
  applyResumeEndBound,
  applyResumeStartOffset,
  isOffsetCursor,
  readContinuityAnchors,
  resolveJsonlContinuity,
  usesJsonlOffsetResume,
} from "../utils/continuity-anchor.js";
import { parseStableJsonlFile } from "../utils/jsonl-offset.js";
import { isInodeReused } from "../utils/file-changed.js";
import {
  restoreJsonlSharedState,
  snapshotJsonlSharedState,
} from "../utils/jsonl-shared-state.js";
import { evidenceRecordRejection, isValidIsoInstant } from "../utils/ingest-contract.js";
import { aggregateRecords } from "./upload.js";
import { readAntigravitySource } from "../parsers/antigravity.js";
import { antigravityRecords, readAntigravityBaseline, replaceAntigravityPartition, tokenRecordKey } from "../utils/antigravity-snapshot.js";
import { inclusiveAccounting } from "../utils/accounting.js";
import { isRetiredCursorPath, RETIRED_SOURCES, isRetiredSource } from "../utils/retired-sources.js";

/** Sync execution options */
export interface SyncOptions {
  /** Directory for persisting state (cursors, queue) */
  stateDir: string;
  /**
   * Internal: this run is the full scan that follows a clear-and-rescan.
   * Only such a pass opens the replay-deferral window for files it still
   * cannot read; an ordinary first full scan owes the replay first.
   */
  replayRestart?: boolean;
  /** Stable device identifier (from ConfigManager.ensureDeviceId()) */
  deviceId: string;
  antigravityDir?: string;
  /** Override: Claude data directory (~/.claude) */
  claudeDir?: string;
  /** Override: Codex CLI sessions directory (~/.codex/sessions) */
  codexSessionsDir?: string;
  /** Override: Multica Codex extra session directories */
  multicaCodexDirs?: string[];
    /** Override: OpenCode message directory (~/.local/share/opencode/storage/message) */
  openCodeMessageDir?: string;
  /** Override: OpenCode SQLite database path (~/.local/share/opencode/opencode.db) */
  openCodeDbPath?: string;
  /** Factory for opening the OpenCode SQLite DB (DI for testability) */
  openMessageDb?: (dbPath: string) => { queryMessages: QueryMessagesFn; close: () => void } | null;
  /** Override: OpenClaw data directory (~/.openclaw) */
  openclawDir?: string;
    /** Override: Pi session directory (~/.pi/agent/sessions) */
  piSessionsDir?: string;
    /** Override: GitHub Copilot CLI logs directory (~/.copilot/logs) */
  copilotCliLogsDir?: string;
  /** Copilot OTel exporter files or recursively scanned directories */
  copilotCliOtelPaths?: string[];
  /** Override: Hermes Agent database path (~/.hermes/state.db) */
  hermesDbPath?: string;
  /** Override: Hermes profile database paths (~/.hermes/profiles/<name>/state.db) */
  hermesProfileDbPaths?: Array<{ dbPath: string; dbKey: string }>;
  /** Factory for opening the Hermes SQLite DB (DI for testability) */
  openHermesDb?: (dbPath: string) => HermesQueryHandle | null;
      /** Override: Grok CLI unified log path (~/.grok/logs/unified.jsonl) */
  grokLogsPath?: string;
  /** Override: Grok CLI sessions directory (~/.grok/sessions) */
  grokSessionsDir?: string;
  /** Override: WorkBuddy data roots (domestic + international) */
  workbuddyDirs?: string[];
  /** Progress callback */
  onProgress?: (event: ProgressEvent) => void;
  /** Callback invoked when a corrupted JSONL line is found in the queue */
  onCorruptLine?: OnCorruptLine;
}

interface InternalSyncOptions extends SyncOptions {
  previousRetiredRecords?: QueueRecord[];
  antigravitySnapshot?: Awaited<ReturnType<typeof readAntigravitySource>>;
  previousAntigravityRecords?: QueueRecord[];
  previousAntigravityCursor?: CursorState["antigravity"];
  /**
   * Previous full queue snapshot retained across an accounting-schema rescan.
   * Missing buckets are emitted as zero-value tombstones so overwrite upserts
   * also clear historical server rows that the corrected parser no longer
   * produces.
   */
  reconcilePreviousQueueRecords?: QueueRecord[];
  /**
   * Cursor state already parsed by the caller. Consumed once, then cleared:
   * the reset branches below rewrite cursors.json and recurse, and those runs
   * must see the rewritten file rather than this snapshot.
   */
  preloadedCursors?: CursorState;
}

/** Progress event for UI display */
interface ProgressEvent {
  source: string;
  phase: "discover" | "parse" | "aggregate" | "done" | "warn";
  current?: number;
  total?: number;
  message?: string;
}

/**
 * One warning for a discarded cursor state file.
 *
 * Falling back to an empty state rescans every raw log with no line of output
 * otherwise, and when logs rotated since the last successful scan the rescan
 * reproduces those buckets smaller — the merged result uploads them smaller.
 */
function cursorDiscardWarning(opts: { onProgress?: (event: ProgressEvent) => void }) {
  return (path: string, reason: string) => {
    opts.onProgress?.({ source: "all", phase: "warn",
      message: `Cursor state ${path} ${reason}. This sync rescans every raw log; buckets whose logs have rotated since will be uploaded with the smaller totals this scan could still see.` });
  };
}

/** Result of a sync execution */
export interface SyncResult {
  /** Bases freshly parsed and verified, including unchanged accounting snapshots. */
  accountingKeys: string[];
  totalDeltas: number;
  totalRecords: number;
  sources: {
    antigravity: number;
    claude: number;
    codex: number;

    grok: number;

    opencode: number;
    openclaw: number;
    pi: number;

    copilotCli: number;
    hermes: number;
    workbuddy: number;
  };
  /** Total files scanned per source */
  filesScanned: {
    antigravity: number;
    claude: number;
    codex: number;

    grok: number;

    opencode: number;
    openclaw: number;
    pi: number;

    copilotCli: number;
    hermes: number;
    workbuddy: number;
  };
  /** Total SQLite databases scanned per source */
  dbsScanned: {
    antigravity: number;
    opencode: number;
    hermes: number;

  };
  /** Files discovered but skipped because stat/read/parse failed */
  parseFailures: number;
}

/** Internal bucket for aggregating deltas */
interface Bucket {
  source: Source;
  model: string;
  hourStart: string;
  tokens: TokenDelta;
}

/** Map Source type to short result key */
function sourceKey(source: Source): keyof SyncResult["sources"] {
  switch (source) {
    case "antigravity": return "antigravity";
    case "claude-code": return "claude";
    case "grok": return "grok";
    case "opencode": return "opencode";
    case "openclaw": return "openclaw";
    case "pi": return "pi";
    case "codex": return "codex";
    case "copilot-cli": return "copilotCli";
    case "hermes": return "hermes";
    case "workbuddy": return "workbuddy";
    default: {
      // Inactive sources (retired slugs, and any slug added to Source before
      // it gets a driver) reach here. This is runtime-only: unlike the
      // session-side switch, retired sources flow through the default case,
      // so `source` is not `never` and no compile-time exhaustiveness
      // assertion is possible here.
      throw new Error(`Inactive source: ${source}`);
    }
  }
}

/**
 * Copy the fingerprint's ctime/birthtime onto a cursor before it is persisted.
 * Fast-skip compares these once both sides carry them, so every cursor write
 * must stamp them or the file would keep being re-read on each sync.
 */
function stampCursorTimes<T extends FileCursorBase>(cursor: T, fingerprint: FileFingerprint): T {
  if (fingerprint.ctimeMs !== undefined) cursor.ctimeMs = fingerprint.ctimeMs;
  if (fingerprint.birthtimeMs !== undefined && fingerprint.birthtimeMs > 0) {
    cursor.birthtimeMs = fingerprint.birthtimeMs;
  }
  return cursor;
}

function emptyEpochCursor(
  _cursor: FileCursorBase & { offset: number },
  fingerprint: FileFingerprint,
): FileCursor {
  return stampCursorTimes(
    {
      inode: fingerprint.inode,
      mtimeMs: fingerprint.mtimeMs,
      size: 0,
      offset: 0,
      continuityAnchors: [],
      continuityBroken: undefined,
      updatedAt: new Date().toISOString(),
      seenIds: [],
      lastTotals: null,
      lastModel: null,
      scopeId: null,
    } as FileCursor,
    fingerprint,
  );
}

/**
 * True for a WorkBuddy cursor that is already at the empty epoch: it points at
 * byte 0 and its dedup ring is empty (or the `seenMessageIds` field is absent).
 * Such a cursor must NOT be rewritten by the fast-skip empty branch — rewriting
 * would drop the `seenMessageIds` field, whose absence is exactly what
 * `needsReplay()` keys on, so an always-empty file would alternate between
 * flagged and unflagged cursors and rescan on every other sync.
 *
 * Only WorkBuddy needs this guard: every other source's needsReplay field
 * (claude `seenIds`, codex `scopeId`) is WRITTEN by `emptyEpochCursor`, so
 * rewriting those stays unconditional and idempotent.
 */
function isWorkbuddyEmptyEpochCursor(cursor: FileCursorBase & { offset: number }): boolean {
  const c = cursor as { offset?: number; seenMessageIds?: unknown[] };
  return (c.offset ?? 0) === 0 && (c.seenMessageIds?.length ?? 0) === 0;
}

/**
 * Execute the sync operation: discover files, parse incrementally,
 * aggregate into half-hour buckets, and write to local queue.
 *
 * Pure logic — no CLI I/O. Receives all dependencies via options.
 */
export async function executeSync(opts: SyncOptions): Promise<SyncResult> {
  return withStateLock(opts.stateDir, async () => {
    await recoverSyncCommit(opts.stateDir, (message) => opts.onProgress?.({ source: "all", phase: "warn", message }));
    const internal: InternalSyncOptions = { ...opts };
    const retained = await readAntigravityBaseline(opts.stateDir, true, { tolerant: true });
    internal.previousAntigravityRecords = retained.filter((r) => r.source === "antigravity");
    internal.previousRetiredRecords = retained.filter((r) => isRetiredSource(r.source));
    // Read the cursor state once. It is the largest state file by far — a
    // heavy account's seenIds alone run to tens of MB — and both the
    // antigravity baseline here and the scan inside executeSyncInternal need
    // it. `preloadedCursors` is consumed exactly once, so the reset branches
    // below still re-read the state they just rewrote.
    const loadedCursors = await new CursorStore(opts.stateDir, { onDiscard: cursorDiscardWarning(opts) }).load();
    internal.previousAntigravityCursor = loadedCursors.antigravity;
    internal.preloadedCursors = loadedCursors;
    if (opts.antigravityDir) {
      try {
        const snapshot = await readAntigravitySource(opts.antigravityDir);
        const records = antigravityRecords(snapshot.deltas, opts.deviceId);
        let invalid = false;
        const verified = new Set<string>();
        planAccountingUpdates({ previous: [], before: [], after: records, deltas: snapshot.deltas,
          replay: true, deviceId: opts.deviceId, onWarning: () => { invalid = true; },
          onVerified: (key) => { verified.add(key); } });
        if (invalid || verified.size !== records.length) throw new Error("Invalid Antigravity accounting snapshot");
        internal.antigravitySnapshot = snapshot;
        const skippedAntigravity = snapshot.skipped;
        if (skippedAntigravity && (skippedAntigravity.steps > 0 || skippedAntigravity.sessions > 0 || skippedAntigravity.files > 0)) {
          opts.onProgress?.({ source: "antigravity", phase: "warn",
            message: `Skipped ${skippedAntigravity.steps} corrupt Antigravity step(s), ${skippedAntigravity.sessions} out-of-contract session(s) and ${skippedAntigravity.files} unreadable database file(s); their usage is not included and the raw database is untouched` });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || internal.previousAntigravityRecords.length ||
          internal.previousAntigravityCursor) {
          opts.onProgress?.({ source: "antigravity", phase: "warn",
            message: "Antigravity source unavailable or invalid; previous usage is preserved" });
        }
      }
    }
    return executeSyncInternal(internal);
  });
}

async function executeSyncInternal(opts: InternalSyncOptions): Promise<SyncResult> {
  let collected: { cursors: CursorState; paths: Set<string>; deltas: readonly ParsedDelta[] } | undefined;
  try {
    return await executeSyncScan({ ...opts,
      onCollected: (cursors, paths, deltas) => { collected = { cursors, paths, deltas }; } });
  } catch (error) {
    // A failure here never needs to move a cursor. commitSync stages its
    // journal before the first queue write, so either the journal exists —
    // then it is the replay boundary and the next run's recovery finishes the
    // commit (queue, ledgers and cursors together) — or nothing durable was
    // written at all: the parsed deltas exist only in memory, and the next run
    // re-reads the same bytes and rebuilds exactly these records (aggregation
    // is idempotent and every upload deduplicates on upsert).
    //
    // The old path advanced the scanned files' cursors whenever no journal was
    // pending. That is precisely the direction with nothing durable behind
    // them: a failure after the scan but before the commit — an unreadable
    // queue state file, a failed ledger merge — silently dropped that run's
    // new tokens and accounting rows for good.
    if (collected && !(await syncCommitPending(opts.stateDir).catch(() => true))) {
      opts.onProgress?.({ source: "all", phase: "warn",
        message: "Sync failed before committing; the files read in this run will be re-read on the next sync" });
    }
    throw error;
  }
}

async function executeSyncScan(opts: InternalSyncOptions & {
  onCollected: (cursors: CursorState, paths: Set<string>, deltas: readonly ParsedDelta[]) => void;
}): Promise<SyncResult> {
  const { stateDir, onProgress } = opts;

  const cursorStore = new CursorStore(stateDir, { onDiscard: cursorDiscardWarning(opts) });
  const queue = new LocalQueue(stateDir, opts.onCorruptLine);
  const evidenceQueue = new EvidenceQueue(stateDir);
  const priorEvidence = (await evidenceQueue.readFromOffset(0)).records;
  const priorAccounting = (await new AccountingQueue(stateDir).readFromOffset(0)).records;
  // Read the cursor state once: it is the largest state file by far, and the
  // caller may already have parsed it for the antigravity baseline. Consumed
  // exactly once so a reset-and-recurse still observes the rewritten file.
  const preloadedCursors = opts.preloadedCursors;
  opts.preloadedCursors = undefined;
  const loadedCursors = preloadedCursors ?? (await cursorStore.load());
  const cursors = Object.fromEntries(Object.entries(loadedCursors).filter(([key]) => key !== "zcodeSqlite")) as CursorState;
  const activePaths = [opts.claudeDir, opts.codexSessionsDir, ...(opts.multicaCodexDirs ?? []),
    opts.openCodeMessageDir, opts.openclawDir, opts.piSessionsDir, opts.copilotCliLogsDir,
    ...(opts.copilotCliOtelPaths ?? []), opts.grokLogsPath, opts.grokSessionsDir,
    ...(opts.workbuddyDirs ?? [])];
  cursors.files = Object.fromEntries(Object.entries(cursors.files).filter(([path]) => !isRetiredCursorPath(path, activePaths)));
  if (cursors.knownFilePaths) cursors.knownFilePaths = Object.fromEntries(Object.entries(cursors.knownFilePaths).filter(([path]) => !isRetiredCursorPath(path, activePaths)));
  if (cursors.knownDbSources) cursors.knownDbSources = Object.fromEntries(Object.entries(cursors.knownDbSources).filter(([key]) => key !== "zcodeSqlite"));

  // Migrate hermesSqlite from flat object (pre-multi-profile) to Record format.
  // Old cursors.json: { hermesSqlite: { sessionTotals: {...}, inode: N, updatedAt: "..." } }
  // New cursors.json: { hermesSqlite: { "default": { sessionTotals: {...}, ... } } }
  // Detection: if hermesSqlite exists and has `sessionTotals` at top level, it's old format.
  if (cursors.hermesSqlite && "sessionTotals" in cursors.hermesSqlite) {
    const oldCursor = cursors.hermesSqlite as unknown as HermesSqliteCursor;
    cursors.hermesSqlite = { default: oldCursor };
    onProgress?.({
      source: "hermes",
      phase: "warn",
      message: "Migrating Hermes cursor to multi-profile format",
    });
  }

  // Helper to check if hermesSqlite Record is effectively empty
  const isHermesCursorsEmpty = () => {
    if (!cursors.hermesSqlite) return true;
    return Object.keys(cursors.hermesSqlite).length === 0;
  };

  // Full-scan detection: if cursors were completely empty at start (first run
  // or after `pew reset`), all records represent the complete picture.
  const initialCursorEmpty =
    Object.keys(cursors.files).length === 0 &&
    !cursors.openCodeSqlite &&
    isHermesCursorsEmpty();

  // Token accounting schema upgrade (global): when any source changes how
  // TokenDeltas are normalized (e.g. inclusive → disjoint for codex /
  // copilot-cli / grok), replaying only new bytes would SUM-mix old and new
  // semantics. One-time wipe + full rescan overwrites the queue cleanly.
  if (
    !initialCursorEmpty &&
    (cursors.accountingSchemaVersion ?? 0) < ACCOUNTING_SCHEMA_VERSION
  ) {
    onProgress?.({
      source: "all",
      phase: "warn",
      message: `Token accounting schema v${ACCOUNTING_SCHEMA_VERSION} — one-time full rescan`,
    });
    const { records: previousQueueRecords } = await queue.readFromOffset(0);
    await cursorStore.save({
      version: 1,
      antigravity: opts.previousAntigravityCursor,
      accountingSchemaVersion: ACCOUNTING_SCHEMA_VERSION,
      files: {},
      knownFilePaths: {},
      knownDbSources: {},
      updatedAt: null,
    });
    return executeSyncInternal({
      ...opts,
      reconcilePreviousQueueRecords: previousQueueRecords,
    });
  }

  // Upgrade detection: cursors.json created before knownFilePaths was added
  // (pre-v1.6.0). We can't distinguish "cursor lost" from "new file" without
  // this field, so trigger a one-time full rescan to safely populate it.
  if (!initialCursorEmpty && !cursors.knownFilePaths) {
    onProgress?.({
      source: "all",
      phase: "warn",
      message: "Upgrading cursor format — one-time full rescan",
    });
    await cursorStore.save({
      version: 1,
      antigravity: opts.previousAntigravityCursor,
      accountingSchemaVersion: ACCOUNTING_SCHEMA_VERSION,
      files: {},
      updatedAt: null,
    });
    return executeSyncInternal(opts);
  }

  // Backfill knownDbSources for cursors created between v1.6.0 (added
  // knownFilePaths) and this fix (added knownDbSources).
  //
  // If any DB cursor (openCodeSqlite / hermesSqlite) still exists, we can
  // safely seed knownDbSources from it. If all cursors are already gone AND
  // other cursors exist (!initialCursorEmpty), we can't distinguish "never
  // used SQLite" from "cursor lost" — trigger full rescan to be safe.
  // If cursors are empty (first run / post-reset), {} is safe because
  // there's nothing to double-count.
  if (!cursors.knownDbSources) {
    const dbCursorsExist = cursors.openCodeSqlite || !isHermesCursorsEmpty();
    if (dbCursorsExist) {
      cursors.knownDbSources = {};
      if (cursors.openCodeSqlite) cursors.knownDbSources.openCodeSqlite = true;
      // Track each Hermes DB key (e.g. "hermesSqlite:default", "hermesSqlite:profiles/tomato")
      if (cursors.hermesSqlite) {
        for (const dbKey of Object.keys(cursors.hermesSqlite)) {
          cursors.knownDbSources[`hermesSqlite:${dbKey}`] = true;
        }
      }
    } else if (!initialCursorEmpty) {
      onProgress?.({
        source: "all",
        phase: "warn",
        message: "Upgrading cursor format (DB) — one-time full rescan",
      });
      await cursorStore.save({
        version: 1,
        antigravity: opts.previousAntigravityCursor,
        accountingSchemaVersion: ACCOUNTING_SCHEMA_VERSION,
        files: {},
        knownFilePaths: cursors.knownFilePaths,
        updatedAt: null,
      });
      return executeSyncInternal(opts);
    } else {
      cursors.knownDbSources = {};
    }
  }

  // Track whether a replay condition was detected during this scan.
  // Replay conditions include:
  //   1. File inode changed (file replaced/rotated) → driver reads from offset 0
  //   2. Cursor entry lost for a previously-scanned file → driver reads from 0
  //
  // In either case, the driver produces the full historical total for that
  // file. If we SUM this with the existing queue (which already contains
  // the same historical total), we get 2× inflation.
  //
  // When detected, we abort the current scan, clear all cursors, and
  // restart as a full scan (equivalent to `pew reset` + sync).
  let replayDetected = false;

  const allDeltas: ParsedDelta[] = [];
  const sourceCounts = { antigravity: opts.antigravitySnapshot?.deltas.length ?? 0, claude: 0, codex: 0, copilotCli: 0,  grok: 0, hermes: 0,   opencode: 0, openclaw: 0, pi: 0, workbuddy: 0,  };
  const filesScanned = { antigravity: opts.antigravitySnapshot?.dbCount ?? 0, claude: 0, codex: 0, copilotCli: 0,  grok: 0, hermes: 0,   opencode: 0, openclaw: 0, pi: 0, workbuddy: 0,  };
  const dbsScanned = { antigravity: opts.antigravitySnapshot?.dbCount ?? 0, opencode: 0, hermes: 0 };

  // Collect all discovered file paths (across all drivers) for knownFilePaths
  const discoveredFiles = new Set<string>();
  // Subset of discoveredFiles where the parse loop could NOT confirm a
  // valid cursor this run — either stat() failed before parse, or the
  // parser itself threw. We track failures (not successes) because
  // `shouldSkip` fast-skips already-up-to-date cursors without writing
  // them, and those should also count as "cursor is correct as of now".
  // discoveredFiles \ parseFailedPaths = cursor-valid paths for this run.
  const parseFailedPaths = new Set<string>();

  // Codex rescan health, consumed by the accounting-migration reconciliation
  // below. Codex only qualifies as "fully rescanned" when it discovered at
  // least one rollout and every one of them parsed cleanly.
  let codexFilesDiscovered = 0;
  let codexParseFailures = 0;

  // Build driver sets from options
  const { fileDrivers, dbDrivers } = createTokenDrivers(opts);

  // Shared state bag for cross-driver communication.
  //
  // Codex scope state is seeded from (and written back to) CursorState.codexScopes
  // rather than per-file cursors: a Goal continuation replays one cumulative
  // counter across many rollouts, and the rollout that first observed an edge is
  // routinely pruned before its siblings. Per-file storage lost the edge with the
  // file, so the next replay counted it again.
  const ctx: SyncContext = { collectAccounting: true, dirMtimes: cursors.dirMtimes, evidenceRecords: priorEvidence.filter((r) => r.device_id === opts.deviceId),
    accountingRecords: priorAccounting.filter((r) => r.device_id === opts.deviceId) };
  const persistedScopes = cursors.codexScopes ?? {};
  ctx.codexScopeTotals = new Map(
    Object.entries(persistedScopes)
      .filter((entry): entry is [string, { totals: TokenDelta; usageKeys: string[] }] =>
        entry[1].totals !== null,
      )
      .map(([scopeId, scope]) => [scopeId, scope.totals]),
  );
  ctx.codexSeenUsageKeys = new Map(
    Object.entries(persistedScopes).map(([scopeId, scope]) => [
      scopeId,
      new Set(scope.usageKeys),
    ]),
  );
  ctx.codexKnownScopes = Object.fromEntries(
    Object.entries(cursors.files).flatMap(([filePath, cursor]) => {
      const scopeId = (cursor as { scopeId?: string | null }).scopeId;
      return scopeId ? [[filePath, scopeId] as const] : [];
    }),
  );

  // Discovery options bag (drivers read their relevant directory)
  const discoverOpts = {
    claudeDir: opts.claudeDir,
    codexSessionsDir: opts.codexSessionsDir,
    multicaCodexDirs: opts.multicaCodexDirs,

    openCodeMessageDir: opts.openCodeMessageDir,
    openCodeDbPath: opts.openCodeDbPath,
    openclawDir: opts.openclawDir,
    piSessionsDir: opts.piSessionsDir,

    copilotCliLogsDir: opts.copilotCliLogsDir,
    copilotCliOtelPaths: opts.copilotCliOtelPaths,
    grokLogsPath: opts.grokLogsPath,
    grokSessionsDir: opts.grokSessionsDir,
    workbuddyDirs: opts.workbuddyDirs,
  };

  // ---------- Phase 1: File-based drivers (generic loop) ----------
  // dev:ino observed by this run's stat pass, so the prune below does not
  // stat every discovered file a second time.
  const liveIdentities = new Map<string, string>();
  // Paths whose advanced cursor has been handed over below. The scan reports
  // the set (with ctx state) to its caller after every file so a mid-scan
  // failure can persist it; see executeSyncInternal.
  const collectedPaths = new Set<string>();
  for (const driver of fileDrivers) {
    const key = sourceKey(driver.source);
    let skippedNoTimestamp = 0;

    onProgress?.({
      source: driver.source,
      phase: "discover",
      message: `Discovering ${driver.source} files...`,
    });

    // Discovery failure is a source-local problem: a vanished directory, an
    // unreadable SQLite file, a driver that hits an unexpected shape. Source
    // isolation means it may only cost this source's run, never the others',
    // and never the state of sources that already parsed.
    let files: string[];
    try {
      files = await driver.discover(discoverOpts, ctx);
    } catch (err) {
      onProgress?.({
        source: driver.source,
        phase: "warn",
        message: `Skipping ${driver.source}: discovery failed (${err instanceof Error ? err.message : String(err)})`,
      });
      continue;
    }
    filesScanned[key] = files.length;
    for (const f of files) discoveredFiles.add(f);

    // Optional pre-loop hook: let the driver lift persisted per-file state
    // (dedup rings, etc.) into ctx before any file is fast-skipped. Without
    // this, an unchanged file's cursor never contributes to cross-file
    // dedup on this sync run.
    driver.preload?.(cursors.files, ctx);

    // Pre-loop replay scan: some cursor formats (e.g. legacy Claude entries
    // without a seenIds ring) require a full-sync restart before ANY of
    // this driver's files are touched. Checking inside the per-file loop
    // would be too late — an unchanged legacy file hits fast-skip and
    // never gets to needsReplay, but its stale cursor still poisons dedup
    // for the driver's OTHER files during this run.
    //
    // IMPORTANT: only inspect paths discovered by THIS driver (`files`).
    // Using the global `discoveredFiles` set would pass Claude cursors to
    // codex.needsReplay (and vice versa) and false-trigger full rescans.
    if (!initialCursorEmpty && driver.needsReplay) {
      const ownedFiles = new Set(files);
      for (const [path, cursor] of Object.entries(cursors.files)) {
        if (!ownedFiles.has(path)) continue;
        if (driver.needsReplay(cursor as FileCursorBase)) {
          replayDetected = true;
          onProgress?.({
            source: driver.source,
            phase: "warn",
            message: `Legacy cursor for ${path} — restarting as full scan`,
          });
          break;
        }
      }
      if (replayDetected) break;
    }

    // Build the discover message from what THIS run skipped. The old metric
    // was Object.keys(ctx.dirMtimes).length — the persisted map of every
    // tracked directory — so a heavy install that skipped one directory of
    // sixty announced "60 dirs skipped" every sync. ctx.mtimeSkippedDirs is
    // exactly what the driver's discovery did not enter this round.
    const skippedDirs = driver.source === "opencode"
      ? ctx.mtimeSkippedDirs?.length ?? 0
      : 0;
    const parseMsg = driver.source === "opencode" && skippedDirs > 0
      ? `Parsing ${files.length} ${driver.source} files (${skippedDirs} dirs skipped)...`
      : `Parsing ${files.length} ${driver.source} files...`;

    onProgress?.({
      source: driver.source,
      phase: "parse",
      total: files.length,
      message: parseMsg,
    });
    if (driver.source === "codex") codexFilesDiscovered += files.length;

    for (let i = 0; i < files.length; i++) {
      const filePath = files[i];
      let st: Awaited<ReturnType<typeof stat>>;
      try {
        st = await stat(filePath);
      } catch (err) {
        // File vanished or became unreadable between discover and stat. Track
        // as failed so the post-loop cursor bookkeeping treats it the same as
        // a parse throw: do NOT mark it freshly-synced (would seed a
        // known-only stale entry). The skip is announced: a sync that read
        // nothing because of it must not look like a quiet no-op (#711).
        parseFailedPaths.add(filePath);
        if (driver.source === "codex") codexParseFailures++;
        onProgress?.({
          source: driver.source,
          phase: "warn",
          message: `Skipping ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      const fingerprint: FileFingerprint = {
        inode: st.ino,
        mtimeMs: st.mtimeMs,
        size: st.size,
        ctimeMs: st.ctimeMs,
        ...(Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0
          ? { birthtimeMs: st.birthtimeMs }
          : {}),
      };
      liveIdentities.set(filePath, `${st.dev}:${st.ino}`);

      const cursor = cursors.files[filePath] as FileCursorBase | undefined;
      const offsetCursor = isOffsetCursor(cursor) ? cursor : undefined;
      const poisonedOffset =
        !!offsetCursor && offsetCursor.offset > fingerprint.size;

      // Fast skip: file unchanged since last cursor?
      // A cursor whose offset is already past EOF is never unchanged — the
      // next pass must run continuity instead of refreshing a poisoned offset.
      if (!poisonedOffset && driver.shouldSkip(cursor, fingerprint)) {
        // Legacy migration: a cursor written before ctime/birthtime tracking
        // still fast-skips on inode+mtime+size; stamp the new fields from the
        // stat we just took so the hardened comparison applies from now on.
        if (
          cursor &&
          ((cursor.ctimeMs === undefined && fingerprint.ctimeMs !== undefined) ||
            (cursor.birthtimeMs === undefined &&
              fingerprint.birthtimeMs !== undefined &&
              fingerprint.birthtimeMs > 0))
        ) {
          cursors.files[filePath] = stampCursorTimes(cursor, fingerprint) as FileCursor;
        }
        if (
          offsetCursor &&
          usesJsonlOffsetResume(driver.source, filePath) &&
          fingerprint.size === 0
        ) {
          // shouldSkip() matched, so the cursor's size already equals this 0-byte
          // file's size — the cursor is already at the empty-epoch state. For
          // WorkBuddy specifically, leave an already-empty cursor alone: its
          // `seenMessageIds` field is deliberately absent at the empty epoch, and
          // rewriting it every sync would alternately strip and restore that
          // field, making `needsReplay()` clear every cursor and rescan on every
          // other sync (a full-rescan oscillation for a file that stays empty).
          // Other sources rewrite unconditionally, as before.
          if (driver.source !== "workbuddy" || !isWorkbuddyEmptyEpochCursor(offsetCursor)) {
            cursors.files[filePath] = emptyEpochCursor(offsetCursor, fingerprint);
          }
          onProgress?.({
            source: driver.source,
            phase: "parse",
            current: i + 1,
            total: files.length,
          });
          continue;
        }
        if (
          offsetCursor &&
          usesJsonlOffsetResume(driver.source, filePath) &&
          (!offsetCursor.continuityAnchors ||
            offsetCursor.continuityAnchors.length === 0)
        ) {
          try {
            const stamped = await readContinuityAnchors(
              filePath,
              offsetCursor.offset,
            );
            if (stamped && stamped.length > 0) {
              offsetCursor.continuityAnchors = stamped;
              cursors.files[filePath] = stampCursorTimes(offsetCursor as FileCursor, fingerprint);
            }
          } catch {
            // Best-effort migration; a later changed-file pass will retry.
          }
        }
        onProgress?.({
          source: driver.source,
          phase: "parse",
          current: i + 1,
          total: files.length,
        });
        continue;
      }

      // Detect replay conditions that would cause SUM inflation:
      //
      // 1. Inode change: file was replaced/rotated → driver replays from 0.
      // 2. Cursor entry lost: the cursor for a previously-scanned file was
      //    deleted or corrupted → driver treats it as new and reads from 0.
      //
      // (A third condition — driver-declared legacy replay — is checked
      // BEFORE this loop, in the pre-loop replay scan above, because an
      // unchanged legacy cursor would fast-skip and never reach here.)
      //
      // Condition 2 uses `knownFilePaths` to distinguish "cursor lost for a
      // known file" (replay risk) from "genuinely new file" (safe to SUM).
      //
      // In both cases, SUM'ing a full replay with the existing queue would
      // double-count. Abort and restart as full scan.
      if (!initialCursorEmpty) {
        if (cursor && (cursor.inode !== fingerprint.inode || isInodeReused(cursor, fingerprint))) {
          replayDetected = true;
          onProgress?.({
            source: driver.source,
            phase: "warn",
            message:
              cursor.inode !== fingerprint.inode
                ? `File inode changed for ${filePath} — restarting as full scan`
                : `File replaced (inode reused) for ${filePath} — restarting as full scan`,
          });
          break;
        }
        if (!cursor && cursors.knownFilePaths?.[filePath]) {
          // Already replayed once and the rescan still could not read it:
          // an unchanged file would fail the same way, so leave its carried
          // rows alone (never a SUM) until it changes or the window passes.
          const deferred = cursors.replayDeferred?.[filePath];
          if (deferred && deferred.fingerprint === fingerprintKey(fingerprint)
            && Date.now() - deferred.at < REPLAY_DEFER_TTL_MS) {
            onProgress?.({
              source: driver.source,
              phase: "warn",
              message: `Skipping ${filePath}: it could not be re-read by a full scan and is unchanged; its carried records stay as they are`,
            });
            continue;
          }
          replayDetected = true;
          onProgress?.({
            source: driver.source,
            phase: "warn",
            message: `Cursor entry lost for known file ${filePath} — restarting as full scan`,
          });
          break;
        }
      }

      // Same-inode JSONL trim/rewrite: rebase to the last proven record
      // instead of SUM-replaying a retained tail or wiping every source.
      const jsonlSource = usesJsonlOffsetResume(driver.source, filePath);
      if (offsetCursor && jsonlSource && fingerprint.size === 0) {
        // Same guard as the fast-skip empty branch: a WorkBuddy cursor that is
        // already at the empty epoch must not be rewritten, or a file that
        // stays 0 bytes while its mtime changes would alternate its
        // `seenMessageIds` field and rescan every other sync. A real truncation
        // (cursor.size > 0 -> 0) still has a non-empty ring/offset, so it is
        // rewritten as before.
        if (driver.source !== "workbuddy" || !isWorkbuddyEmptyEpochCursor(offsetCursor)) {
          cursors.files[filePath] = emptyEpochCursor(offsetCursor, fingerprint);
        }
        continue;
      }

      const resume = driver.resumeState(cursor, fingerprint);
      let continuityOpts: {
        filePath: string;
        fileSize: number;
        cursorSize: number;
        offset: number;
        anchors: ContinuityAnchor[] | undefined;
      } | null = null;
      let continuityStart = 0;
      let continuityAction: "append" | "rebase" | null = null;
      if (offsetCursor && jsonlSource) {
        const jsonlCursor = offsetCursor;
        continuityOpts = {
          filePath,
          fileSize: fingerprint.size,
          cursorSize: jsonlCursor.size,
          offset: jsonlCursor.offset,
          anchors: jsonlCursor.continuityAnchors,
        };
        const decision = await resolveJsonlContinuity(continuityOpts);
        if (decision.action === "skip") {
          const parked = Math.min(jsonlCursor.offset, fingerprint.size);
          let stamped: ContinuityAnchor[] | null = null;
          try {
            stamped = await readContinuityAnchors(filePath, parked);
          } catch {
            stamped = null;
          }
          if (stamped && stamped.length > 0 && parked < fingerprint.size) {
            continuityOpts = {
              filePath,
              fileSize: fingerprint.size,
              cursorSize: parked,
              offset: parked,
              anchors: stamped,
            };
            applyResumeStartOffset(resume, parked);
            continuityStart = parked;
            continuityAction = "append";
          } else {
            onProgress?.({
              source: driver.source,
              phase: "warn",
              message: `JSONL log continuity lost for ${driver.source}; skipping ${filePath} to avoid double-counting`,
            });
            let eofAnchors = stamped;
            if (parked !== fingerprint.size) {
              try {
                eofAnchors = await readContinuityAnchors(
                  filePath,
                  fingerprint.size,
                );
              } catch {
                eofAnchors = stamped;
              }
            }
            cursors.files[filePath] = stampCursorTimes(
              {
                ...jsonlCursor,
                inode: fingerprint.inode,
                mtimeMs: fingerprint.mtimeMs,
                size: fingerprint.size,
                offset: fingerprint.size,
                continuityAnchors: eofAnchors ?? [],
                continuityBroken: true,
                updatedAt: new Date().toISOString(),
              } as FileCursor,
              fingerprint,
            );
            continue;
          }
        } else {
          applyResumeStartOffset(resume, decision.startOffset);
          continuityStart = decision.startOffset;
          continuityAction = decision.action;
        }
      }
      if (jsonlSource) applyResumeEndBound(resume, fingerprint.size);

      const parseFile = () =>
        driver.parse(filePath, resume, ctx).catch((err: unknown) => {
          onProgress?.({
            source: driver.source,
            phase: "warn",
            message: `Skipping ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
          });
          return null;
        });

      let result: Awaited<ReturnType<typeof driver.parse>> | null;
      let built: FileCursor;
      if (jsonlSource) {
        const sharedSnapshot = snapshotJsonlSharedState(ctx, filePath);
        const startOffset = continuityOpts
          ? continuityStart
          : "startOffset" in resume && typeof resume.startOffset === "number"
            ? resume.startOffset
            : 0;
        const stable = await parseStableJsonlFile({
          filePath,
          startOffset,
          snapshotSize: fingerprint.size,
          confirm: continuityOpts && continuityAction
            ? async () => {
                const again = await resolveJsonlContinuity(continuityOpts);
                return again.action === continuityAction
                  && again.startOffset === continuityStart;
              }
            : undefined,
          parse: parseFile,
          buildCursor: (parsed) =>
            driver.buildCursor(fingerprint, parsed, cursor) as FileCursor,
          onFailure: (reason) => {
            onProgress?.({
              source: driver.source,
              phase: "warn",
              message: `Skipping ${filePath}: ${reason}`,
            });
          },
        });
        if (!stable) {
          restoreJsonlSharedState(ctx, sharedSnapshot);
          parseFailedPaths.add(filePath);
          if (driver.source === "codex") codexParseFailures++;
          continue;
        }
        result = stable.result;
        built = stable.cursor;
      } else {
        result = await parseFile();
        if (!result) {
          parseFailedPaths.add(filePath);
          if (driver.source === "codex") codexParseFailures++;
          continue;
        }
        built = driver.buildCursor(fingerprint, result, cursor) as FileCursor;
      }
      cursors.files[filePath] = stampCursorTimes(built, fingerprint);
      // The file reads again: any deferral from an earlier failed rescan is
      // stale, and a later failure must take the replay instead of skipping.
      if (cursors.replayDeferred?.[filePath]) {
        cursors.replayDeferred = Object.fromEntries(
          Object.entries(cursors.replayDeferred).filter(([path]) => path !== filePath),
        );
      }
      collectedPaths.add(filePath);
      // Hand the live cursor object and the path set over, not a copy: a copy
      // per file is O(files²) on a large state directory, and the caller only
      // needs a snapshot once, if the run fails.
      opts.onCollected(cursors, collectedPaths, allDeltas);

      // Collect deltas
      appendAll(allDeltas, result.deltas);
      sourceCounts[key] += result.deltas.length;
      skippedNoTimestamp += result.skippedNoTimestamp ?? 0;

      onProgress?.({
        source: driver.source,
        phase: "parse",
        current: i + 1,
        total: files.length,
      });
    }

    if (skippedNoTimestamp > 0) {
      onProgress?.({
        source: driver.source,
        phase: "warn",
        message: `Skipped ${skippedNoTimestamp} ${driver.source} token events whose timestamp is missing; the raw logs are untouched`,
      });
    }

    // A driver that failed to parse a discovered file must not stamp the
    // directory whose mtime gates discovery. Without this, the file cursor
    // stays unwritten but the directory mtime is persisted, so an in-place
    // repair never re-discovers the file and its usage is lost. Restore the
    // prior mtimes for directories holding this driver's failed paths; the
    // next sync re-enters them. Only files this driver listed can fail here,
    // so the un-stamp never reaches another source's directories.
    if (driver.source === "opencode" && ctx.dirMtimes && parseFailedPaths.size > 0) {
      const priorDirMtimes = (cursors.dirMtimes ?? {}) as Record<string, number>;
      const failedDirs = new Set(files.filter((f) => parseFailedPaths.has(f)).map((f) => dirname(f)));
      for (const dir of failedDirs) {
        if (!(dir in ctx.dirMtimes)) continue;
        const prior = priorDirMtimes[dir];
        if (prior !== undefined) ctx.dirMtimes[dir] = prior;
        else ctx.dirMtimes = Object.fromEntries(Object.entries(ctx.dirMtimes).filter(([key]) => key !== dir));
      }
    }

    // Post-parse hook (e.g. OpenCode JSON deposits messageKeys into ctx)
    driver.afterAll?.(cursors.files, ctx);

    // If inode change detected in inner loop, break outer driver loop too
    if (replayDetected) break;
  }

  // ---------- Replay condition → full rescan restart ----------
  // A file inode change or lost cursor entry means the driver would replay
  // from offset 0, but we're in incremental mode — SUM'ing would inflate.
  // Strategy: clear all cursors and restart as a clean full scan.
  if (replayDetected) {
    onProgress?.({
      source: "all",
      phase: "warn",
      message: "Replay condition detected — clearing cursors and restarting full scan",
    });
    // Keep the knownFilePaths memory: the rescan below replaces what it can
    // see, but a source that is invisible for the whole rescan keeps its
    // carried rows with no cursor. Dropping the markers here would make the
    // next incremental run treat those files as brand new and SUM their
    // whole history (prune keeps the markers when the path merely cannot be
    // examined, EACCES/EIO, and only drops them on ENOENT).
    await cursorStore.save({
      version: 1,
      antigravity: opts.previousAntigravityCursor,
      accountingSchemaVersion: ACCOUNTING_SCHEMA_VERSION,
      files: {},
      knownFilePaths: cursors.knownFilePaths,
      updatedAt: null,
    });
    return executeSyncInternal({ ...opts, replayRestart: true });
  }

  // ---------- Phase 2: DB-based drivers ----------
  // SQLite warning paths are handled at the orchestrator level because:
  // - "SQLite not available": registry doesn't create a driver (no openMessageDb/openHermesDb)
  // - "Failed to open": factory returns null, driver would silently return empty
  // We pre-probe the factory here to emit warnings BEFORE running the driver,
  // avoiding the need for double-open detection after the fact.
  let activeDbDrivers = dbDrivers;

  // The prior queue rows, read once: a DB driver that fails (or is dropped by
  // the pre-checks below) leaves its old rows behind as carried records, and
  // the guards need to know whether this source has such rows.
  const priorQueueRows = initialCursorEmpty
    ? (await queue.readFromOffset(0)).records
    : [];

  // Database sources the pre-checks drop this run. A dropped driver never
  // reaches driver.run(), so the catch that marks a carried source known
  // cannot fire either; the marking block after the pre-checks closes that.
  const filteredDbSources: Array<{ key: string; source: "opencode" | "hermes"; name: string }> = [];
  // Sources whose database coverage this run is incomplete for (a database
  // was dropped by a pre-check or its run() threw). A full scan of such a
  // source sees only part of its cumulative tables, so its buckets must not
  // replace richer carried ones.
  const incompleteDbSources = new Set<Source>();

  // OpenCode pre-check
  if (opts.openCodeDbPath) {
    const dbStat = await stat(opts.openCodeDbPath).catch(() => null);
    if (!dbStat) {
      // Nothing on disk: running the driver would return an empty cursor and
      // still be counted as one scanned DB in the summary. The Hermes
      // pre-check below already drops its missing databases this way.
      activeDbDrivers = activeDbDrivers.filter((d) => d.source !== "opencode");
      filteredDbSources.push({ key: "openCodeSqlite", source: "opencode", name: "OpenCode SQLite" });
      incompleteDbSources.add("opencode");
    } else {
      if (!opts.openMessageDb) {
        // Case 1: DB file exists but SQLite adapter is missing (native module not available)
        onProgress?.({
          source: "opencode-sqlite",
          phase: "discover",
          message: "Checking OpenCode SQLite database...",
        });
        onProgress?.({
          source: "opencode-sqlite",
          phase: "warn",
          message: `OpenCode SQLite database found at ${opts.openCodeDbPath} but SQLite is not available — SQLite token data will NOT be synced`,
        });
        // Skip only OpenCode driver, keep other DB drivers (e.g. Hermes)
        activeDbDrivers = activeDbDrivers.filter((d) => d.source !== "opencode");
        filteredDbSources.push({ key: "openCodeSqlite", source: "opencode", name: "OpenCode SQLite" });
        incompleteDbSources.add("opencode");
      } else {
        // Case 2: Both provided — pre-probe if factory returns null
        const handle = opts.openMessageDb(opts.openCodeDbPath);
        if (!handle) {
          onProgress?.({
            source: "opencode-sqlite",
            phase: "discover",
            message: "Checking OpenCode SQLite database...",
          });
          onProgress?.({
            source: "opencode-sqlite",
            phase: "warn",
            message: `Failed to open OpenCode SQLite database at ${opts.openCodeDbPath} — SQLite token data will NOT be synced`,
          });
          // Skip only OpenCode driver, keep other DB drivers (e.g. Hermes)
          activeDbDrivers = activeDbDrivers.filter((d) => d.source !== "opencode");
          filteredDbSources.push({ key: "openCodeSqlite", source: "opencode", name: "OpenCode SQLite" });
          incompleteDbSources.add("opencode");
        } else {
          handle.close();
        }
      }
    }
  }

  // Hermes pre-check: validate all Hermes DBs (default + profiles)
  // Build a list of valid DB paths for filtering drivers
  const validHermesDbKeys = new Set<string>();
  const allHermesDbs: Array<{ dbPath: string; dbKey: string }> = [];
  if (opts.hermesDbPath) {
    allHermesDbs.push({ dbPath: opts.hermesDbPath, dbKey: "default" });
  }
  if (opts.hermesProfileDbPaths) {
    appendAll(allHermesDbs, opts.hermesProfileDbPaths);
  }

  for (const { dbPath, dbKey } of allHermesDbs) {
    const dbStat = await stat(dbPath).catch(() => null);
    if (dbStat) {
      if (!opts.openHermesDb) {
        // Case 1: DB file exists but SQLite adapter is missing
        onProgress?.({
          source: "hermes",
          phase: "warn",
          message: `Hermes SQLite database found at ${dbPath} but SQLite is not available — Hermes token data will NOT be synced`,
        });
        // Don't add to validHermesDbKeys - driver will be filtered out
      } else {
        // Case 2: Both provided — pre-probe if factory returns null
        const handle = opts.openHermesDb(dbPath);
        if (!handle) {
          onProgress?.({
            source: "hermes",
            phase: "warn",
            message: `Failed to open Hermes SQLite database at ${dbPath} — Hermes token data will NOT be synced`,
          });
          // Don't add to validHermesDbKeys - driver will be filtered out
        } else {
          handle.close();
          validHermesDbKeys.add(dbKey);
        }
      }
    }
  }

  // Filter out Hermes drivers that failed pre-check
  activeDbDrivers = activeDbDrivers.filter((d) => {
    if (d.source !== "hermes") return true;
    // Hermes drivers have dbKey property
    const hermesDriver = d as typeof d & { dbKey?: string };
    return hermesDriver.dbKey && validHermesDbKeys.has(hermesDriver.dbKey);
  });
  for (const { dbKey } of allHermesDbs) {
    if (!validHermesDbKeys.has(dbKey)) {
      filteredDbSources.push({ key: `hermesSqlite:${dbKey}`, source: "hermes", name: `Hermes SQLite (${dbKey})` });
      incompleteDbSources.add("hermes");
    }
  }

  // A dropped driver leaves its carried rows without a cursor. Mark the
  // source known so the first run that can read the database again takes
  // the "cursor entry lost" replay (a replace). Unmarked, that run has no
  // cursor AND no guard: it reads the whole cumulative table from a zero
  // baseline and SUMs it onto the carried rows — a local doubling the
  // server's absolute upsert cannot undo.
  if (initialCursorEmpty) {
    for (const { key, source, name } of filteredDbSources) {
      if (!priorQueueRows.some((record) => record.source === source)) continue;
      const knownDb: Record<string, true> = cursors.knownDbSources ?? {};
      knownDb[key] = true;
      cursors.knownDbSources = knownDb;
      onProgress?.({
        source,
        phase: "warn",
        message: `Carried records for ${name} are kept while it cannot be read; the next sync that can read it will replace them instead of adding to them`,
      });
    }
    // Hermes profile databases are discovered only when their state.db still
    // exists at scan time, so a profile that was missing during this loss
    // fetch has no key to mark. Remember the source itself: the next run that
    // sees a Hermes database without a cursor replays (a replace) instead of
    // reading the whole cumulative table from a zero baseline and SUMming it
    // onto the carried rows. It also marks the source incomplete for this
    // scan: an undiscovered profile may share a bucket with a readable
    // database, and that partial aggregate must not overwrite the carried
    // bucket. The wildcard is only dropped once a replay has rebuilt every
    // Hermes bucket — that is, when no carried Hermes row remains.
    if (priorQueueRows.some((record) => record.source === "hermes")) {
      incompleteDbSources.add("hermes");
      const knownDb: Record<string, true> = cursors.knownDbSources ?? {};
      if (!knownDb["hermesSqlite:*"]) {
        knownDb["hermesSqlite:*"] = true;
        cursors.knownDbSources = knownDb;
        onProgress?.({
          source: "hermes",
          phase: "warn",
          message: "A Hermes database may be missing from this scan; any database that appears without a cursor will be re-read as a full scan before its rows are trusted",
        });
      }
    }
  }

  for (const driver of activeDbDrivers) {
    const key = sourceKey(driver.source);
    const isOpenCode = driver.source === "opencode";
    const isHermes = driver.source === "hermes";

    // For Hermes, extract dbKey from the driver instance
    const hermesDbKey = isHermes
      ? (driver as typeof driver & { dbKey: string }).dbKey
      : null;

    // Display name for progress messages
    const displayName = isOpenCode
      ? "OpenCode SQLite"
      : hermesDbKey
        ? `Hermes SQLite (${hermesDbKey})`
        : isHermes
          ? "Hermes SQLite"
            : `${driver.source} SQLite`;

    onProgress?.({
      source: driver.source,
      phase: "discover",
      message: `Checking ${displayName} database...`,
    });

    // Get previous cursor based on driver type
    let prevCursor: unknown;
    if (isOpenCode) {
      prevCursor = cursors.openCodeSqlite;
    } else if (isHermes && hermesDbKey) {
      // Hermes uses Record<dbKey, HermesSqliteCursor>
      prevCursor = cursors.hermesSqlite?.[hermesDbKey];

    }

    // Detect DB cursor loss (parallel to file-based knownFilePaths logic):
    // If the DB was previously synced (tracked in knownDbSources) but the
    // cursor entry is missing, the driver will replay from rowId 0 — SUM'ing
    // that with the existing queue would double-count. Trigger full rescan.
    const dbSourceKey = isOpenCode
      ? "openCodeSqlite"
      : isHermes
        ? `hermesSqlite:${hermesDbKey}`
          : `${driver.source}Sqlite`;

    // The wildcard stands for profile databases that path discovery could not
    // see during a cursor-loss fetch; it is as much a "previously synced"
    // marker as a concrete key.
    const knownByWildcard = isHermes && cursors.knownDbSources?.["hermesSqlite:*"];
    const knownDbSource = Boolean(cursors.knownDbSources?.[dbSourceKey] || knownByWildcard);
    // A database the previous full scan could not read is not retried while
    // it stays unchanged — incremental runs used to get this bound, but a
    // database-only install never leaves the full-scan mode, so its retries
    // were unbounded.
    const driverPath = driver.dbPath;
    const deferEntry = !prevCursor && driverPath ? cursors.replayDeferred?.[driverPath] : undefined;
    if (knownDbSource && deferEntry && driverPath
      && deferEntry.fingerprint === await databaseFingerprint(driverPath)
      && Date.now() - deferEntry.at < REPLAY_DEFER_TTL_MS) {
      // Same bound as files: a database the previous rescan could not read
      // is not retried on every run while it stays unchanged. The skip is a
      // partial-coverage scan like any failed read, so the source's carried
      // buckets must keep their values — without the mark the fresh
      // aggregate of the readable databases would replace them.
      incompleteDbSources.add(driver.source);
      onProgress?.({
        source: driver.source,
        phase: "warn",
        message: `Skipping ${displayName}: it could not be re-read by a full scan and is unchanged; its carried records stay as they are`,
      });
      continue;
    }
    if (!initialCursorEmpty && !prevCursor && knownDbSource) {
      onProgress?.({
        source: driver.source,
        phase: "warn",
        message: `${displayName} cursor entry lost — restarting as full scan`,
      });
      await cursorStore.save({
        version: 1,
        antigravity: opts.previousAntigravityCursor,
        accountingSchemaVersion: ACCOUNTING_SCHEMA_VERSION,
        files: {},
        knownFilePaths: cursors.knownFilePaths,
        updatedAt: null,
      });
      // This rescan IS the replay the carried rows were owed. Flagging it
      // lets a database that still cannot be read here write the deferral
      // window; without it every later run repeated the whole rescan.
      return executeSyncInternal({ ...opts, replayRestart: true });
    }

    let result: Awaited<ReturnType<typeof driver.run>>;
    try {
      result = await driver.run(prevCursor, ctx);
    } catch (err) {
      onProgress?.({
        source: driver.source,
        phase: "warn",
        message: `Skipping ${displayName}: ${err instanceof Error ? err.message : String(err)}`,
      });
      incompleteDbSources.add(driver.source);
      // This source produced no cursor, so its full-scan rows were carried.
      // The next incremental run would read it from its zero baseline (the
      // whole cumulative table) and SUM that onto the carried row. Mark it
      // known so that run takes the clear-and-rescan (a replace) instead.
      if (initialCursorEmpty) {
        const carriedForSource = priorQueueRows.some((record) => record.source === driver.source);
        if (carriedForSource) {
          // A failed read opens the deferral window regardless of whether the
          // pass followed a replay: a locked database must not re-run the
          // whole scan every sync, and a database-only install never leaves
          // the full-scan mode to reach the incremental check.
          if (driverPath) {
            const deferred: Record<string, { fingerprint: string; at: number }> = { ...(cursors.replayDeferred ?? {}) };
            deferred[driverPath] = { fingerprint: await databaseFingerprint(driverPath), at: Date.now() };
            cursors.replayDeferred = deferred;
          }
          const knownDb: Record<string, true> = cursors.knownDbSources ?? {};
          knownDb[dbSourceKey] = true;
          cursors.knownDbSources = knownDb;
        }
      }
      continue; // Skip this DB source, continue with others
    }

    // Forward non-fatal warnings from the driver. Adapter never emits without a run() call, so this runs
    // after the try/catch above.
    for (const w of result.warnings ?? []) {
      onProgress?.({
        source: driver.source,
        phase: "warn",
        message: w,
      });
    }

    // Detect DB inode change (same logic as file drivers)
    const dbCursor = result.cursor as { inode?: number };
    if (
      !initialCursorEmpty &&
      prevCursor &&
      dbCursor.inode !== undefined &&
      (prevCursor as { inode?: number }).inode !== undefined &&
      dbCursor.inode !== (prevCursor as { inode?: number }).inode
    ) {
      onProgress?.({
        source: driver.source,
        phase: "warn",
        message: `${displayName} inode changed — restarting full scan`,
      });
      await cursorStore.save({
        version: 1,
        antigravity: opts.previousAntigravityCursor,
        accountingSchemaVersion: ACCOUNTING_SCHEMA_VERSION,
        files: {},
        knownFilePaths: cursors.knownFilePaths,
        updatedAt: null,
      });
      // The cleared cursors make this rescan the replay the carried rows
      // were owed: a file that still fails here must open the deferral
      // window (see the parseFailedPaths merge), exactly as the file-replay
      // and DB-cursor-lost restarts do.
      return executeSyncInternal({ ...opts, replayRestart: true });
    }

    // Write cursor back to the correct field
    if (isOpenCode) {
      cursors.openCodeSqlite = result.cursor as CursorState["openCodeSqlite"];
    } else if (isHermes && hermesDbKey) {
      // Initialize hermesSqlite Record if needed
      if (!cursors.hermesSqlite) {
        cursors.hermesSqlite = {};
      }
      cursors.hermesSqlite[hermesDbKey] = result.cursor as HermesSqliteCursor;

    }

    // Track this DB source as "previously synced" for cursor-loss detection
    const knownDb: Record<string, true> = cursors.knownDbSources ?? {};
    knownDb[dbSourceKey] = true;
    cursors.knownDbSources = knownDb;

    appendAll(allDeltas, result.deltas);
    sourceCounts[key] += result.deltas.length;
    if (key === "opencode" || key === "hermes") {
      dbsScanned[key] += 1;
    }

    const dedupSkipped = Math.max(0, result.rowCount - result.deltas.length);
    onProgress?.({
      source: driver.source,
      phase: "parse",
      message: `Parsed ${result.deltas.length} deltas from ${result.rowCount} SQLite rows${dedupSkipped > 0 ? ` (${dedupSkipped} deduped)` : ""}`,
    });
  }

  // Persist context state
  cursors.dirMtimes = ctx.dirMtimes;

  // Cursor-valid set for this run: paths discovery surfaced that ALSO
  // produced (or already had) a valid cursor — i.e. neither stat-failed
  // nor parse-threw. This is the set whose inodes are safe to seed the
  // alias-detection liveInodes with and whose entries are safe to record
  // in knownFilePaths.
  const cursorValidPaths = new Set<string>();
  for (const fp of discoveredFiles) {
    if (!parseFailedPaths.has(fp)) cursorValidPaths.add(fp);
  }

  // Merge into knownFilePaths only the paths that actually produced a
  // cursor this run. Recording every *discovered* path would leak a
  // known-only entry every time a parser throws after stat — sync.ts's
  // cursor-loss detection (`!cursor && knownFilePaths[path]`) would
  // then trigger a spurious full rescan the next time that path
  // reappears in discovery.
  //
  // There is one exception — a path a FULL scan failed to parse while that
  // scan still CARRIED prior queue rows it could not reproduce. The decision
  // needs the queue contents, so it is made below once `carriedRecords` is
  // known (see the `parseFailedPaths` merge there). Recording it routes the
  // next run through the "cursor entry lost" replay check — a clear-and-
  // rescan, never a SUM — instead of letting a recovered file be read from
  // offset 0 as "brand new" on top of the carried row.
  const knownMerged: Record<string, true> = { ...(cursors.knownFilePaths ?? {}) };
  for (const fp of cursorValidPaths) knownMerged[fp] = true;
  cursors.knownFilePaths = knownMerged;

  // Alias + missing prune. See pruneAliasCursors() for the full keep/drop
  // rule and the rationale for each branch. Short version:
  //   - alias removal collapses pre-#154 Multica codex-home/sessions
  //     symlink paths to their canonical equivalents.
  //   - missing removal stops cursors.json from growing unboundedly with
  //     entries for rotated/deleted files (the PR #152 bloat case).
  //   - both leave OpenCode mtime-skipped cursors and inode-replacement
  //     replay detection alone.
  //
  // The prune pass needs to know two related-but-different things:
  //   1. Which paths' inodes should seed the liveInodes set for alias
  //      detection — only cursorValidPaths, so a parse-failed path's
  //      inode doesn't accidentally evict its own cursor as a "self alias".
  //   2. Which paths the parse loop already touched and must NOT be
  //      misclassified as alias/missing — the wider `discoveredFiles`,
  //      so a mid-flight cursor whose parse threw is kept untouched.
  //
  // OpenCode-specific: `ctx.mtimeSkippedDirs` lists session directories
  // the OpenCode driver intentionally did not enter this run because
  // their mtime was unchanged. Their per-message cursors are still
  // valid; we protect them so the prune pass doesn't stat() every
  // single message file (heavy installs have 66K+ message files).
  const pruned = await pruneAliasCursors(
    cursors.files,
    cursorValidPaths,
    cursors.knownFilePaths,
    {
      protectedPrefixes: ctx.mtimeSkippedDirs,
      inDiscoveryPaths: discoveredFiles,
      liveIdentities,
    },
  );
  cursors.files = pruned.cursorFiles;
  cursors.knownFilePaths = pruned.knownFilePaths ?? cursors.knownFilePaths;
  for (const err of pruned.statErrors) {
    onProgress?.({
      source: "all",
      phase: "warn",
      message: `Keeping cursor for ${err.path} (stat failed: ${err.message})`,
    });
  }

  // Persist Codex scope state. Keyed by scope, so it survives the prune above
  // dropping whichever rollout happened to observe an edge first. Scopes no
  // longer referenced by any surviving cursor are dropped so the file cannot
  // grow without bound.
  //
  // HONEST SCOPE for that bound: dropping a scope whose rollouts were all
  // deleted means a later rollout forked from that thread invents
  // `parentThreadId` as a fresh scope with an empty edge set and re-counts the
  // parent's cumulative rows (the driver's knownThreadScopes cache can only
  // climb through cursors that still exist). The trigger is narrow — every
  // rollout of the thread deleted, then a fork — and the alternative is a
  // state file that never shrinks, which the comment above chose against.
  const liveScopes = new Set(
    Object.values(cursors.files).flatMap((cursor) => {
      const scopeId = (cursor as { scopeId?: string | null }).scopeId;
      return scopeId ? [scopeId] : [];
    }),
  );
  if (liveScopes.size > 0) {
    const codexScopes: Record<string, CodexScopeState> = {};
    for (const scopeId of liveScopes) {
      codexScopes[scopeId] = {
        totals: ctx.codexScopeTotals?.get(scopeId) ?? null,
        usageKeys: [...(ctx.codexSeenUsageKeys?.get(scopeId) ?? [])],
      };
    }
    cursors.codexScopes = codexScopes;
  } else {
    cursors.codexScopes = undefined;
  }

  // ---------- Aggregate into half-hour buckets ----------
  onProgress?.({
    source: "all",
    phase: "aggregate",
    message: `Aggregating ${allDeltas.length} deltas into buckets...`,
  });

  const buckets = new Map<string, Bucket>();

  // A delta whose timestamp has no uploadable bucket (unparseable, or an
  // expanded-year value the wire contract rejects) used to be skipped with a
  // bare `continue`: the cursor still advanced past the bytes, so those tokens
  // were gone and nothing said so. The scan cannot repair the line, but it can
  // count it and say it — the same treatment the evidence projection gets.
  let unuploadableTokenTimestamps = 0;
  for (const delta of allDeltas) {
    if (delta.evidence) continue;
    const hourStart = toUtcHalfHourStart(delta.timestamp);
    if (!hourStart || !isValidIsoInstant(hourStart)) {
      unuploadableTokenTimestamps++;
      continue;
    }

    const bk = bucketKey(delta.source, delta.model, hourStart);
    let bucket = buckets.get(bk);
    if (!bucket) {
      bucket = {
        source: delta.source,
        model: delta.model,
        hourStart,
        tokens: emptyTokenDelta(),
      };
      buckets.set(bk, bucket);
    }
    addTokens(bucket.tokens, delta.tokens);
  }

  // ---------- Write to queue ----------
  const records: QueueRecord[] = [];
  for (const bucket of buckets.values()) {
    const totalTokens =
      bucket.tokens.inputTokens +
      bucket.tokens.cachedInputTokens +
      bucket.tokens.outputTokens +
      bucket.tokens.reasoningOutputTokens;

    records.push({
      source: bucket.source,
      model: bucket.model,
      hour_start: bucket.hourStart,
      device_id: opts.deviceId,
      input_tokens: bucket.tokens.inputTokens,
      cached_input_tokens: bucket.tokens.cachedInputTokens,
      output_tokens: bucket.tokens.outputTokens,
      reasoning_output_tokens: bucket.tokens.reasoningOutputTokens,
      total_tokens: totalTokens,
    });
  }

  // Accounting-schema migrations overwrite buckets that still exist, but a
  // bucket the corrected scan no longer produces needs an explicit zero-value
  // tombstone — the ingest worker upserts with overwrite semantics, so a key
  // that is simply absent keeps its stale (inflated) server row forever.
  //
  // Deliberately narrow, because "absent from this scan" is NOT the same claim
  // as "this history is wrong":
  //
  //   - Only `codex` rows. v2 corrects Codex's Goal-counter accounting and
  //     nothing else; zeroing Claude/Gemini/Copilot rows whose raw logs the
  //     user has since rotated away would destroy correct, already-uploaded
  //     history.
  //   - Only when Codex was fully rescanned this run: discovery walked every
  //     directory under its roots, found at least one rollout, and every
  //     discovered rollout parsed. A missing $CODEX_HOME, an unmounted volume,
  //     an unreadable day directory, or a mid-scan read error all present as
  //     "fewer buckets produced", which must never be read as "delete the
  //     history". Directory-walk errors are swallowed by design so one bad
  //     subtree cannot fail a sync, hence the explicit completeness flag.
  //
  // Residual, accepted: a Codex hour whose rollouts were pruned before the
  // migration is zeroed rather than left at its v1 value. That value is known
  // to be inflated (v1 re-counted each file's whole cumulative total), so zero
  // is the closer of the two available answers.
  const codexFullyRescanned =
    codexFilesDiscovered > 0 &&
    codexParseFailures === 0 &&
    ctx.codexDiscoveryComplete === true;
  if (initialCursorEmpty && opts.reconcilePreviousQueueRecords && codexFullyRescanned) {
    const recordKey = (record: QueueRecord) =>
      `${record.source}|${record.model}|${record.hour_start}|${record.device_id}`;
    const currentKeys = new Set(records.map(recordKey));

    for (const previous of opts.reconcilePreviousQueueRecords) {
      if (previous.source !== "codex") continue;
      if (previous.device_id !== opts.deviceId) continue;
      const key = recordKey(previous);
      if (currentKeys.has(key)) continue;

      records.push({
        ...previous,
        input_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
      });
      currentKeys.add(key);
    }
  }
  // A zeroed token bucket without a matching zero accounting snapshot leaves
  // the server's stored basis non-zero while the token side says 0, and every
  // later replay of that annotation is answered `base_mismatch` — permanently.
  // The antigravity path gets its tombstones from the partition; the codex
  // reconciliation above only rewrites `records`, so its zeroed buckets get
  // their own zero-value deltas here (no evidence identity → aggregate group).
  const codexReconcileDeltas: ParsedDelta[] = [];
  if (initialCursorEmpty && opts.reconcilePreviousQueueRecords && codexFullyRescanned) {
    const zeroed = new Set(records.filter((record) => record.total_tokens === 0 && record.source === "codex")
      .map(tokenRecordKey));
    const seen = new Set<string>();
    for (const previous of opts.reconcilePreviousQueueRecords) {
      if (previous.source !== "codex" || previous.device_id !== opts.deviceId) continue;
      const key = tokenRecordKey(previous);
      if (!zeroed.has(key) || seen.has(key) || previous.total_tokens === 0) continue;
      seen.add(key);
      codexReconcileDeltas.push({ source: "codex", model: previous.model, timestamp: previous.hour_start,
        tokens: emptyTokenDelta(),
        accounting: inclusiveAccounting(emptyTokenDelta(),
          { input: 0, read: 0, write: 0, output: 0, reasoning: 0 },
          { origin: "codex:reconcile", model: previous.model, aggregate: true }) });
    }
  }

  // Project only the evidence events the wire contract can express, and do it
  // here — before any queue or cursor write — so one corrupt log line costs one
  // event instead of the whole tool: the event is dropped with a warning and
  // the cursor moves past it (the raw log is untouched).
  //
  // Two gates, deliberately in this order. `toEvidenceRecord` throws on shapes
  // the ledger cannot hold at all, and an uncaught throw here used to discard
  // every source's results for the run while the cursor never advanced, so it
  // repeated forever. `evidenceRecordRejection` then applies the *upload*
  // bounds, which the projection intentionally does not: it keeps whatever the
  // raw log said (a saved row above the bound must not wedge the ledger's own
  // read path for someone who already has one). Without this second gate an
  // over-bound counter becomes durable state that can never upload — the
  // upload filter drops it and advances past it, but `pew reset` never clears
  // this ledger, so the same row warned on every drain for the life of the
  // machine. Refusing it at scan time is the only point that can.
  const evidenceRecords: EvidenceRecord[] = [];
  let unprojectableEvidence = 0;
  for (const delta of allDeltas) {
    if (!delta.evidence) continue;
    try {
      const record = toEvidenceRecord(delta, opts.deviceId);
      if (evidenceRecordRejection(record) !== null) { unprojectableEvidence++; continue; }
      evidenceRecords.push(record);
    }
    catch { unprojectableEvidence++; }
  }
  if (unprojectableEvidence > 0) {
    onProgress?.({ source: "all", phase: "warn",
      message: `Skipped ${unprojectableEvidence} usage evidence events that cannot pass the upload contract; the usage itself is not included` });
  }
  if (unuploadableTokenTimestamps > 0) {
    onProgress?.({ source: "all", phase: "warn",
      message: `Skipped ${unuploadableTokenTimestamps} token events whose timestamp cannot be turned into an uploadable hour bucket; the raw log is untouched, so the loss is reparable only at the source` });
  }

  const { records: oldRecords } = await queue.readFromOffset(0);
  const retiredRecords = opts.previousRetiredRecords ?? [];
  // A full scan is authoritative only when it actually scanned something.
  // Cursors can be empty without a reset: pruneAliasCursors drops every
  // cursor whose path no longer stats (an unmounted volume, a moved data
  // dir), so the NEXT run looks like a first run. If that run discovers
  // nothing either, replacing the queue with "what the scan found" (nothing)
  // silently destroys pending un-uploaded records — the same raw data would
  // not reproduce them while the source is still missing. Keep the queue and
  // let the full scan overwrite it once a source is actually reachable.
  //
  // `retiredRecords` is read back from queue.jsonl, not from this scan, so it
  // must not count as evidence: a queue that happens to hold a retired-source
  // row would otherwise make an empty scan authoritative and drop the active
  // records sitting next to it. An Antigravity snapshot with no database at
  // all is the same shape — the directory exists but holds no history — and
  // must not authorise replacing the queue either.
  const fullScanFoundData =
    records.length > 0 || (opts.antigravitySnapshot != null && opts.antigravitySnapshot.dbCount > 0);
  // A full scan is authoritative only for the buckets it actually produced.
  // Cursor pruning can empty `cursors.files` while a source's raw logs are gone
  // and its queue rows are still the last (possibly un-uploaded) copy of that
  // usage; another, cursor-less source (Antigravity keeps its cursor outside
  // `cursors.files`) then makes the scan look non-empty and the old rows were
  // dropped. Keep every prior active-source bucket this scan did not
  // reproduce — for sources the scan skipped entirely (their raw data is
  // unavailable) and for rotated files of a source it did read (absence is
  // not a removal; corrections arrive as zero-value records, which win here).
  // Antigravity and retired rows have their own partitions.
  const carriedByKey = new Map<string, QueueRecord>();
  for (const record of oldRecords) carriedByKey.set(tokenRecordKey(record), record);
  const scannedKeys = new Set(records.map(tokenRecordKey));
  // A full scan of a source whose database coverage was incomplete (a
  // database dropped by a pre-check, or one whose read threw) only sees part
  // of that source's cumulative totals. Its aggregate for a bucket that also
  // has a carried row must not replace that row: 5000 from the readable
  // database would overwrite the 5200 the previous complete scan produced,
  // and the server would permanently show the shortfall until every database
  // is readable again. Keep the carried bucket; the next complete scan
  // replaces it.
  let keptPreviousBuckets = 0;
  // Sources with at least one bucket whose carried value survived this scan.
  // The bucket is not in carriedRecords (its key was scanned), so the
  // Hermes wildcard clear below must consult this set too.
  const keptCarriedSources = new Set<string>();
  const effectiveRecords = initialCursorEmpty && incompleteDbSources.size > 0
    ? records.map((record) => {
        if (!incompleteDbSources.has(record.source)) return record;
        const carried = carriedByKey.get(tokenRecordKey(record));
        // A partial scan can only under-see a source — it never invents
        // usage — but the databases it did read may have grown. Adopt the
        // larger value, the same rule the Antigravity partition uses for a
        // partial snapshot, so real growth is not dropped along with the
        // shrink this keeps out.
        if (!carried || record.total_tokens > carried.total_tokens) return record;
        keptPreviousBuckets++;
        keptCarriedSources.add(record.source);
        return carried;
      })
    : records;
  if (keptPreviousBuckets > 0) {
    onProgress?.({
      source: "all",
      phase: "warn",
      message: `${keptPreviousBuckets} bucket(s) keep their previous totals because a database could not be read in this full scan`,
    });
  }
  const carriedRecords = initialCursorEmpty
    ? oldRecords.filter((record) => record.source !== "antigravity" &&
      !isRetiredSource(record.source) && !scannedKeys.has(tokenRecordKey(record))) : [];
  // A full scan that failed to parse a file leaves that file's prior queue
  // rows behind as `carriedRecords`, and the file gets no cursor. Without a
  // marker, the next INCREMENTAL run sees a cursor-less path it has never
  // heard of, treats it as brand new, reads it from offset 0 and SUMs its
  // history on top of the carried row — permanent inflation the server
  // upsert cannot undo. Record the failed path so that run takes the
  // "cursor entry lost" replay (clear-and-rescan, a replace) instead.
  //
  // Gated on carried rows actually existing: when the scan carried nothing
  // (the `2296daab` first-sync case, PR #152's spurious-rescan loop), the
  // queue holds no row of its own for the failed file, and its later
  // successful read as a genuinely new file is the correct SUM. The gate is
  // conservative across sources — any carried rows mark every failed path,
  // including a file whose own source carried nothing; over-marking costs
  // one extra full rescan, while under-marking would SUM-inflate.
  if (initialCursorEmpty && carriedRecords.length > 0 && parseFailedPaths.size > 0) {
    // Only a full pass that FOLLOWED a replay opens the deferral window: it
    // already paid the clear-and-rescan for these files. An initial full
    // scan still owes one replay before repeats may be skipped.
    const deferred: Record<string, { fingerprint: string; at: number }> = { ...(cursors.replayDeferred ?? {}) };
    const now = Date.now();
    for (const fp of parseFailedPaths) {
      cursors.knownFilePaths = { ...(cursors.knownFilePaths ?? {}), [fp]: true };
      if (!opts.replayRestart) continue;
      const st = await stat(fp).catch(() => null);
      if (st) deferred[fp] = { fingerprint: fingerprintKey({ inode: st.ino, mtimeMs: st.mtimeMs, size: st.size }), at: now };
    }
    if (opts.replayRestart) cursors.replayDeferred = deferred;
    onProgress?.({ source: "all", phase: "warn",
      message: `A full scan carried queue rows for ${parseFailedPaths.size} file(s) it could not re-read; the next sync will rescan instead of adding to them` });
  }
  let finalRecords = initialCursorEmpty
    ? (fullScanFoundData ? [...effectiveRecords, ...carriedRecords, ...retiredRecords] : undefined)
    : records.length > 0 ? aggregateRecords([...oldRecords, ...records]) : undefined;
  const previousAntigravity = opts.previousAntigravityRecords ?? [];
  const freshAntigravity = opts.antigravitySnapshot
    ? antigravityRecords(opts.antigravitySnapshot.deltas, opts.deviceId) : null;
  // Antigravity is a snapshot-replacement source: a bucket absent from this
  // scan is normally a removed step and its queue row must zero out. That
  // inference is only valid for a complete snapshot. Skipped corrupt steps, an
  // out-of-contract session, an unreadable database file and an empty database
  // directory beside real history all mean "this run did not see everything";
  // treating the missing buckets as removed would overwrite already-uploaded
  // usage with zeros — permanently for a file that stays unreadable.
  const antigravitySkipped = opts.antigravitySnapshot?.skipped;
  const antigravityEmptyDir = opts.antigravitySnapshot?.dbCount === 0 && previousAntigravity.length > 0;
  const allowAntigravityRemovals = !antigravityEmptyDir &&
    !(antigravitySkipped && (antigravitySkipped.steps > 0 || antigravitySkipped.sessions > 0 || antigravitySkipped.files > 0));
  if (antigravityEmptyDir && opts.antigravitySnapshot) {
    onProgress?.({ source: "antigravity", phase: "warn",
      message: "No Antigravity databases found beside previous usage; keeping the previous totals until the source is reachable again" });
  }
  const antigravity = replaceAntigravityPartition(previousAntigravity, finalRecords ?? oldRecords,
    freshAntigravity, opts.deviceId, { allowRemovals: allowAntigravityRemovals });
  if (finalRecords || antigravity.changedKeys.length || previousAntigravity.length && initialCursorEmpty) {
    finalRecords = antigravity.records;
  }
  if (previousAntigravity.length && finalRecords && records.length === 0 && antigravity.changedKeys.length === 0 &&
    accountingJson([...finalRecords].sort((a, b) => tokenRecordKey(a).localeCompare(tokenRecordKey(b)))) ===
    accountingJson([...oldRecords].sort((a, b) => tokenRecordKey(a).localeCompare(tokenRecordKey(b))))) {
    finalRecords = undefined;
  }
  cursors.antigravity = opts.antigravitySnapshot
    ? { dbCount: opts.antigravitySnapshot.dbCount, updatedAt: new Date().toISOString() }
    : opts.previousAntigravityCursor;
  const accountingWarnings = new Set<string>();
  const verifiedAccountingKeys = new Set<string>();
  const onVerified = (key: string) => { verifiedAccountingKeys.add(key); };
  const onAccountingWarning = (source: string) => accountingWarnings.add(source);
  const accounting = planAccountingUpdates({ previous: priorAccounting, before: oldRecords, after: finalRecords ?? oldRecords,
    deltas: allDeltas, replay: initialCursorEmpty, deviceId: opts.deviceId, onWarning: onAccountingWarning, onVerified });
  if (ctx.accountingSnapshots?.length) {
    const current = [...new Map([...priorAccounting, ...accounting].map((r) => [accountingKey(r), r])).values()];
    appendAll(accounting, planAccountingUpdates({ previous: current, before: [], after: finalRecords ?? oldRecords,
      deltas: ctx.accountingSnapshots, replay: true, deviceId: opts.deviceId, onWarning: onAccountingWarning, onVerified }));
  }
  if (codexReconcileDeltas.length) {
    const current = [...new Map([...priorAccounting, ...accounting].map((r) => [accountingKey(r), r])).values()];
    appendAll(accounting, planAccountingUpdates({ previous: current, before: [], after: finalRecords ?? oldRecords,
      deltas: codexReconcileDeltas, replay: true, deviceId: opts.deviceId, onWarning: onAccountingWarning, onVerified }));
  }
  if (opts.antigravitySnapshot) {
    const tombstoneDeltas: ParsedDelta[] = antigravity.tombstones.map((r) => {
      const tokens = emptyTokenDelta();
      return { source: "antigravity", model: r.model, timestamp: r.hour_start, tokens,
        accounting: inclusiveAccounting(tokens, { input: 0, read: 0, write: 0, output: 0, reasoning: 0 },
          { origin: "antigravity:step", model: r.model, aggregate: true }) };
    });
    appendAll(accounting, planAccountingUpdates({ previous: priorAccounting, before: [], after: antigravity.records,
      deltas: [...opts.antigravitySnapshot.deltas, ...tombstoneDeltas], replay: true,
      deviceId: opts.deviceId, onWarning: onAccountingWarning, onVerified }));
  }
  for (const source of accountingWarnings) onProgress?.({ source, phase: "warn", message: "Some accounting details are unavailable; original usage is preserved" });

  // ---------- Write to queue (overwrite, not append) ----------
  // Design note: this is O(total_queue) not O(delta), which is intentional.
  //
  // Records are aggregated buckets keyed by (source, model, hour_start,
  // device_id).  Practical size is bounded: ~tools × models × hours × devices,
  // typically a few hundred rows (<1 MB) for a single user.  The overwrite +
  // offset-reset pattern guarantees idempotent upload: the server upserts via
  // ON CONFLICT … DO UPDATE SET, so re-sending the full queue is safe and
  // ensures eventual consistency even if a previous upload was partial.
  //
  // Full scan (empty cursors): records are the complete picture from all log
  // files → overwrite queue entirely (discard any stale accumulated values).
  //
  // Incremental (cursors exist): records are deltas since last sync → SUM
   // with existing queue contents to accumulate across multiple sync cycles
   // that haven't been uploaded yet.
   //
   // Dirty-key tracking: each branch saves the set of bucket keys that were
   // modified in this sync cycle. The upload engine uses dirtyKeys to filter
   // which records actually need sending, avoiding full re-upload on every sync.
  let dirtyKeys: string[] | undefined;
  if (initialCursorEmpty) {
    // All records are dirty (fresh full scan). Carried rows were never
    // replaced by this scan, so they keep their pending upload intent.
    const newKeys = [...effectiveRecords, ...carriedRecords].map(tokenRecordKey);
    dirtyKeys = [...new Set(newKeys)];
  } else if (records.length > 0) {
    // Incremental with new data: SUM with existing queue records
    // Union new bucket keys into existing dirtyKeys
    const newKeys = records.map(
      (r) => `${r.source}|${r.model}|${r.hour_start}|${r.device_id}`,
    );
    const existingDirty = (await queue.loadDirtyKeys()) ?? [];
    const unionSet = new Set([...existingDirty, ...newKeys]);
    dirtyKeys = [...unionSet];
  }
  if (finalRecords) {
    const savedDirty = await queue.loadDirtyKeys();
    // A state file without dirtyKeys is in legacy offset mode: loadDirtyKeys()
    // is undefined, not []; reading `await queue.loadOffset()` on an undefined
    // value threw "value is not iterable" here, AFTER the cursors were already
    // advanced in memory, so the commit never happened and every later sync
    // re-read the same bytes. Recovered by falling back to the records past
    // the persisted offset.
    const legacyOffset = savedDirty === undefined ? await queue.loadOffset() : 0;
    const previousDirty = savedDirty ?? (await queue.readFromOffset(legacyOffset)).records.map(tokenRecordKey);
    const antigravityKeys = new Set([...previousAntigravity, ...retiredRecords].map(tokenRecordKey));
    const retainedDirty = previousDirty.filter((key) => antigravityKeys.has(key));
    const finalKeys = new Set(finalRecords.map(tokenRecordKey));
    const pending = initialCursorEmpty ? retainedDirty : previousDirty.filter((key) => finalKeys.has(key));
    dirtyKeys = [...new Set([...(dirtyKeys ?? previousDirty), ...pending, ...antigravity.changedKeys])];
    if (initialCursorEmpty) dirtyKeys = dirtyKeys.filter((key) => !antigravityKeys.has(key) ||
      retainedDirty.includes(key) || antigravity.changedKeys.includes(key));
  }
  // else: incremental with no new data — skip queue write entirely
  // to preserve the upload offset and dirtyKeys (Bug B: re-marking uploaded records)

  // ---------- Save cursor state AFTER queue ----------
  // A durable absolute commit is recovered before the next parse or upload.
  // A crash between queue and cursor replacement cannot replay additive deltas.
  // The wildcard only bridges the gap between a loss fetch that could not see
  // every profile and the replay it forces. It may only be dropped when that
  // replay rebuilt every Hermes bucket: a profile still missing here had its
  // rows carried (in carriedRecords, or kept in place by the substitution
  // above — its key was scanned but its value came from the carry), and
  // dropping the marker would let its return SUM its cumulative table on top
  // of them.
  if (opts.replayRestart && cursors.knownDbSources?.["hermesSqlite:*"] &&
    !carriedRecords.some((record) => record.source === "hermes") &&
    !keptCarriedSources.has("hermes")) {
    cursors.knownDbSources = Object.fromEntries(
      Object.entries(cursors.knownDbSources).filter(([key]) => key !== "hermesSqlite:*"),
    );
  }
  cursors.accountingSchemaVersion = ACCOUNTING_SCHEMA_VERSION;
  cursors.updatedAt = new Date().toISOString();
  await commitSync(stateDir, { version: 1, records: finalRecords, dirtyKeys, evidence: evidenceRecords, accounting,
    replay: initialCursorEmpty, preserveAccountingSources: ["antigravity", ...RETIRED_SOURCES], cursors },
    (message) => onProgress?.({ source: "all", phase: "warn", message }));

  const parseFailures = parseFailedPaths.size;
  onProgress?.({
    source: "all",
    phase: "done",
    message:
      parseFailures > 0
        ? `Synced ${allDeltas.length + (opts.antigravitySnapshot?.deltas.length ?? 0)} events → ${records.length} records (${parseFailures} file${parseFailures === 1 ? "" : "s"} failed)`
        : `Synced ${allDeltas.length + (opts.antigravitySnapshot?.deltas.length ?? 0)} events → ${records.length} records`,
  });

  return {
    accountingKeys: [...verifiedAccountingKeys].sort(),
    totalDeltas: allDeltas.length + (opts.antigravitySnapshot?.deltas.length ?? 0),
    totalRecords: records.length + evidenceRecords.length + (freshAntigravity?.length ?? 0),
    sources: sourceCounts,
    filesScanned,
    dbsScanned,
    parseFailures,
  };
}
