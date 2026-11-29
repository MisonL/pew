import { readFile, writeFile, appendFile, rename, open } from "node:fs/promises";
import { join } from "node:path";
import { ensureSecureDir } from "./secure-mkdir.js";

/** Optional callback invoked when a corrupted JSONL line is skipped */
export type OnCorruptLine = (line: string, error: unknown) => void;

/** Persisted state for a queue (stored in the state JSON file) */
export interface QueueState {
  /** Byte offset into the queue file — records before this have been uploaded */
  offset: number;
  /**
   * Bucket keys that were modified since the last successful upload.
   *
   * - `undefined` → legacy state file (pre-dirty-keys), upload engine falls
   *   back to offset-based behavior.
   * - `[]` → nothing changed since last upload.
   * - `["source|model|hour|device", ...]` → only these buckets need uploading.
   */
  dirtyKeys?: string[];
  /**
   * Origin the queue was last drained to. The queue and this state file are
   * shared across hosts, so a pending backlog goes to whichever host the next
   * upload names; recording the previous target lets a host switch be
   * surfaced as a warning instead of silently re-routing pending records.
   */
  lastUploadTarget?: string;
}

/**
 * Generic append-only JSONL queue with byte-offset tracking.
 *
 * Records are stored as newline-delimited JSON. A separate state file
 * tracks how far the upload cursor has progressed (in bytes).
 *
 * Bug fixes over the original LocalQueue/SessionQueue:
 * - readFromOffset uses Buffer slicing (byte offset) instead of String.slice
 *   (character offset), which broke on non-ASCII content.
 * - Per-line JSON.parse error handling: corrupted lines are skipped instead
 *   of blocking all subsequent records.
 */
export class BaseQueue<T> {
  readonly queuePath: string;
  private readonly statePath: string;
  private readonly dir: string;
  private readonly onCorruptLine?: OnCorruptLine;

  constructor(
    storeDir: string,
    queueFile: string,
    stateFile: string,
    onCorruptLine?: OnCorruptLine,
  ) {
    this.dir = storeDir;
    this.queuePath = join(storeDir, queueFile);
    this.statePath = join(storeDir, stateFile);
    this.onCorruptLine = onCorruptLine;
  }

  /** Ensure the directory exists with secure permissions */
  private async ensureDir(): Promise<void> {
    await ensureSecureDir(this.dir, { recursive: true });
  }

  /**
   * Terminate a torn tail before an append.
   *
   * A crash or ENOSPC mid-append can leave the file ending in a partial line
   * without its `\n`. Appending directly would merge the fragment and the
   * next complete record into one unparsable line, silently losing a record
   * that was never torn. One byte read decides it; the happy path adds
   * nothing.
   */
  private async separator(): Promise<string> {
    // Only a missing file means "nothing to separate from": the directory is
    // created by the caller before any append, so ENOENT is the normal first
    // append. Any other open failure (EACCES on a read-only state dir, EMFILE)
    // must not be read as an empty file — that silently merges the new record
    // into a torn tail.
    const handle = await open(this.queuePath, "r").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (handle === null) return "";
    try {
      const { size } = await handle.stat();
      if (size === 0) return "";
      const buf = Buffer.alloc(1);
      await handle.read(buf, 0, 1, size - 1);
      return buf[0] === 0x0a ? "" : "\n";
    } finally {
      await handle.close();
    }
  }

  /** Append a single record to the queue */
  async append(record: T): Promise<void> {
    await this.ensureDir();
    await appendFile(this.queuePath, `${await this.separator()}${JSON.stringify(record)}\n`);
  }

  /** Append multiple records to the queue in a single write */
  async appendBatch(records: T[]): Promise<void> {
    if (records.length === 0) return;
    await this.ensureDir();
    const data = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
    await appendFile(this.queuePath, `${await this.separator()}${data}`);
  }

  /**
   * Atomically overwrite the queue with new records (write tmp → rename).
   *
   * This replaces the entire queue file contents. Empty array clears the file.
   * The atomic write-then-rename prevents partial reads if the process crashes
   * mid-write.
   *
   * Returns the byte length of the rewritten file so a compaction can keep
   * the cursor at the same end-of-file position it implies.
   */
  /** Canonical JSONL bytes for a record set — shared by overwrite and compact. */
  private serialize(records: T[]): string {
    return records.length > 0 ? `${records.map((r) => JSON.stringify(r)).join("\n")}\n` : "";
  }

