/**
 * CLI session upload command — sends local session queue records to the pew SaaS.
 *
 * Thin wrapper around the generic upload engine with session-specific
 * preprocessing (deduplication: keep only latest snapshot per session_key).
 */

import { SessionQueue } from "../storage/session-queue.js";
import { withStateLock } from "../storage/state-lock.js";
import { sessionRecordRejection } from "../utils/ingest-contract.js";
import { isRetiredSource } from "../utils/retired-sources.js";
import type { OnCorruptLine } from "../storage/base-queue.js";
import { createUploadEngine } from "./upload-engine.js";
import type {
  UploadResult,
  UploadProgressEvent,
} from "./upload-engine.js";
import type { SessionQueueRecord } from "@pew/core";

// ---------------------------------------------------------------------------
// Types (re-exported for backward compatibility)
// ---------------------------------------------------------------------------

export interface SessionUploadOptions {
  /** Directory for config file and queue state */
  stateDir: string;
  /** Base URL of the pew SaaS */
  apiUrl: string;
  /** Whether dev mode is active (uses config.dev.json) */
  dev?: boolean;
  /** Injected fetch (for testing) */
  fetch: typeof globalThis.fetch;
  /** Max records per API request (default: 50) */
  batchSize?: number;
  /** Max retries per batch on 5xx (default: 2) */
  maxRetries?: number;
  /** Base retry delay in ms (default: 1000, doubled each retry) */
  retryDelayMs?: number;
  /** Progress callback */
  onProgress?: (event: SessionUploadProgressEvent) => void;
  /** CLI version string for server-side version gate */
  clientVersion?: string;
  /** Callback invoked when a corrupted JSONL line is found in the queue */
  onCorruptLine?: OnCorruptLine;
}

type SessionUploadProgressEvent = UploadProgressEvent;
export type SessionUploadResult = UploadResult;

// ---------------------------------------------------------------------------
// Pre-dedup — keep only the latest snapshot per session_key
// ---------------------------------------------------------------------------

/**
 * Unlike token's aggregateRecords() which SUMS, session dedup
 * keeps only the LATEST snapshot per session_key.
 *
 * This ensures idempotent uploads: re-scanning the same session
 * files produces the same final result after server-side monotonic
 * upsert (WHERE julianday(excluded.snapshot_at) >= julianday(session_records.snapshot_at)).
 */
export function deduplicateSessionRecords(
  records: SessionQueueRecord[],
): SessionQueueRecord[] {
  if (records.length === 0) return [];

  // An unparseable snapshot_at (a hand-edited or torn queue row) must never
  // win the dedupe: Date.parse gives NaN, every comparison against NaN is
  // false, and the corrupt row would be rejected by the ingest contract and
  // take the valid snapshot down with it when the batch is compacted.
  const snapshotInstant = (value: string): number => {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
  };

  const map = new Map<string, SessionQueueRecord>();
  for (const r of records) {
    const existing = map.get(r.session_key);
    // Compare instants, not strings: ISO variants of different precision and
    // offset sort inconsistently ("...15:00:00+08:00" > "...12:00:00Z" despite
    // being five hours earlier).
    if (!existing || snapshotInstant(r.snapshot_at) >= snapshotInstant(existing.snapshot_at)) {
      map.set(r.session_key, r);
    }
  }
  return [...map.values()];
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export async function executeSessionUpload(opts: SessionUploadOptions): Promise<SessionUploadResult> {
  return withStateLock(opts.stateDir, () => sessionUploadLocked(opts));
}

async function sessionUploadLocked(
  opts: SessionUploadOptions,
): Promise<SessionUploadResult> {
  const queue = new SessionQueue(opts.stateDir, opts.onCorruptLine);

  const engine = createUploadEngine<SessionQueueRecord>({
    queue,
    endpoint: "/api/ingest/sessions",
    entityName: "session records",
    preprocess: deduplicateSessionRecords,
    recordKey: (record) => record.session_key,
    rejectRecord: sessionRecordRejection,
    trackUploadTarget: true,
    // The worker answers 200 even when its upsert guard refused a key that a
    // different source already owns (session_records is keyed by user +
    // session_key). Counting that as applied would advance the cursor and let
    // compaction drop the snapshot — the update would be lost for good. The
    // receipt names refused keys so they stay pending, like the token
    // endpoint's dropped_devices. Sessions carry no device id, so revocation
    // semantics do not apply here.
    validateResponse: (body, batch) => {
      const value = body as { ingested?: unknown; refused_session_keys?: unknown } | null;
      if (typeof value?.ingested !== "number") return "Server did not acknowledge the session records";
      if (!Array.isArray(value.refused_session_keys) || value.refused_session_keys.length === 0) return null;
      const refused = new Set(
        value.refused_session_keys.filter((key): key is string => typeof key === "string"),
      );
      const keys = batch.filter((record) => refused.has(record.session_key)).map((record) => record.session_key);
      if (keys.length !== refused.size) return "Server refused session keys this batch did not carry";
      return {
        keys,
        reason: "a session key in this batch is already owned by a different source on the server",
      };
    },
  });

  const result = await engine.execute(opts);
  // The ledger is append-only; without post-drain compaction it grows
  // without bound (docs/23-session-queue-growth.md). Retired-source rows
  // stay in Pew's own queue on purpose — their collectors no longer replay
  // them, so `pew reset` rebuilds the backlog from these rows alone. A drain
  // that left refused keys pending must not compact: the cursor is past them,
  // and their snapshots exist nowhere else.
  if (result.success && !result.refused) await queue.compact((record) => isRetiredSource(record.source));
  return result;
}