  async overwrite(records: T[]): Promise<number> {
    await this.ensureDir();
    const data = this.serialize(records);
    const tmpPath = `${this.queuePath}.tmp`;
    await writeFile(tmpPath, data);
    await rename(tmpPath, this.queuePath);
    return Buffer.byteLength(data);
  }

  /**
   * Drop records a completed drain already consumed, keeping those the
   * retention predicate marks.
   *
   * The session ledger is append-only — every sync appends the latest
   * snapshot of each changed session and nothing ever truncates it, so the
   * file grows without bound (docs/23). Only a fully drained queue qualifies:
   * a pending tail (offset < file length) must never be dropped. Retained
   * records end up behind the cursor (the drain consumed them), so they are
   * not re-uploaded; they stay in the ledger only for contracts that expect
   * them to remain locally (retired-source intent, reset retention).
   *
   * Crash-safe by ORDER, not by atomicity: the two writes cannot be made one,
   * so the cursor is written first (to the exact length the retained set will
   * have) and the file second. A crash between them leaves the cursor BEHIND
   * the file, so the worst case is re-reading retained rows, which every
   * upload stage deduplicates on upsert. The reverse order used to leave the
   * cursor past a shorter file, and the next append reversed the "offset past
   * EOF means re-read from 0" clamp below: the file grew back past the stale
   * cursor, the slice started mid-record and the records appended in between
   * were skipped as corrupt while the cursor jumped to the new EOF.
   */
  async compact(retain: (record: T) => boolean = () => false): Promise<boolean> {
    const raw = await readFile(this.queuePath).catch(() => null);
    if (raw === null || raw.byteLength === 0) return false;
    if ((await this.loadOffset()) < raw.byteLength) return false;
    const { records } = await this.readFromOffset(0);
    const kept = records.filter(retain);
    if (kept.length === records.length) return false;
    await this.saveOffset(Buffer.byteLength(this.serialize(kept)));
    await this.overwrite(kept);
    return true;
  }

  /**
   * Read records from the queue starting at a byte offset.
   * Returns parsed records and the new offset (end of file in bytes).
   *
   * - Uses Buffer for slicing to correctly handle multi-byte UTF-8 characters.
   * - Skips lines that fail JSON.parse and invokes the optional onCorruptLine
   *   callback so callers can surface a warning.  The offset still advances
   *   past corrupted data to prevent infinite re-reading.  Source data can
   *   always be rebuilt via `pew reset`.
   */
  async readFromOffset(offset: number): Promise<{
    records: T[];
    newOffset: number;
  }> {
    let buf: Buffer;
    try {
      buf = await readFile(this.queuePath);
    } catch (error) {
      // Only a missing file means "empty queue". EACCES/EIO/EMFILE (a backup
      // tool holding the file, a transient permission change over a mount)
      // used to be reported as an empty queue too, and the upload engine then
      // persisted a clean dirtyKeys of [] — stranding the whole unread
      // backlog with no warning. Let those surface as a failed run.
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { records: [], newOffset: 0 };
      }
      throw error;
    }

    // An offset past the end means the file shrank under the cursor
    // (compaction crash, restored backup). Slicing there returns nothing and
    // would then persist the SHORTER length, stranding every record in the
    // file; re-reading from 0 is safe because uploads deduplicate on upsert.
    const start = offset > buf.byteLength ? 0 : offset;
    const slice = buf.subarray(start);
    const text = slice.toString("utf-8");
    const lines = text.split("\n").filter((line) => line.trim().length > 0);

    const records: T[] = [];
    for (const line of lines) {
      try {
        const parsed: unknown = JSON.parse(line);
        // JSON.parse("null") succeeds; a literal null line used to queue a
        // null record that the upload engine's aggregate step then read
        // fields off. Treat it like any other corrupt line.
        if (parsed === null || typeof parsed !== "object") {
          throw new Error("record is not an object");
        }
        records.push(parsed as T);
      } catch (err: unknown) {
        // Corrupted lines are skipped to avoid blocking all subsequent records.
        // The onCorruptLine callback lets callers surface a user-visible warning.
        // Data is recoverable via `pew reset` which rebuilds from source files.
        this.onCorruptLine?.(line, err);
      }
    }

    const newOffset = buf.byteLength;
    return { records, newOffset };
  }

  // -------------------------------------------------------------------------
  // State persistence — unified { offset, dirtyKeys } object
  // -------------------------------------------------------------------------

  /** Load the full persisted state. Returns defaults on missing/corrupt file. */
  async loadState(): Promise<QueueState> {
    try {
      const raw = await readFile(this.statePath, "utf-8");
      const state = JSON.parse(raw) as Partial<QueueState> | null;
      // A non-object has no acknowledged prefix; replay from byte zero is idempotent.
      if (state === null || typeof state !== "object" || Array.isArray(state)) {
        return { offset: 0 };
      }
      return {
        // A torn or hand-edited state file can carry any JSON value here. A
        // cursor that is not a byte count slices the queue mid-record
        // (`subarray(-5)`, `subarray("4096")`); re-reading from 0 is safe
        // because every upload stage deduplicates on upsert.
        offset: Number.isSafeInteger(state.offset) && (state.offset as number) >= 0
          ? (state.offset as number)
          : 0,
        // Preserve undefined vs [] distinction for legacy detection. A
        // dirtyKeys that is not an array of strings would either crash
        // `new Set(dirtyKeys)` or filter every record out and then be
        // cleared — falling back to undefined (legacy offset upload) drains
        // the backlog instead of stranding it.
        dirtyKeys: Array.isArray(state.dirtyKeys) && state.dirtyKeys.every((key) => typeof key === "string")
          ? (state.dirtyKeys as string[])
          : undefined,
        lastUploadTarget:
          typeof state.lastUploadTarget === "string" ? state.lastUploadTarget : undefined,
      };
    } catch (error) {
      // A missing file (ENOENT) is a fresh queue, and a torn tail can leave a
      // state file that no longer parses. Any OTHER read failure — EACCES,
      // EIO, EMFILE — must not be mistaken for either: saveOffset and
      // saveDirtyKeys load the whole object first and write it back, so an
      // empty default here would erase the offset, the dirty set and the
      // recorded upload target in one hiccup of an unrelated process (a backup
      // tool holding the file, a transient permission change over a mount).
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || error instanceof SyntaxError) return { offset: 0 };
      throw error;
    }
  }

  /** Atomically persist the full state object (write tmp → rename). */
  async saveState(state: QueueState): Promise<void> {
    await this.ensureDir();
    // Direct writeFile leaves a torn file behind a crash or ENOSPC, and
    // loadState() treats any parse error as "no state" — which silently drops
    // the offset, the dirty set and the recorded upload target.
    const tmpPath = `${this.statePath}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(state)}\n`);
    await rename(tmpPath, this.statePath);
  }

  /** Save the upload byte offset (preserves dirtyKeys). */
  async saveOffset(offset: number): Promise<void> {
    const state = await this.loadState();
    state.offset = offset;
    await this.saveState(state);
  }

  /** Load the upload byte offset. Returns 0 if not found or corrupted. */
  async loadOffset(): Promise<number> {
    const state = await this.loadState();
    return state.offset;
  }

  /**
   * Save dirty bucket keys (preserves offset).
   *
   * Pass `undefined` to remove the dirtyKeys field entirely (revert to
   * legacy state). Pass `[]` to indicate nothing is dirty.
   */
  async saveDirtyKeys(keys: string[] | undefined): Promise<void> {
    const state = await this.loadState();
    state.dirtyKeys = keys;
    await this.saveState(state);
  }

  /**
   * Load dirty bucket keys.
   *
   * Returns `undefined` for legacy state files (no dirtyKeys field),
   * or the array (possibly empty) if the field exists.
   */
  async loadDirtyKeys(): Promise<string[] | undefined> {
    const state = await this.loadState();
    return state.dirtyKeys;
  }

  /** Record the origin the queue was last drained to (preserves offset/dirtyKeys). */
  async saveLastUploadTarget(target: string): Promise<void> {
    const state = await this.loadState();
    state.lastUploadTarget = target;
    await this.saveState(state);
  }
}
