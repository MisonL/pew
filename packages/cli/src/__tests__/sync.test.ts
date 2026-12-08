import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, writeFile, mkdir, readFile, rename, symlink, chmod, utimes, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeSync } from "../commands/sync.js";
import { AccountingQueue } from "../storage/accounting-queue.js";
import { LocalQueue } from "../storage/local-queue.js";
import type { QueueRecord } from "@pew/core";

/**
 * Replace a file's contents while forcing a new inode.
 *
 * The replacement is written next to the live file and then renamed over it,
 * so both files exist at the moment the filesystem allocates the inode and it
 * cannot hand the old one back. Removing the file first does not work: Linux
 * (containers included) recycles the just-freed inode for the very next
 * create, which silently turns any inode-change assertion into a no-op — that
 * is why the inode tests used to be skipped in CI.
 */
async function replaceFileWithNewInode(filePath: string, content: string): Promise<void> {
  const replacementPath = `${filePath}.replacement`;
  await writeFile(replacementPath, content);
  await rename(replacementPath, filePath);
}

/** Helper: create Claude JSONL content */
function claudeLine(ts: string, input: number, output: number): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: ts,
    message: {
      model: "glm-5",
      stop_reason: "end_turn",
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: output,
      },
    },
  });
}

/** Helper: create Pi usage JSONL */
function piSession(ts: string, input: number, output: number): string {
 return `${JSON.stringify({type:"message", timestamp:ts, message:{role:"assistant", model:"pi-model", usage:{input,output,cacheRead:0,cacheWrite:0}}})}\n`;
}

/** Helper: create OpenCode message JSON */
function opencodeMsg(ts: number, input: number, output: number): string {
  return JSON.stringify({
    id: "msg_001",
    sessionID: "ses_001",
    role: "assistant",
    modelID: "claude-opus-4.6",
    time: { created: ts, completed: ts + 1000 },
    tokens: {
      total: input + output,
      input,
      output,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
  });
}

/** Helper: create OpenClaw JSONL line */
function openclawLine(ts: string, input: number, output: number): string {
  return JSON.stringify({
    type: "message",
    timestamp: ts,
    message: {
      model: "claude-sonnet-4",
      usage: {
        input,
        cacheRead: 0,
        cacheWrite: 0,
        output,
        totalTokens: input + output,
      },
    },
  });
}

/** Helper: create Codex CLI JSONL content (session_meta + turn_context + token_count) */
function codexLines(ts: string, input: number, output: number): string {
  const meta = JSON.stringify({
    timestamp: ts,
    type: "session_meta",
    payload: { id: "ses-codex-001", cwd: "/tmp/project", model: "gpt-5.4" },
  });
  const ctx = JSON.stringify({
    timestamp: ts,
    type: "turn_context",
    payload: { model: "gpt-5.4", cwd: "/tmp/project" },
  });
  const tok = JSON.stringify({
    timestamp: ts,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: output,
          reasoning_output_tokens: 0,
          total_tokens: input + output,
        },
      },
    },
  });
  return [meta, ctx, tok].join("\n");
}

describe("executeSync", () => {
  let tempDir: string;
  let dataDir: string;
  let stateDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "pew-sync-test-"));
    dataDir = join(tempDir, "data");
    stateDir = join(tempDir, "state");
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("does not double-count a workbuddy file truncated to 0 then refilled", async () => {
    // Truncating a JSONL file to 0 bytes (same inode) makes sync.ts replace its
    // cursor with emptyEpochCursor(), which deliberately omits `seenMessageIds`.
    // That omission is load-bearing: needsReplay() then flags the cursor and the
    // next sync runs as a full rescan that OVERWRITES the queue. Giving the
    // empty cursor a `seenMessageIds: []` field would make it look modern, send
    // the refill down the incremental SUM path, and silently double the file's
    // usage (3600 -> 7200). This test pins the queue total so that regression
    // cannot land again.
    const wbDir = join(dataDir, ".workbuddy");
    const slug = join(wbDir, "projects", "Users-me-proj");
    await mkdir(slug, { recursive: true });
    const file = join(slug, "s1.jsonl");
    const line = (id: string): string =>
      `${JSON.stringify({
        type: "function_call",
        sessionId: "s1",
        timestamp: 1757491200000,
        providerData: {
          messageId: id,
          model: "hy4-preview",
          rawUsage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_miss_tokens: 1000 },
        },
      })}\n`;
    const content = line("m1") + line("m2") + line("m3");
    await writeFile(file, content);
    const opts = { stateDir, deviceId: "dev-1", workbuddyDirs: [wbDir] };

    const queueTotal = async (): Promise<number> => {
      const raw = await readFile(join(stateDir, "queue.jsonl"), "utf-8").catch(() => "");
      let total = 0;
      for (const l of raw.trim().split("\n").filter(Boolean)) {
        total += (JSON.parse(l) as QueueRecord).total_tokens;
      }
      return total;
    };

    await executeSync(opts);
    expect(await queueTotal()).toBe(3600); // 3 requests × 1200

    await writeFile(file, ""); // truncate in place (same inode)
    await executeSync(opts);
    // The truncated sync must leave the queue at 3600 too — the empty epoch
    // writes an empty cursor, it does not re-read the (now empty) file into a
    // second batch.
    expect(await queueTotal()).toBe(3600);

    await writeFile(file, content); // refill the identical content
    await executeSync(opts);
    expect(await queueTotal()).toBe(3600); // not 7200
  });

  it("keeps a persistently-empty workbuddy file's cursor stable across syncs", async () => {
    // A workbuddy file that stays 0 bytes must not flip its cursor's
    // `seenMessageIds` field in and out of existence. The field's ABSENCE is
    // what marks a legacy cursor for needsReplay(); if the fast-skip empty
    // branch rewrote the cursor on every sync, the field would alternate and
    // every other sync would clear ALL cursors and rescan from scratch. This
    // test runs several syncs and pins the field as present-and-stable.
    const wbDir = join(dataDir, ".workbuddy");
    const slug = join(wbDir, "projects", "Users-me-proj");
    await mkdir(slug, { recursive: true });
    const file = join(slug, "empty.jsonl");
    await writeFile(file, "");
    const opts = { stateDir, deviceId: "dev-1", workbuddyDirs: [wbDir] };

    const hasSeenField = async (): Promise<boolean> => {
      const raw = await readFile(join(stateDir, "cursors.json"), "utf-8").catch(() => "{}");
      const files = (JSON.parse(raw) as { files?: Record<string, object> }).files ?? {};
      const cursor = files[file];
      return cursor ? Object.hasOwn(cursor, "seenMessageIds") : false;
    };

    for (let i = 0; i < 5; i++) {
      await executeSync(opts);
      expect(await hasSeenField(), `sync ${i + 1}`).toBe(true);
    }
  });

  it("keeps an mtime-touched empty workbuddy file's cursor stable across syncs", async () => {
    // Companion to the test above, covering the OTHER empty-epoch write site
    // (the same-inode trim branch, reached when the file is 0 bytes but its
    // mtime changed so the fast-skip gate does not match). It must apply the
    // same "already empty-epoch -> do not rewrite" guard, or a 0-byte file
    // whose mtime keeps changing would flip `seenMessageIds` in and out and
    // trigger a full rescan every other sync.
    const wbDir = join(dataDir, ".workbuddy");
    const slug = join(wbDir, "projects", "Users-me-proj");
    await mkdir(slug, { recursive: true });
    const file = join(slug, "touched.jsonl");
    await writeFile(file, "");
    const opts = { stateDir, deviceId: "dev-1", workbuddyDirs: [wbDir] };

    const hasSeenField = async (): Promise<boolean> => {
      const raw = await readFile(join(stateDir, "cursors.json"), "utf-8").catch(() => "{}");
      const files = (JSON.parse(raw) as { files?: Record<string, object> }).files ?? {};
      const cursor = files[file];
      return cursor ? Object.hasOwn(cursor, "seenMessageIds") : false;
    };

    await executeSync(opts);
    expect(await hasSeenField()).toBe(true);

    for (let i = 0; i < 4; i++) {
      // Bump mtime (size stays 0) so the next sync cannot fast-skip.
      const t = new Date(Date.now() + (i + 1) * 60_000);
      await utimes(file, t, t);
      await executeSync(opts);
      expect(await hasSeenField(), `touched sync ${i + 1}`).toBe(true);
    }
  });

  it("suppresses a cross-file duplicate when the source file fast-skips (preload before the loop)", async () => {
    // preload() must lift every persisted ring into the sync context BEFORE the
    // per-file skip/parse loop. Otherwise a file that fast-skips never reaches
    // parse(), its ring never enters the context, and a sibling file carrying
    // the same messageId is double-counted. This pins the orchestration order,
    // not just the driver: deleting the preload call makes the second sync
    // below emit the duplicate (1200 -> 2400).
    const wbDir = join(dataDir, ".workbuddy");
    const slug = join(wbDir, "projects", "Users-me-proj");
    await mkdir(slug, { recursive: true });
    const line = (id: string): string =>
      `${JSON.stringify({
        type: "function_call",
        sessionId: "s1",
        timestamp: 1757491200000,
        providerData: {
          messageId: id,
          model: "hy4-preview",
          rawUsage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_miss_tokens: 1000 },
        },
      })}\n`;
    const fileA = join(slug, "a.jsonl");
    const fileB = join(slug, "b.jsonl");
    await writeFile(fileA, line("shared"));
    const opts = { stateDir, deviceId: "dev-1", workbuddyDirs: [wbDir] };

    const queueTotal = async (): Promise<number> => {
      const raw = await readFile(join(stateDir, "queue.jsonl"), "utf-8").catch(() => "");
      let total = 0;
      for (const l of raw.trim().split("\n").filter(Boolean)) {
        total += (JSON.parse(l) as QueueRecord).total_tokens;
      }
      return total;
    };

    await executeSync(opts);
    expect(await queueTotal()).toBe(1200);

    // Second sync: A is unchanged and fast-skips; B is new and replays the id.
    await writeFile(fileB, line("shared"));
    await executeSync(opts);
    expect(await queueTotal()).toBe(1200); // not 2400
  });

  it("should sync Claude data files to queue", async () => {
    // Set up Claude data
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    const result = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });

    expect(result.totalDeltas).toBe(1);
    expect(result.totalRecords).toBe(1);
    expect(result.sources.claude).toBe(1);
    expect(result.filesScanned.claude).toBe(1);

    // Verify queue file was created
    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records).toHaveLength(1);
    expect(records[0].source).toBe("claude-code");
    expect(records[0].model).toBe("glm-5");
    expect(records[0].input_tokens).toBe(5000);
    expect(records[0].output_tokens).toBe(800);
    expect(records[0].hour_start).toBe("2026-03-07T10:00:00.000Z");
  });

  it("warns instead of silently dropping events whose timestamp cannot become an uploadable bucket", async () => {
    // The parsers only require the timestamp to be a string. Aggregation then
    // maps it through toUtcHalfHourStart and `continue`s when that yields
    // null — and a value like "+010000-01-01T…" yields an expanded-year bucket
    // the upload contract rejects. Either way the cursor advanced past the
    // bytes and the tokens were never queued, with nothing said. The scan
    // cannot repair such a line, so it must at least be counted and reported.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${[
        claudeLine("2026-03-07T10:15:00.000Z", 5000, 800),
        claudeLine("not-a-date", 100, 10),
        claudeLine("+010000-01-01T00:15:00.000Z", 1, 1),
      ].join("\n")}\n`,
    );

    const warnings: string[] = [];
    const result = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      onProgress: (e) => { if (e.phase === "warn") warnings.push(e.message ?? ""); },
    });

    expect(result.sources.claude).toBe(3);
    // The good event still lands, with the unuploadable ones reported.
    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records).toHaveLength(1);
    expect(records[0].hour_start).toBe("2026-03-07T10:00:00.000Z");
    const warned = warnings.find((w) => w.includes("timestamp"));
    expect(warned, warnings.join(" | ")).toBeDefined();
    expect(warned).toContain("2");
  });

  it("reports token events the parser dropped for a missing timestamp", async () => {
    // A usage row without a timestamp leaves the file but never becomes a
    // delta, and the cursor still advances past it. Without a warning the loss
    // is invisible; the counter is what the parse loop reports once per driver.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    const noTimestamp = JSON.stringify({
      type: "assistant",
      message: { model: "glm-5", usage: { input_tokens:100, output_tokens:50 } },
    });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${[claudeLine("2026-03-07T10:15:00.000Z",5000,800), noTimestamp].join("\n")}\n`,
    );

    const warnings: string[] = [];
    const result = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      onProgress: (e) => { if (e.phase === "warn") warnings.push(e.message ?? ""); },
    });

    expect(result.sources.claude).toBe(1);
    const warned = warnings.find((w) => w.includes("timestamp is missing"));
    expect(warned, warnings.join(" | ")).toBeDefined();
    expect(warned).toContain("1 claude-code");
  });
  it("keeps the pending queue when a full scan finds no source at all", async () => {
    const claudeRoot = join(dataDir, ".claude");
    const claudeDir = join(claudeRoot, "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );
    await executeSync({ stateDir, claudeDir: claudeRoot });
    const before = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    expect(before.length).toBeGreaterThan(0);

    // The source directory disappears: the first sync prunes its cursors, the
    // second sees empty cursors and is treated as a full scan that discovers
    // nothing. Neither may wipe the pending backlog — the raw data is
    // temporarily unreachable, not empty, and this device has no other copy.
    await rm(claudeRoot, { recursive: true, force: true });
    await executeSync({ stateDir, claudeDir: claudeRoot });
    await executeSync({ stateDir, claudeDir: claudeRoot });

    expect(await readFile(join(stateDir, "queue.jsonl"), "utf-8")).toBe(before);
  });

  it("keeps pending active records when an empty scan finds only a retired row", async () => {
    // A queue written by an older pew can still hold a retired-source row
    // beside active pending records. On a run whose cursors are empty (a
    // pruned alias cursor, an unmounted volume) that discovers nothing, the
    // retired row must not be mistaken for scan output: counting it made the
    // empty scan authoritative and dropped the active records next to it.
    await mkdir(stateDir, { recursive: true });
    const retired: QueueRecord = {
      source: "zcode",
      model: "z-model",
      hour_start: "2026-03-07T09:00:00.000Z",
      device_id: "dev-1",
      input_tokens: 10,
      cached_input_tokens: 0,
      output_tokens: 5,
      reasoning_output_tokens: 0,
      total_tokens: 15,
    };
    const active: QueueRecord = {
      source: "claude-code",
      model: "glm-5",
      hour_start: "2026-03-07T10:00:00.000Z",
      device_id: "dev-1",
      input_tokens: 5000,
      cached_input_tokens: 0,
      output_tokens: 800,
      reasoning_output_tokens: 0,
      total_tokens: 5800,
    };
    await writeFile(
      join(stateDir, "queue.jsonl"),
      `${JSON.stringify(retired)}\n${JSON.stringify(active)}\n`,
    );
    const before = await readFile(join(stateDir, "queue.jsonl"), "utf-8");

    // No cursors and no reachable source: initialCursorEmpty + empty scan.
    await executeSync({ stateDir, claudeDir: join(dataDir, ".claude") });
    await executeSync({ stateDir, claudeDir: join(dataDir, ".claude") });

    expect(await readFile(join(stateDir, "queue.jsonl"), "utf-8")).toBe(before);
  });

  it("should sync Pi data files to queue", async () => {
    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-b");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, "session-2026-03-07.jsonl"),
      piSession("2026-03-07T10:15:00.000Z", 3000, 200),
    );

    const result = await executeSync({
      stateDir,
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
    });

    expect(result.totalDeltas).toBe(1);
    expect(result.sources.pi).toBe(1);
    expect(result.filesScanned.pi).toBe(1);
  });

  it("should sync OpenCode data files to queue", async () => {
    const ocDir = join(dataDir, "opencode", "message", "ses_001");
    await mkdir(ocDir, { recursive: true });
    await writeFile(
      join(ocDir, "msg_001.json"),
      opencodeMsg(1771120749059, 14967, 437),
    );

    const result = await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });

    expect(result.totalDeltas).toBe(1);
    expect(result.sources.opencode).toBe(1);
    expect(result.filesScanned.opencode).toBe(1);
  });

  it("should sync OpenClaw data files to queue", async () => {
    const agentDir = join(dataDir, ".openclaw", "agents", "a1", "sessions");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "session.jsonl"),
      `${openclawLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    const result = await executeSync({
      stateDir,
      openclawDir: join(dataDir, ".openclaw"),
    });

    expect(result.totalDeltas).toBe(1);
    expect(result.sources.openclaw).toBe(1);
    expect(result.filesScanned.openclaw).toBe(1);
  });

  it("should be incremental (second sync produces no new records)", async () => {
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    const r1 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });
    expect(r1.totalDeltas).toBe(1);

    // Second sync: no new data
    const r2 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });
    expect(r2.totalDeltas).toBe(0);
    expect(r2.totalRecords).toBe(0);
  });

  it("does not replay the same failing file on every run", async () => {
    // The carried-rows marker routes the next incremental run through a
    // clear-and-rescan. When the rescan cannot read the file either, the
    // marker comes back and the pair would repeat on every sync. The deferral
    // window skips an unchanged failing file after one paid rescan; the
    // queue keeps its carried rows (no SUM, no wipe) until it changes.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-03-07T12:00:00Z"));
      const claudeRoot = join(dataDir, ".claude");
      const goodDir = join(claudeRoot, "projects", "proj-good");
      const badDir = join(claudeRoot, "projects", "proj-bad");
      await mkdir(goodDir, { recursive: true });
      await mkdir(badDir, { recursive: true });
      // The healthy file keeps `files` non-empty, so later runs are
      // incremental (a run with no cursor at all is a full scan again).
      await writeFile(
        join(goodDir, "session.jsonl"),
        `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`,
      );
      const badFile = join(badDir, "session.jsonl");
      await writeFile(
        badFile,
        `${claudeLine("2026-03-07T10:30:00.000Z", 1000, 100)}\n`,
      );
      await executeSync({ stateDir, claudeDir: claudeRoot });
      const inputOf = async () => {
        const raw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
        return raw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
          .reduce((sum, r) => sum + r.input_tokens, 0);
      };
      expect(await inputOf()).toBe(1400);

      const claudeParser = await import("../parsers/claude.js");
      const origParse = claudeParser.parseClaudeFile;
      const spy = vi.spyOn(claudeParser, "parseClaudeFile").mockImplementation(
        async (opts) => {
          if (opts.filePath.includes("proj-bad")) throw new Error("Simulated parser explosion");
          return origParse(opts);
        },
      );
      const run = async () => {
        const warnings: string[] = [];
        await executeSync({
          stateDir,
          claudeDir: claudeRoot,
          onProgress: (event) => {
            if (event.phase === "warn" && event.message) warnings.push(event.message);
          },
        });
        return warnings;
      };
      try {
        // Lose the cursors: the next run is a full scan that carries the
        // bad file's row; the run after it pays the clear-and-rescan.
        await rm(join(stateDir, "cursors.json"), { force: true });
        await run();
        const replay = await run();
        expect(replay.some((m) => m.includes("clearing cursors and restarting full scan"))).toBe(true);

        // Seconds later, with the file unchanged: no third rescan.
        vi.setSystemTime(new Date("2026-03-07T12:00:30Z"));
        const skipped = await run();
        expect(skipped.some((m) => m.includes("clearing cursors and restarting full scan"))).toBe(false);
        expect(skipped.some((m) => m.includes("could not be re-read by a full scan"))).toBe(true);
        // Carried row untouched — no SUM, no wipe.
        expect(await inputOf()).toBe(1400);

        // The file rotates to a new inode and parses again: the rescan is
        // paid once and the queue replaces rather than doubles.
        spy.mockRestore();
        await replaceFileWithNewInode(
          badFile,
          `${claudeLine("2026-03-07T10:30:00.000Z", 1000, 100)}\n${claudeLine("2026-03-07T11:30:00.000Z", 500, 50)}\n`,
        );
        await run();
        expect(await inputOf()).toBe(1900);
      } finally {
        spy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("should aggregate multiple deltas into one bucket record", async () => {
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    // Two events in the same half-hour bucket, same model
    const content = `${[
      claudeLine("2026-03-07T10:05:00.000Z", 1000, 100),
      claudeLine("2026-03-07T10:20:00.000Z", 2000, 200),
    ].join("\n")}\n`;
    await writeFile(join(claudeDir, "session.jsonl"), content);

    const result = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });

    expect(result.totalDeltas).toBe(2);
    expect(result.totalRecords).toBe(1); // aggregated into one bucket

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records).toHaveLength(1);
    expect(records[0].input_tokens).toBe(3000); // 1000 + 2000
    expect(records[0].output_tokens).toBe(300); // 100 + 200
  });

  it("should handle no data directories at all", async () => {
    const result = await executeSync({ stateDir });
    expect(result.totalDeltas).toBe(0);
    expect(result.totalRecords).toBe(0);
  });

  it("should sync multiple sources in one run", async () => {
    // Claude
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );
    // Pi
    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-b");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, "session-2026-03-07.jsonl"),
      piSession("2026-03-07T10:15:00.000Z", 2000, 200),
    );

    const result = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
    });

    expect(result.totalDeltas).toBe(2);
    expect(result.sources.claude).toBe(1);
    expect(result.sources.pi).toBe(1);
  });

  // ===== Codex CLI sync =====

  it("should sync Codex data files to queue", async () => {
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      join(codexDir, "rollout-abc123.jsonl"),
      `${codexLines("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    const result = await executeSync({
      stateDir,
      codexSessionsDir: join(dataDir, ".codex", "sessions"),
    });

    expect(result.totalDeltas).toBe(1);
    expect(result.totalRecords).toBe(1);
    expect(result.sources.codex).toBe(1);
    expect(result.filesScanned.codex).toBe(1);

    // Verify queue file was created
    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records).toHaveLength(1);
    expect(records[0].source).toBe("codex");
    expect(records[0].model).toBe("gpt-5.4");
    expect(records[0].input_tokens).toBe(5000);
    expect(records[0].output_tokens).toBe(800);
  });

  it("should be incremental for Codex (second sync with no changes produces no new data)", async () => {
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      join(codexDir, "rollout-abc123.jsonl"),
      `${codexLines("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    const r1 = await executeSync({
      stateDir,
      codexSessionsDir: join(dataDir, ".codex", "sessions"),
    });
    expect(r1.totalDeltas).toBe(1);
    expect(r1.sources.codex).toBe(1);

    // Second sync: no new data
    const r2 = await executeSync({
      stateDir,
      codexSessionsDir: join(dataDir, ".codex", "sessions"),
    });
    expect(r2.totalDeltas).toBe(0);
    expect(r2.totalRecords).toBe(0);
  });

  it("should sync only new Codex lines appended after first sync", async () => {
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(codexDir, { recursive: true });
    const filePath = join(codexDir, "rollout-abc123.jsonl");
    await writeFile(
      filePath,
      `${codexLines("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    const r1 = await executeSync({
      stateDir,
      codexSessionsDir: join(dataDir, ".codex", "sessions"),
    });
    expect(r1.totalDeltas).toBe(1);

    // Append a new token_count line (cumulative totals increase)
    const existing = await readFile(filePath, "utf-8");
    const newTokenLine = JSON.stringify({
      timestamp: "2026-03-07T11:15:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: 8000,
            cached_input_tokens: 0,
            output_tokens: 1200,
            reasoning_output_tokens: 0,
            total_tokens: 9200,
          },
        },
      },
    });
    await writeFile(filePath, `${existing + newTokenLine}\n`);

    const r2 = await executeSync({
      stateDir,
      codexSessionsDir: join(dataDir, ".codex", "sessions"),
    });
    // Should get the diff: 8000-5000=3000 input, 1200-800=400 output
    expect(r2.totalDeltas).toBe(1);
    expect(r2.sources.codex).toBe(1);

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    // Second record should be the diff
    const codexRecords = records.filter((r) => r.source === "codex");
    expect(codexRecords).toHaveLength(2);
    // The second record should have the diff tokens
    expect(codexRecords[1].input_tokens).toBe(3000);
    expect(codexRecords[1].output_tokens).toBe(400);
  });

  it("keeps syncing the other sources when a Codex rollout cannot be opened", async () => {
    // discover resolves each new rollout's session_meta header. A rollout that
    // disappears between the walk and the read (or is simply unreadable) used
    // to throw out of `driver.discover`, and because that call sits outside any
    // try/catch one bad file failed the whole sync — every other source stopped
    // too. Source isolation means one unreadable rollout must not do that.
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(codexDir, { recursive: true });
    const locked = join(codexDir, "rollout-locked.jsonl");
    await writeFile(locked, `${codexLines("2026-03-07T10:15:00.000Z", 5000, 800)}\n`);
    await writeFile(
      join(codexDir, "rollout-2026-03-07T10-20-00-11111111-2222-3333-4444-555555555555.jsonl"),
      `${codexLines("2026-03-07T10:20:00.000Z", 6000, 900)}\n`,
    );

    const claudeRoot = join(dataDir, ".claude");
    const claudeDir = join(claudeRoot, "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    await chmod(locked, 0o000);
    try {
      const result = await executeSync({
        stateDir,
        codexSessionsDir: join(dataDir, ".codex", "sessions"),
        claudeDir: claudeRoot,
      });

      // One unreadable rollout is skipped; the readable Codex rollout and the
      // unrelated Claude source both still land. Before the fix, the EACCES
      // escaped `driver.discover` and threw out of executeSync entirely.
      expect(result.sources.codex).toBe(1);
      expect(result.sources.claude).toBe(1);
    } finally {
      await chmod(locked, 0o644);
    }
  });

  it("does not abort the whole sync when a driver's discover throws", async () => {
    // Defense in depth for the sources whose discover can still throw (the
    // Codex rollout read has its own per-file guard). A discovery-level crash
    // in one source must not stop the others.
    const claudeRoot = join(dataDir, ".claude");
    const claudeDir = join(claudeRoot, "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    const discovery = await import("../discovery/sources.js");
    const spy = vi
      .spyOn(discovery, "discoverCodexFiles")
      .mockRejectedValue(new Error("Simulated discover explosion"));

    try {
      const warnings: string[] = [];
      const result = await executeSync({
        stateDir,
        codexSessionsDir: join(dataDir, ".codex", "sessions"),
        claudeDir: claudeRoot,
        onProgress: (e) => {
          if (e.phase === "warn") warnings.push(e.message ?? "");
        },
      });

      expect(result.sources.claude).toBe(1);
      expect(warnings.some((w) => /codex/i.test(w))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not abort the sync when the cursor file parses but has no cursor shape", async () => {
    // A hand-edited or restored-from-backup cursors.json can be valid JSON of
    // the wrong shape. It used to escape CursorStore.load() and crash the scan
    // loop at `Object.entries(cursors.files)` — every source lost, and the same
    // crash came back on every later run until the file was deleted by hand.
    const claudeRoot = join(dataDir, ".claude");
    const claudeDir = join(claudeRoot, "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    for (const body of ["null", "[]", '"hello"', "{}", '{"version":1,"files":"abc"}', '{"version":1,"files":{},"hermesSqlite":5}']) {
      await mkdir(stateDir, { recursive: true });
      await writeFile(join(stateDir, "cursors.json"), body);
      const warnings: string[] = [];
      const result = await executeSync({ stateDir, deviceId: "dev-1", claudeDir: claudeRoot,
        onProgress: (e) => { if (e.phase === "warn") warnings.push(e.message ?? ""); } });
      // The damaged state is treated as lost, so this run is a full rescan and
      // still produces the source's data.
      expect(result.sources.claude).toBe(1);
      // The fallback must not be silent: it is a full rescan, and rotated logs
      // make the reproduced buckets smaller.
      expect(warnings.some((w) => /Cursor state .*cursors\.json/.test(w)), JSON.stringify(warnings)).toBe(true);
    }
  });

  it("keeps the pending queue when the cursor file cannot be read", async () => {
    // An unreadable cursors.json (EACCES/EIO) used to read as "no cursors yet",
    // making the next sync a first run that REPLACED the queue with only what
    // it could rediscover. A pending record whose raw log has since rotated
    // away was destroyed without a warning. A directory at the path produces a
    // deterministic non-ENOENT failure on every platform.
    const claudeRoot = join(dataDir, ".claude");
    const claudeDir = join(claudeRoot, "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );
    await executeSync({ stateDir, deviceId: "dev-1", claudeDir: claudeRoot });
    const before = await readFile(join(stateDir, "queue.jsonl"), "utf-8");

    await rm(join(stateDir, "cursors.json"));
    await mkdir(join(stateDir, "cursors.json"));

    await expect(
      executeSync({ stateDir, deviceId: "dev-1", claudeDir: claudeRoot }),
    ).rejects.toThrow();
    expect(await readFile(join(stateDir, "queue.jsonl"), "utf-8")).toBe(before);
  });

  // ===== OpenCode incremental sync + triple-check skip =====

  it("should be incremental for OpenCode (second sync with no file changes skips parsing)", async () => {
    const ocDir = join(dataDir, "opencode", "message", "ses_001");
    await mkdir(ocDir, { recursive: true });
    await writeFile(
      join(ocDir, "msg_001.json"),
      opencodeMsg(1771120749059, 14967, 437),
    );

    const r1 = await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });
    expect(r1.totalDeltas).toBe(1);
    expect(r1.sources.opencode).toBe(1);

    // Second sync: file unchanged → triple-check (inode+size+mtime) should skip
    const r2 = await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });
    expect(r2.totalDeltas).toBe(0);
    expect(r2.totalRecords).toBe(0);
    expect(r2.sources.opencode).toBe(0);
  });

  it("retries an unreadable OpenCode file in an unchanged directory", async () => {
    // The JSON driver throws when a message file is unreadable so the file
    // cursor stays unwritten. The directory-level mtime fast path must not
    // stamp that directory at the same time, or an in-place repair (a chmod
    // back, or rewritten bytes) would never be seen again: the file stays
    // undiscovered, so its usage is lost while the raw log is intact.
    const ocDir = join(dataDir, "opencode", "message", "ses_retry");
    await mkdir(ocDir, { recursive: true });
    const file = join(ocDir, "msg_001.json");
    await writeFile(file, opencodeMsg(1771120749059, 500, 50));
    await chmod(file, 0o000);
    const opts = { stateDir, deviceId: "dev-1", openCodeMessageDir: join(dataDir, "opencode", "message") };
    const warnings: string[] = [];
    await executeSync({ ...opts, onProgress: (event) => { if (event.phase === "warn") warnings.push(event.message ?? ""); } });
    expect(warnings.some((message) => message.includes("unreadable"))).toBe(true);
    expect((await new LocalQueue(stateDir).readFromOffset(0)).records).toEqual([]);

    // Repair in place: the file's own metadata changes, the DIRECTORY's does not.
    await chmod(file, 0o644);
    const result = await executeSync(opts);
    expect(result.totalDeltas).toBe(1);
    const rows = (await readFile(join(stateDir, "queue.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
  });

  it("should detect new OpenCode file added to existing session directory", async () => {
    // OpenCode message files are immutable — new messages create new files.
    // Directory mtime changes when a new file is created, triggering re-scan.
    const ocDir = join(dataDir, "opencode", "message", "ses_001");
    await mkdir(ocDir, { recursive: true });
    await writeFile(join(ocDir, "msg_001.json"), opencodeMsg(1771120749059, 100, 50));

    const r1 = await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });
    expect(r1.totalDeltas).toBe(1);

    // Wait to ensure mtime differs, then add a NEW file (simulating a new message)
    await new Promise((r) => setTimeout(r, 50));
    await writeFile(join(ocDir, "msg_002.json"), opencodeMsg(1771120799059, 200, 100));

    const r2 = await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });
    // New file in directory → directory mtime changed → re-scan → find new file
    expect(r2.totalDeltas).toBe(1);
    expect(r2.sources.opencode).toBe(1);
  });

  // ===== OpenClaw incremental sync =====

  it("should be incremental for OpenClaw (second sync with no changes produces no new data)", async () => {
    const agentDir = join(dataDir, ".openclaw", "agents", "a1", "sessions");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "session.jsonl"),
      `${openclawLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    const r1 = await executeSync({
      stateDir,
      openclawDir: join(dataDir, ".openclaw"),
    });
    expect(r1.totalDeltas).toBe(1);
    expect(r1.sources.openclaw).toBe(1);

    // Second sync: no new data
    const r2 = await executeSync({
      stateDir,
      openclawDir: join(dataDir, ".openclaw"),
    });
    expect(r2.totalDeltas).toBe(0);
    expect(r2.totalRecords).toBe(0);
  });

  it("should sync only new OpenClaw lines appended after first sync", async () => {
    const agentDir = join(dataDir, ".openclaw", "agents", "a1", "sessions");
    await mkdir(agentDir, { recursive: true });
    const filePath = join(agentDir, "session.jsonl");
    await writeFile(
      filePath,
      `${openclawLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    const r1 = await executeSync({
      stateDir,
      openclawDir: join(dataDir, ".openclaw"),
    });
    expect(r1.totalDeltas).toBe(1);

    // Append new line
    const existing = await readFile(filePath, "utf-8");
    await writeFile(
      filePath,
      `${existing + openclawLine("2026-03-07T11:15:00.000Z", 3000, 400)}\n`,
    );

    const r2 = await executeSync({
      stateDir,
      openclawDir: join(dataDir, ".openclaw"),
    });
    expect(r2.totalDeltas).toBe(1);
    expect(r2.sources.openclaw).toBe(1);
  });

  // ===== Progress callback coverage =====

  it("should fire progress events for all phases", async () => {
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    const events: Array<{ source: string; phase: string }> = [];

    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      onProgress: (e) => events.push({ source: e.source, phase: e.phase }),
    });

    // Should have: discover, parse (announce), parse (per-file), aggregate, done
    expect(events.some((e) => e.source === "claude-code" && e.phase === "discover")).toBe(true);
    expect(events.some((e) => e.source === "claude-code" && e.phase === "parse")).toBe(true);
    expect(events.some((e) => e.source === "all" && e.phase === "aggregate")).toBe(true);
    expect(events.some((e) => e.source === "all" && e.phase === "done")).toBe(true);
  });

  it("should fire progress events for OpenCode sync including dir-level skip", async () => {
    const ocDir = join(dataDir, "opencode", "message", "ses_001");
    await mkdir(ocDir, { recursive: true });
    await writeFile(
      join(ocDir, "msg_001.json"),
      opencodeMsg(1771120749059, 14967, 437),
    );

    // First sync to populate cursors and dirMtimes
    await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });

    // Second sync: dir-level mtime skip means 0 files discovered in changed dirs
    const events: Array<{ source: string; phase: string; current?: number; total?: number; message?: string }> = [];
    await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
      onProgress: (e) => events.push({ source: e.source, phase: e.phase, current: e.current, total: e.total, message: e.message }),
    });

    expect(events.some((e) => e.source === "opencode" && e.phase === "discover")).toBe(true);
    expect(events.some((e) => e.source === "opencode" && e.phase === "parse")).toBe(true);
    // With dir-level mtime optimization, total files should be 0 (entire dir skipped)
    const parseEvent = events.find((e) => e.source === "opencode" && e.phase === "parse" && e.total !== undefined);
    expect(parseEvent?.total).toBe(0);
    expect(parseEvent?.message).toContain("1 dirs skipped");
  });

  it("reports only the directories skipped this run, not every tracked one", async () => {
    // The metric used Object.keys(ctx.dirMtimes).length, i.e. the persisted
    // directory map — so a heavy install that skipped one directory of sixty
    // announced "60 dirs skipped" on every sync.
    const skippedDir = join(dataDir, "opencode", "message", "ses_001");
    const activeDir = join(dataDir, "opencode", "message", "ses_002");
    await mkdir(skippedDir, { recursive: true });
    await mkdir(activeDir, { recursive: true });
    await writeFile(join(skippedDir, "msg_001.json"), opencodeMsg(1771120749059, 14967, 437));
    await writeFile(join(activeDir, "msg_001.json"), opencodeMsg(1771120749060, 100, 10));

    await executeSync({ stateDir, openCodeMessageDir: join(dataDir, "opencode", "message") });
    // Touch only the second directory so it is re-entered on the next run.
    await writeFile(join(activeDir, "msg_002.json"), opencodeMsg(1771120749061, 200, 20));

    const events: Array<{ source: string; phase: string; message?: string }> = [];
    await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
      onProgress: (e) => events.push({ source: e.source, phase: e.phase, message: e.message }),
    });

    const parseEvent = events.find((e) => e.source === "opencode" && e.phase === "parse" && e.message?.includes("dirs skipped"));
    expect(parseEvent?.message).toContain("1 dirs skipped");
  });

  // ===== All five sources in one run =====

  it("should fire progress events for all five sources", async () => {
    // Claude
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );
    // Pi
    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-b");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, "session-2026-03-07.jsonl"),
      piSession("2026-03-07T10:15:00.000Z", 2000, 200),
    );
    // OpenCode
    const ocDir = join(dataDir, "opencode", "message", "ses_001");
    await mkdir(ocDir, { recursive: true });
    await writeFile(
      join(ocDir, "msg_001.json"),
      opencodeMsg(1771120749059, 14967, 437),
    );
    // OpenClaw
    const agentDir = join(dataDir, ".openclaw", "agents", "a1", "sessions");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "session.jsonl"),
      `${openclawLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );
    // Codex
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      join(codexDir, "rollout-abc123.jsonl"),
      `${codexLines("2026-03-07T10:15:00.000Z", 3000, 500)}\n`,
    );

    const events: Array<{ source: string; phase: string }> = [];

    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
      openCodeMessageDir: join(dataDir, "opencode", "message"),
      openclawDir: join(dataDir, ".openclaw"),
      codexSessionsDir: join(dataDir, ".codex", "sessions"),
      onProgress: (e) => events.push({ source: e.source, phase: e.phase }),
    });

    // Verify all five sources emit discover + parse events
    expect(events.some((e) => e.source === "claude-code" && e.phase === "discover")).toBe(true);
    expect(events.some((e) => e.source === "claude-code" && e.phase === "parse")).toBe(true);
    expect(events.some((e) => e.source === "pi" && e.phase === "discover")).toBe(true);
    expect(events.some((e) => e.source === "pi" && e.phase === "parse")).toBe(true);
    expect(events.some((e) => e.source === "opencode" && e.phase === "discover")).toBe(true);
    expect(events.some((e) => e.source === "opencode" && e.phase === "parse")).toBe(true);
    expect(events.some((e) => e.source === "openclaw" && e.phase === "discover")).toBe(true);
    expect(events.some((e) => e.source === "openclaw" && e.phase === "parse")).toBe(true);
    expect(events.some((e) => e.source === "codex" && e.phase === "discover")).toBe(true);
    expect(events.some((e) => e.source === "codex" && e.phase === "parse")).toBe(true);
    expect(events.some((e) => e.source === "all" && e.phase === "aggregate")).toBe(true);
    expect(events.some((e) => e.source === "all" && e.phase === "done")).toBe(true);
  });

  // ===== Error isolation tests =====

  it("should continue syncing other Claude files when one file's parser throws", async () => {
    // Set up two Claude project dirs with one file each
    const proj1 = join(dataDir, ".claude", "projects", "proj-good");
    const proj2 = join(dataDir, ".claude", "projects", "proj-bad");
    await mkdir(proj1, { recursive: true });
    await mkdir(proj2, { recursive: true });

    // Good file: valid JSONL
    await writeFile(
      join(proj1, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // Bad file: starts with valid-looking content but will cause readline to
    // emit a line that triggers an unhandled error deeper in the parser.
    // We write binary content that createReadStream will read but cannot
    // be processed by readline without error on certain Node versions.
    // Instead, we use vi.spyOn to make the parser throw for one specific file.
    await writeFile(
      join(proj2, "bad.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 2000, 200)}\n`,
    );

    // Spy on the parser module to throw for the bad file path
    const claudeParser = await import("../parsers/claude.js");
    const origParse = claudeParser.parseClaudeFile;
    const spy = vi.spyOn(claudeParser, "parseClaudeFile").mockImplementation(
      async (opts) => {
        if (opts.filePath.includes("proj-bad")) {
          throw new Error("Simulated parser explosion");
        }
        return origParse(opts);
      },
    );

    // Collect progress events to verify warning is emitted
    const events: Array<{ source: string; phase: string; message?: string }> = [];

    try {
      const result = await executeSync({
        stateDir,
        claudeDir: join(dataDir, ".claude"),
        onProgress: (e) => events.push({ source: e.source, phase: e.phase, message: e.message }),
      });

      // The good file's data should still be synced
      expect(result.totalDeltas).toBe(1);
      expect(result.sources.claude).toBe(1);

      // Verify queue was written (not lost)
      const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
      const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
      expect(records).toHaveLength(1);
      expect(records[0].input_tokens).toBe(1000);

      // Verify a warning was emitted for the bad file
      expect(events.some((e) => e.phase === "warn")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("should continue syncing other sources when one source's parser throws", async () => {
    // Claude: will have a file that throws
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // OpenClaw: healthy data
    const agentDir = join(dataDir, ".openclaw", "agents", "a1", "sessions");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "session.jsonl"),
      `${openclawLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    // Make ALL Claude parses throw
    const claudeParser = await import("../parsers/claude.js");
    const spy = vi.spyOn(claudeParser, "parseClaudeFile").mockRejectedValue(
      new Error("Claude parser crash"),
    );

    try {
      const result = await executeSync({
        stateDir,
        claudeDir: join(dataDir, ".claude"),
        openclawDir: join(dataDir, ".openclaw"),
      });

      // OpenClaw data should still be synced despite Claude failure
      expect(result.sources.openclaw).toBe(1);
      expect(result.totalRecords).toBeGreaterThanOrEqual(1);

      // Verify queue has the OpenClaw record
      const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
      const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
      expect(records.some((r) => r.source === "openclaw")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  // ===== Write-order resilience tests (HIGH-2) =====

  it("should save cursors AFTER queue (cursor-after-queue write order)", async () => {
    // This test verifies that cursors are persisted AFTER the queue,
    // so if the process crashes after queue overwrite but before cursor save,
    // the next sync will re-scan from the old cursor position (producing a
    // superset). This is the correct trade-off: slight over-count on crash
    // is better than N× inflation on cursor reset.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // Import the LocalQueue module to spy on overwrite
    const localQueueModule = await import("../storage/local-queue.js");

    // Let overwrite succeed but then throw BEFORE cursor save
    // We achieve this by spying on overwrite to record that it was called,
    // then spying on CursorStore.save to throw
    let overwriteCalled = false;
    const overwriteSpy = vi.spyOn(localQueueModule.LocalQueue.prototype, "overwrite")
      .mockImplementation(async function(this: InstanceType<typeof localQueueModule.LocalQueue>) {
        overwriteCalled = true;
        // Don't actually write — we just want to verify the call order
        throw new Error("Simulated crash after queue write");
      });

    try {
      await executeSync({
        stateDir,
        claudeDir: join(dataDir, ".claude"),
      }).catch(() => {
        // Expected to throw due to queue write failure
      });
    } finally {
      overwriteSpy.mockRestore();
    }

    expect(overwriteCalled).toBe(true);

    // Cursors should NOT be saved (queue crash prevents cursor save)
    const { CursorStore } = await import("../storage/cursor-store.js");
    const cursorStore = new CursorStore(stateDir);
    const cursors = await cursorStore.load();
    expect(Object.keys(cursors.files)).toHaveLength(0);

    // Next sync recovers the absolute commit before parsing source bytes
    const result = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });

    expect(result.totalDeltas).toBe(0);
    expect(result.totalRecords).toBe(0);
    const recovered = JSON.parse((await readFile(join(stateDir, "queue.jsonl"), "utf8")).trim());
    expect(recovered.total_tokens).toBe(1100);
  });

  it("should sync all five sources simultaneously", async () => {
    // Claude
    const claudeDir = join(dataDir, ".claude", "projects", "proj-a");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );
    // Pi
    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-b");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, "session-2026-03-07.jsonl"),
      piSession("2026-03-07T10:15:00.000Z", 2000, 200),
    );
    // OpenCode
    const ocDir = join(dataDir, "opencode", "message", "ses_001");
    await mkdir(ocDir, { recursive: true });
    await writeFile(
      join(ocDir, "msg_001.json"),
      opencodeMsg(1771120749059, 14967, 437),
    );
    // OpenClaw
    const agentDir = join(dataDir, ".openclaw", "agents", "a1", "sessions");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "session.jsonl"),
      `${openclawLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );
    // Codex
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      join(codexDir, "rollout-abc123.jsonl"),
      `${codexLines("2026-03-07T10:15:00.000Z", 3000, 500)}\n`,
    );

    const result = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
      openCodeMessageDir: join(dataDir, "opencode", "message"),
      openclawDir: join(dataDir, ".openclaw"),
      codexSessionsDir: join(dataDir, ".codex", "sessions"),
    });

    expect(result.totalDeltas).toBe(5);
    expect(result.sources.claude).toBe(1);
    expect(result.sources.pi).toBe(1);
    expect(result.sources.opencode).toBe(1);
    expect(result.sources.openclaw).toBe(1);
    expect(result.sources.codex).toBe(1);
    expect(result.filesScanned.claude).toBe(1);
    expect(result.filesScanned.pi).toBe(1);
    expect(result.filesScanned.opencode).toBe(1);
    expect(result.filesScanned.openclaw).toBe(1);
    expect(result.filesScanned.codex).toBe(1);
  });

  // ===== OpenCode SQLite integration =====

  /**
   * Helper: create a mock openMessageDb factory that returns rows from an in-memory array.
   * Simulates the bun:sqlite adapter without requiring the actual runtime.
   */
  function mockOpenMessageDb(rows: Array<{ id: string; session_id: string; time_created: number; role?: string | null; data: string }>) {
    // Auto-populate role from data JSON if not explicitly provided
    const enrichedRows = rows.map((r) => ({
      ...r,
      role: r.role !== undefined ? r.role : (() => {
        try { return (JSON.parse(r.data) as Record<string, unknown>).role as string ?? null; } catch { return null; }
      })(),
    }));
    return (_dbPath: string) => ({
      queryMessages: (lastTimeCreated: number) =>
        enrichedRows.filter((r) => r.time_created >= lastTimeCreated),
      close: () => {},
    });
  }

  /** Helper: build a SQLite message row JSON data blob */
  function sqliteRowData(opts: {
    role: string;
    modelID?: string;
    input?: number;
    output?: number;
    timeCreated?: number;
    timeCompleted?: number;
  }): string {
    return JSON.stringify({
      role: opts.role,
      modelID: opts.modelID ?? "claude-sonnet-4-20250514",
      time: {
        created: opts.timeCreated ?? 1739600000000,
        completed: opts.timeCompleted ?? (opts.timeCreated ?? 1739600000000) + 5000,
      },
      tokens: opts.role === "assistant"
        ? { total: (opts.input ?? 100) + (opts.output ?? 50), input: opts.input ?? 100, output: opts.output ?? 50, reasoning: 0, cache: { read: 0, write: 0 } }
        : null,
    });
  }

  it("should sync OpenCode SQLite data to queue", async () => {
    const rows = [
      { id: "msg_001", session_id: "ses_001", time_created: 1739600000000, data: sqliteRowData({ role: "assistant", input: 5000, output: 800, timeCreated: 1739600000000 }) },
      { id: "msg_002", session_id: "ses_001", time_created: 1739600010000, data: sqliteRowData({ role: "user", timeCreated: 1739600010000 }) },
      { id: "msg_003", session_id: "ses_001", time_created: 1739600020000, data: sqliteRowData({ role: "assistant", input: 3000, output: 200, timeCreated: 1739600020000 }) },
    ];

    // Create a dummy DB file so stat() succeeds
    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const result = await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(rows),
    });

    // 2 assistant messages with tokens → 2 deltas
    expect(result.totalDeltas).toBe(2);
    expect(result.sources.opencode).toBe(2);
    expect(result.totalRecords).toBeGreaterThanOrEqual(1);
  });

  it("should be incremental for OpenCode SQLite (second sync with no new rows)", async () => {
    const rows = [
      { id: "msg_001", session_id: "ses_001", time_created: 1739600000000, data: sqliteRowData({ role: "assistant", input: 5000, output: 800, timeCreated: 1739600000000 }) },
    ];

    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const r1 = await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(rows),
    });
    expect(r1.totalDeltas).toBe(1);

    // Second sync: cursor has advanced, no new rows
    const r2 = await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(rows),
    });
    expect(r2.totalDeltas).toBe(0);
    expect(r2.totalRecords).toBe(0);
  });

  it("should dedup SQLite rows against JSON messageKeys during overlap window", async () => {
    // Simulate overlap: same message exists in both JSON file and SQLite

    // Step 1: sync the JSON file first
    const ocDir = join(dataDir, "opencode", "message", "ses_001");
    await mkdir(ocDir, { recursive: true });
    await writeFile(
      join(ocDir, "msg_001.json"),
      opencodeMsg(1739600000000, 14967, 437),
    );

    const r1 = await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });
    expect(r1.totalDeltas).toBe(1);
    expect(r1.sources.opencode).toBe(1);

    // Step 2: now sync with SQLite containing the SAME message + a new one
    const dbDir = join(dataDir, "opencode");
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const sqliteRows = [
      // Same message as JSON — should be deduped
      { id: "msg_001", session_id: "ses_001", time_created: 1739600000000, data: sqliteRowData({ role: "assistant", input: 14967, output: 437, timeCreated: 1739600000000 }) },
      // New message — should be included
      { id: "msg_002", session_id: "ses_001", time_created: 1739600020000, data: sqliteRowData({ role: "assistant", input: 3000, output: 200, timeCreated: 1739600020000 }) },
    ];

    const r2 = await executeSync({
      stateDir,
      openCodeMessageDir: join(dataDir, "opencode", "message"),
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(sqliteRows),
    });

    // JSON file unchanged (triple-check skip) → 0 from JSON
    // SQLite: msg_001 deduped, msg_002 is new → 1 from SQLite
    expect(r2.sources.opencode).toBe(1);
    expect(r2.totalDeltas).toBe(1);
  });

  it("should gracefully skip when SQLite DB file does not exist", async () => {
    const result = await executeSync({
      stateDir,
      openCodeDbPath: "/nonexistent/opencode.db",
      openMessageDb: mockOpenMessageDb([]),
    });

    expect(result.totalDeltas).toBe(0);
    expect(result.sources.opencode).toBe(0);
    // A DB that is not on disk was not scanned. Counting the driver run would
    // print "OpenCode: 1 db" on machines that never installed OpenCode, which
    // is the same lie the Hermes pre-check already avoids.
    expect(result.dbsScanned.opencode).toBe(0);
  });

  it("should gracefully handle when openMessageDb returns null", async () => {
    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const result = await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: () => null,
    });

    expect(result.totalDeltas).toBe(0);
    expect(result.sources.opencode).toBe(0);
  });

  it("should not lose same-millisecond rows at the cursor boundary", async () => {
    // Two assistant messages at the exact same time_created.
    // After first sync processes both, the cursor should track
    // their IDs so the second sync doesn't re-process them.
    const sameMs = 1739600000000;
    const rows = [
      { id: "msg_A", session_id: "ses_001", time_created: sameMs, data: sqliteRowData({ role: "assistant", input: 100, output: 50, timeCreated: sameMs }) },
      { id: "msg_B", session_id: "ses_001", time_created: sameMs, data: sqliteRowData({ role: "assistant", input: 200, output: 100, timeCreated: sameMs }) },
    ];

    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    // First sync: both rows are new → 2 deltas
    const r1 = await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(rows),
    });
    expect(r1.totalDeltas).toBe(2);
    expect(r1.sources.opencode).toBe(2);

    // Second sync: cursor's lastTimeCreated == sameMs, lastProcessedIds == [msg_A, msg_B]
    // The >= query returns both rows again, but they're filtered out by prevProcessedIds
    const r2 = await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(rows),
    });
    expect(r2.totalDeltas).toBe(0);
    expect(r2.totalRecords).toBe(0);
  });

  it("should process a new row at the same millisecond as the cursor boundary", async () => {
    const sameMs = 1739600000000;
    const rowsBatch1 = [
      { id: "msg_A", session_id: "ses_001", time_created: sameMs, data: sqliteRowData({ role: "assistant", input: 100, output: 50, timeCreated: sameMs }) },
    ];

    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    // First sync: msg_A processed
    const r1 = await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(rowsBatch1),
    });
    expect(r1.totalDeltas).toBe(1);

    // A new row arrives at the same millisecond (rare but possible)
    const rowsBatch2 = [
      ...rowsBatch1,
      { id: "msg_B", session_id: "ses_001", time_created: sameMs, data: sqliteRowData({ role: "assistant", input: 200, output: 100, timeCreated: sameMs }) },
    ];

    // Second sync: msg_A deduped, msg_B is new → 1 delta
    const r2 = await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(rowsBatch2),
    });
    expect(r2.totalDeltas).toBe(1);
    expect(r2.sources.opencode).toBe(1);
  });

  it("should emit warning when DB exists but openMessageDb adapter is missing", async () => {
    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const events: Array<{ source: string; phase: string; message?: string }> = [];

    await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      // openMessageDb intentionally NOT provided
      onProgress: (e) => events.push({ source: e.source, phase: e.phase, message: e.message }),
    });

    const warnEvent = events.find(
      (e) => e.source === "opencode-sqlite" && e.phase === "warn",
    );
    expect(warnEvent).toBeDefined();
    expect(warnEvent!.message).toContain("SQLite is not available");
  });

  it("should emit warning when openMessageDb returns null (DB can't be opened)", async () => {
    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const events: Array<{ source: string; phase: string; message?: string }> = [];

    await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: () => null,
      onProgress: (e) => events.push({ source: e.source, phase: e.phase, message: e.message }),
    });

    const warnEvent = events.find(
      (e) => e.source === "opencode-sqlite" && e.phase === "warn",
    );
    expect(warnEvent).toBeDefined();
    expect(warnEvent!.message).toContain("Failed to open");
  });

  // ===== OpenClaw parse error branch (lines 446-454) =====

  it("should emit warning and continue when OpenClaw parser throws", async () => {
    // Good OpenClaw file
    const goodDir = join(dataDir, ".openclaw", "agents", "a1", "sessions");
    await mkdir(goodDir, { recursive: true });
    await writeFile(
      join(goodDir, "session-good.jsonl"),
      `${openclawLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    // Bad OpenClaw file
    const badDir = join(dataDir, ".openclaw", "agents", "a2", "sessions");
    await mkdir(badDir, { recursive: true });
    await writeFile(
      join(badDir, "session-bad.jsonl"),
      `${openclawLine("2026-03-07T10:15:00.000Z", 3000, 400)}\n`,
    );

    // Spy on the parser to throw for the bad file
    const openclawParser = await import("../parsers/openclaw.js");
    const origParse = openclawParser.parseOpenClawFile;
    const spy = vi
      .spyOn(openclawParser, "parseOpenClawFile")
      .mockImplementation(async (opts) => {
        if (opts.filePath.includes("session-bad")) {
          throw new Error("Simulated openclaw parser crash");
        }
        return origParse(opts);
      });

    const events: Array<{ source: string; phase: string; message?: string }> = [];

    try {
      const result = await executeSync({
        stateDir,
        openclawDir: join(dataDir, ".openclaw"),
        onProgress: (e) =>
          events.push({ source: e.source, phase: e.phase, message: e.message }),
      });

      // Good file data should still be synced
      expect(result.sources.openclaw).toBe(1);

      // Verify a warning was emitted for the bad file
      const warnEvents = events.filter(
        (e) => e.source === "openclaw" && e.phase === "warn",
      );
      expect(warnEvents).toHaveLength(1);
      expect(warnEvents[0].message).toContain("Simulated openclaw parser crash");
    } finally {
      spy.mockRestore();
    }
  });

  // ===== Codex parse error branch (lines 510-517) =====

  it("should emit warning and continue when Codex parser throws", async () => {
    // Good Codex file
    const goodDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(goodDir, { recursive: true });
    await writeFile(
      join(goodDir, "rollout-good.jsonl"),
      `${codexLines("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    // Bad Codex file
    await writeFile(
      join(goodDir, "rollout-bad.jsonl"),
      `${codexLines("2026-03-07T10:16:00.000Z", 3000, 400)}\n`,
    );

    // Spy on the parser to throw for the bad file
    const codexParser = await import("../parsers/codex.js");
    const origParse = codexParser.parseCodexFile;
    const spy = vi
      .spyOn(codexParser, "parseCodexFile")
      .mockImplementation(async (opts) => {
        if (opts.filePath.includes("rollout-bad")) {
          throw new Error("Simulated codex parser crash");
        }
        return origParse(opts);
      });

    const events: Array<{ source: string; phase: string; message?: string }> = [];

    try {
      const result = await executeSync({
        stateDir,
        codexSessionsDir: join(dataDir, ".codex", "sessions"),
        onProgress: (e) =>
          events.push({ source: e.source, phase: e.phase, message: e.message }),
      });

      // Good file data should still be synced
      expect(result.sources.codex).toBe(1);

      // Verify a warning was emitted for the bad file
      const warnEvents = events.filter(
        (e) => e.source === "codex" && e.phase === "warn",
      );
      expect(warnEvents).toHaveLength(1);
      expect(warnEvents[0].message).toContain("Simulated codex parser crash");
    } finally {
      spy.mockRestore();
    }
  });

  // ===== Gemini parse error branch with onProgress (lines 198-203) =====

  it("should emit warning and continue when Pi parser throws", async () => {
    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-gem-err");
    await mkdir(piDir, { recursive: true });

    // Good file
    await writeFile(
      join(piDir, "session-good.jsonl"),
      piSession("2026-03-07T11:00:00.000Z", 2000, 200),
    );

    // Bad file — will be forced to throw via spy
    await writeFile(
      join(piDir, "session-bad.jsonl"),
      piSession("2026-03-07T12:00:00.000Z", 3000, 300),
    );

    const piParser = await import("../parsers/pi.js");
    const origParse = piParser.parsePiFile;
    const spy = vi
      .spyOn(piParser, "parsePiFile")
      .mockImplementation(async (opts) => {
        if (opts.filePath.includes("session-bad")) {
          throw new Error("Simulated pi parser crash");
        }
        return origParse(opts);
      });

    const events: Array<{ source: string; phase: string; message?: string }> = [];

    try {
      const result = await executeSync({
        stateDir,
        piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
        onProgress: (e) =>
          events.push({ source: e.source, phase: e.phase, message: e.message }),
      });

      // Good file data should still be synced
      expect(result.sources.pi).toBe(1);

      // Verify a warning was emitted for the bad file
      const warnEvents = events.filter(
        (e) => e.source === "pi" && e.phase === "warn",
      );
      expect(warnEvents).toHaveLength(1);
      expect(warnEvents[0].message).toContain("Simulated pi parser crash");
    } finally {
      spy.mockRestore();
    }
  });

  // ===== OpenCode parse error branch with onProgress (lines 277-283) =====

  it("should emit warning and continue when OpenCode parser throws", async () => {
    const msgDir = join(dataDir, "opencode-err", "message");

    // Good file in a session dir
    const sesDir1 = join(msgDir, "ses_good");
    await mkdir(sesDir1, { recursive: true });
    await writeFile(join(sesDir1, "msg_001.json"), opencodeMsg(1741320000000, 100, 50));

    // Bad file in another session dir — will be forced to throw via spy
    const sesDir2 = join(msgDir, "ses_bad");
    await mkdir(sesDir2, { recursive: true });
    await writeFile(join(sesDir2, "msg_001.json"), opencodeMsg(1741321000000, 200, 100));

    const ocParser = await import("../parsers/opencode.js");
    const origParse = ocParser.parseOpenCodeFile;
    const spy = vi
      .spyOn(ocParser, "parseOpenCodeFile")
      .mockImplementation(async (opts) => {
        if (opts.filePath.includes("ses_bad")) {
          throw new Error("Simulated opencode parser crash");
        }
        return origParse(opts);
      });

    const events: Array<{ source: string; phase: string; message?: string }> = [];

    try {
      const result = await executeSync({
        stateDir,
        openCodeMessageDir: msgDir,
        onProgress: (e) =>
          events.push({ source: e.source, phase: e.phase, message: e.message }),
      });

      // Good file data should still be synced
      expect(result.sources.opencode).toBeGreaterThanOrEqual(1);

      // Verify a warning was emitted for the bad file
      const warnEvents = events.filter(
        (e) => e.source === "opencode" && e.phase === "warn",
      );
      expect(warnEvents).toHaveLength(1);
      expect(warnEvents[0].message).toContain("Simulated opencode parser crash");
    } finally {
      spy.mockRestore();
    }
  });

  // ===== OpenCode file-level skip with onProgress (lines 264-268) =====

  it("should emit parse progress for OpenCode file-level skip on unchanged file", async () => {
    const msgDir = join(dataDir, "opencode-fskip", "message");
    const sesDir = join(msgDir, "ses_fskip");
    await mkdir(sesDir, { recursive: true });
    await writeFile(join(sesDir, "msg_001.json"), opencodeMsg(1741320000000, 100, 50));

    // First sync without onProgress to establish cursors
    await executeSync({
      stateDir,
      openCodeMessageDir: msgDir,
    });

    // Add a new file to the session dir to change dir mtime (but keep msg_001 unchanged)
    await new Promise((r) => setTimeout(r, 50));
    await writeFile(join(sesDir, "msg_002.json"), opencodeMsg(1741320300000, 150, 75));

    // Second sync with onProgress — dir mtime changed, so dir is scanned.
    // msg_001 has same inode+mtime+size → file-level skip path fires.
    const events: Array<{ source: string; phase: string; current?: number; total?: number }> = [];
    const result = await executeSync({
      stateDir,
      openCodeMessageDir: msgDir,
      onProgress: (e) => events.push({
        source: e.source,
        phase: e.phase,
        current: e.current,
        total: e.total,
      }),
    });

    // msg_002 is new, so at least 1 delta from it
    expect(result.sources.opencode).toBeGreaterThanOrEqual(1);

    // Verify parse progress events were fired (both for skipped and parsed files)
    const parseEvents = events.filter(
      (e) => e.source === "opencode" && e.phase === "parse" && e.current !== undefined,
    );
    expect(parseEvents.length).toBeGreaterThanOrEqual(2); // at least 2 files
  });

  // ===== OpenCode SQLite onProgress for parse detail (lines 381-384) =====

  it("should emit parse progress for OpenCode SQLite data with onProgress", async () => {
    const dbDir = join(dataDir, "opencode-sqlprog");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const events: Array<{ source: string; phase: string; message?: string }> = [];

    await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: (_p: string) => ({
        queryMessages: (_lastTs: number) => [
          {
            id: "msg_sql_001",
            session_id: "ses_sql_001",
            role: "assistant",
            time_created: 1741320000000,
            data: JSON.stringify({
              role: "assistant",
              modelID: "claude-opus-4.6",
              time: { created: 1741320000000, completed: 1741320001000 },
              tokens: { total: 150, input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
            }),
          },
        ],
        close: () => {},
      }),
      onProgress: (e) => events.push({ source: e.source, phase: e.phase, message: e.message }),
    });

    // Verify SQLite discover event
    const discoverEvents = events.filter(
      (e) => e.source === "opencode" && e.phase === "discover",
    );
    expect(discoverEvents).toHaveLength(1);

    // Verify SQLite parse progress event with delta details
    const parseEvents = events.filter(
      (e) => e.source === "opencode" && e.phase === "parse",
    );
    expect(parseEvents).toHaveLength(1);
    expect(parseEvents[0].message).toContain("Parsed");
    expect(parseEvents[0].message).toContain("deltas");
  });

  // ===== OpenCode SQLite with no rows at all (line 395: rawRows empty fallback) =====

  it("should handle empty SQLite queryMessages result gracefully", async () => {
    const dbDir = join(dataDir, "opencode-sqlempty");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const result = await executeSync({
      stateDir,
      openCodeDbPath: dbPath,
      openMessageDb: (_p: string) => ({
        queryMessages: (_lastTs: number) => [],
        close: () => {},
      }),
    });

    expect(result.totalDeltas).toBe(0);
    expect(result.sources.opencode).toBe(0);
  });

  // ===== Token inflation fix tests (Step 1 — overwrite + cursor-after-queue) =====

  it("should not inflate queue on cursor reset (full-scan overwrite)", async () => {
    // Scenario: sync once → delete cursors → sync again → queue should have
    // the same values as the first sync (not 2x).
    const claudeDir = join(dataDir, ".claude", "projects", "proj-inflate");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 800)}\n`,
    );

    // First sync
    const r1 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });
    expect(r1.totalRecords).toBe(1);

    // Read queue to check initial values
    const queueRaw1 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records1 = queueRaw1.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records1).toHaveLength(1);
    expect(records1[0].input_tokens).toBe(5000);
    expect(records1[0].output_tokens).toBe(800);

    // Delete cursors (simulate cursor reset)
    const { rm: rmFile } = await import("node:fs/promises");
    await rmFile(join(stateDir, "cursors.json"), { force: true });

    // Second sync — full-scan branch should overwrite, not accumulate
    const r2 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });
    expect(r2.totalRecords).toBe(1);

    // Queue should have the SAME values (not 2x)
    const queueRaw2 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records2 = queueRaw2.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records2).toHaveLength(1);
    expect(records2[0].input_tokens).toBe(5000);  // NOT 10000
    expect(records2[0].output_tokens).toBe(800);   // NOT 1600
  });

  it("should accumulate incremental syncs correctly (SUM branch)", async () => {
    // Scenario: two incremental syncs without upload → queue should
    // contain the SUM of both syncs' deltas.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-incr");
    await mkdir(claudeDir, { recursive: true });
    const filePath = join(claudeDir, "session.jsonl");
    await writeFile(
      filePath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // First sync
    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });

    // Append more data to the same file (same half-hour bucket)
    const existing = await readFile(filePath, "utf-8");
    await writeFile(
      filePath,
      `${existing + claudeLine("2026-03-07T10:20:00.000Z", 2000, 200)}\n`,
    );

    // Second sync — incremental branch should SUM old + new
    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    // Should be aggregated into one record with SUM
    const claudeRecs = records.filter((r) => r.source === "claude-code");
    expect(claudeRecs).toHaveLength(1);
    expect(claudeRecs[0].input_tokens).toBe(3000);  // 1000 + 2000
    expect(claudeRecs[0].output_tokens).toBe(300);   // 100 + 200
  });

  it("should not inflate on upload failure + cursor reset", async () => {
    // Scenario: sync → upload fails (offset not advanced) → cursor reset → sync again
    // Queue should have the fresh full-scan values, not accumulated garbage.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-upfail");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 4000, 600)}\n`,
    );

    // First sync
    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });

    // Simulate upload failure: don't advance offset, so queue still has data

    // Delete cursors
    const { rm: rmFile } = await import("node:fs/promises");
    await rmFile(join(stateDir, "cursors.json"), { force: true });

    // Second sync — full-scan should overwrite the stale queue
    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records).toHaveLength(1);
    expect(records[0].input_tokens).toBe(4000);  // NOT 8000
    expect(records[0].output_tokens).toBe(600);   // NOT 1200
  });

  it("should preserve cursor-after-queue write order (queue written before cursors)", async () => {
    // Verify the new write order: if queue.overwrite throws, cursors should
    // NOT be saved — so the next sync re-processes everything.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-order");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // Spy on LocalQueue.overwrite to throw (simulating crash during queue write)
    const localQueueModule = await import("../storage/local-queue.js");
    const spy = vi.spyOn(localQueueModule.LocalQueue.prototype, "overwrite")
      .mockRejectedValue(new Error("Simulated queue write crash"));

    try {
      await executeSync({
        stateDir,
        claudeDir: join(dataDir, ".claude"),
      }).catch(() => {
        // Expected — queue write failed
      });
    } finally {
      spy.mockRestore();
    }

    // Cursors should NOT be saved (cursor-after-queue means queue crash
    // prevents cursor save)
    const { CursorStore } = await import("../storage/cursor-store.js");
    const cursorStore = new CursorStore(stateDir);
    const cursors = await cursorStore.load();
    expect(Object.keys(cursors.files)).toHaveLength(0);

    // Normal sync recovers the committed records exactly once
    const result = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });
    expect(result.totalDeltas).toBe(0);
    expect(result.totalRecords).toBe(0);
    const recovered = JSON.parse((await readFile(join(stateDir, "queue.jsonl"), "utf8")).trim());
    expect(recovered.total_tokens).toBe(1100);
  });

  // ===== Bug A: Partial replay inflation (inode change on single file) =====

  it("should not inflate when a single file's inode changes (partial replay)", async () => {
    // Scenario: sync Claude file → file gets replaced (new inode, same content)
    // → sync again → queue should have same values (not 2x).
    // This tests the bug where a single driver's inode reset causes
    // partial replay that gets SUM'd with the existing queue.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-inode");
    await mkdir(claudeDir, { recursive: true });
    const filePath = join(claudeDir, "session.jsonl");
    const content = `${claudeLine("2026-03-07T10:15:00.000Z", 3000, 300)}\n`;
    await writeFile(filePath, content);

    // First sync
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });

    const queueRaw1 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records1 = queueRaw1.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records1).toHaveLength(1);
    expect(records1[0].input_tokens).toBe(3000);

    // Simulate inode change: replace the file on disk with the same content
    await replaceFileWithNewInode(filePath, content);

    // Second sync — inode changed, driver will replay from offset 0
    // With the fix, sync should detect inode change → full rescan → overwrite
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });

    const queueRaw2 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records2 = queueRaw2.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records2).toHaveLength(1);
    expect(records2[0].input_tokens).toBe(3000);  // NOT 6000
    expect(records2[0].output_tokens).toBe(300);   // NOT 600
  });

  it("should not inflate when inode changes with multiple sources active", async () => {
    // Scenario: Claude + Pi both synced. Claude file inode changes.
    // Queue should reflect correct values for BOTH sources.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-multi");
    await mkdir(claudeDir, { recursive: true });
    const claudePath = join(claudeDir, "session.jsonl");
    const claudeContent = `${claudeLine("2026-03-07T10:15:00.000Z", 3000, 300)}\n`;
    await writeFile(claudePath, claudeContent);

    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-multi");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, "session-2026-03-07.jsonl"),
      piSession("2026-03-07T10:15:00.000Z", 2000, 200),
    );

    // First sync — both sources
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
    });

    // Simulate Claude file inode change
    await replaceFileWithNewInode(claudePath, claudeContent);

    // Second sync
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
    });

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const claude = records.find((r) => r.source === "claude-code");
    const pi = records.find((r) => r.source === "pi");
    expect(claude).toBeDefined();
    expect(pi).toBeDefined();
    expect(claude!.input_tokens).toBe(3000);  // NOT 6000
    expect(pi!.input_tokens).toBe(2000);  // Preserved, not lost
  });

  // ===== Bug A2: Partial replay inflation (single cursor entry missing/corrupted) =====

  it("should not inflate when a single file's cursor entry is missing", async () => {
    // Scenario: sync Claude + Pi → manually delete Claude cursor entry →
    // sync again → Claude driver replays from offset 0 (full file content)
    // In the old code, this runs through the incremental SUM branch → 2× inflation.
    // With the fix, sync should detect the missing cursor → full rescan → overwrite.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-cursor-miss");
    await mkdir(claudeDir, { recursive: true });
    const claudePath = join(claudeDir, "session.jsonl");
    await writeFile(
      claudePath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-cursor-miss");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, "session-2026-03-07.jsonl"),
      piSession("2026-03-07T10:15:00.000Z", 2000, 200),
    );

    // First sync — both sources
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
    });

    // Verify initial queue state
    const queueRaw1 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records1 = queueRaw1.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const claude1 = records1.find((r) => r.source === "claude-code");
    const pi1 = records1.find((r) => r.source === "pi");
    expect(claude1!.input_tokens).toBe(1000);
    expect(pi1!.input_tokens).toBe(2000);

    // Tamper with cursors.json: delete only the Claude file cursor entry
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    cursorsData.files = Object.fromEntries(Object.entries(cursorsData.files).filter(
      ([key]) => !(key.includes("proj-cursor-miss") && key.includes(".claude")),
    ));
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Second sync — Claude cursor is missing, Pi cursor exists
    // Without fix: Claude replays from 0 → incremental SUM → 2000/200 (2×)
    // With fix: detects missing cursor → full rescan → overwrite → 1000/100
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
    });

    const queueRaw2 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records2 = queueRaw2.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const claude2 = records2.find((r) => r.source === "claude-code");
    const pi2 = records2.find((r) => r.source === "pi");
    expect(claude2).toBeDefined();
    expect(pi2).toBeDefined();
    expect(claude2!.input_tokens).toBe(1000);   // NOT 2000
    expect(claude2!.output_tokens).toBe(100);    // NOT 200
    expect(pi2!.input_tokens).toBe(2000);    // Preserved
    expect(pi2!.output_tokens).toBe(200);    // Preserved
  });

  it("does not double the queue when a failed file is re-read after a full scan", async () => {
    // Scenario: cursors.json is lost (reset / corruption) so the next run is a
    // full scan; one file's parser throws during it while another succeeds.
    // The successful file's rebucketing removed the failed file's bucket from
    // this scan's output, so `carriedRecords` kept its previous queue row;
    // the failed path was also excluded from knownFilePaths, so once the
    // parser recovered the file looked brand new and the next incremental
    // scan SUMmed its entire history on top of that carried row.
    const goodDir = join(dataDir, ".claude", "projects", "proj-r64-good");
    const badDir = join(dataDir, ".claude", "projects", "proj-r64-bad");
    await mkdir(goodDir, { recursive: true });
    await mkdir(badDir, { recursive: true });
    await writeFile(
      join(goodDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );
    await writeFile(
      join(badDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:30:00.000Z", 2000, 200)}\n`,
    );

    await executeSync({ stateDir, deviceId: "dev-1", claudeDir: join(dataDir, ".claude") });
    const initial = (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(initial).toHaveLength(2);

    // Lose every cursor: the next run is a full scan.
    await rm(join(stateDir, "cursors.json"), { force: true });

    const claudeParser = await import("../parsers/claude.js");
    const origParse = claudeParser.parseClaudeFile;
    const spy = vi.spyOn(claudeParser, "parseClaudeFile").mockImplementation(
      async (opts) => {
        if (opts.filePath.includes("proj-r64-bad")) throw new Error("Simulated parser explosion");
        return origParse(opts);
      },
    );
    try {
      await executeSync({ stateDir, deviceId: "dev-1", claudeDir: join(dataDir, ".claude") });
    } finally {
      spy.mockRestore();
    }

    // The parser recovered (e.g. the tool was upgraded) and the file synced.
    await executeSync({ stateDir, deviceId: "dev-1", claudeDir: join(dataDir, ".claude") });

    const records = (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const at1030 = records.find((r) => r.hour_start === "2026-03-07T10:30:00.000Z");
    expect(at1030).toBeDefined();
    expect(at1030!.input_tokens).toBe(2000); // NOT 4000 (SUM on top of the carried row)
  });

  it("keeps a hidden file source's knownFilePaths through a replay rescan", async () => {
    // Scenario: a replay restart (here, the OpenCode file gets a new inode)
    // clears every cursor and restarts as a full scan. While that rescan
    // runs, an entire file source cannot be examined (EACCES: the directory
    // mid-chmod, a volume stalling). Its queue rows are carried, but the old
    // clear-and-rescan save dropped every knownFilePaths marker with them,
    // so when the source returns no cursor and no marker exist and the next
    // incremental run reads the file from offset 0 and SUMs its whole
    // history on top of the carried row. prune already promises to keep the
    // marker when a path merely cannot be examined; ENOENT (a path that is
    // really gone) stays the documented accepted trade-off.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-r69-visible");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );
    const ocDir = join(dataDir, "opencode", "message", "ses_r69");
    await mkdir(ocDir, { recursive: true });
    const ocFile = join(ocDir, "msg_001.json");
    const ocBody = opencodeMsg(1771120749059, 10, 5);
    await writeFile(ocFile, ocBody);

    const opts = {
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    };
    await executeSync(opts);

    // Make the Claude tree unreadable, then force a replay via the OpenCode
    // inode. The full rescan can discover no Claude file and cannot stat it.
    const projectsDir = join(dataDir, ".claude", "projects");
    await chmod(projectsDir, 0o000);
    await replaceFileWithNewInode(ocFile, ocBody);
    try {
      await executeSync(opts);
    } finally {
      await chmod(projectsDir, 0o755);
    }

    // The source is readable again; the next run is incremental.
    await executeSync(opts);

    const rows = (await readFile(join(stateDir, "queue.jsonl"), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line) as QueueRecord);
    const claude = rows.find((r) => r.source === "claude-code");
    expect(claude).toBeDefined();
    expect(claude!.input_tokens).toBe(1000); // NOT 2000 (SUM over the carried row)
    expect(claude!.output_tokens).toBe(100); // NOT 200
  });

  it("should trigger one-time full rescan when upgrading from old cursors.json without knownFilePaths", async () => {
    // Scenario: existing cursors.json from pre-v1.6.0 lacks knownFilePaths.
    // First sync after upgrade should detect this and restart as full scan,
    // then populate knownFilePaths for future use.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-upgrade");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 500)}\n`,
    );

    // First sync — establishes cursors normally
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });

    // Simulate old cursors.json: remove knownFilePaths field
    // Keep accountingSchemaVersion so that check doesn't fire first.
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(cursorsData.knownFilePaths).toBeDefined();
    delete cursorsData.knownFilePaths;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Second sync — should detect missing knownFilePaths → full rescan
    // Queue should still have correct values (not inflated)
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records).toHaveLength(1);
    expect(records[0].input_tokens).toBe(5000);  // NOT 10000

    // Verify knownFilePaths was populated after the rescan
    const updatedCursors = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(updatedCursors.knownFilePaths).toBeDefined();
    expect(Object.keys(updatedCursors.knownFilePaths).length).toBeGreaterThan(0);
  });

  it("should trigger one-time full rescan when accountingSchemaVersion is missing", async () => {
    // Covers codex/copilot-cli/grok inclusive→disjoint migration: one global
    // schema stamp forces a full overwrite so historical buckets are not
    // SUM-mixed with new disjoint deltas.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-acct-schema");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 3000, 300)}\n`,
    );

    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });

    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(cursorsData.accountingSchemaVersion).toBeDefined();
    delete cursorsData.accountingSchemaVersion;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    const events: Array<{ phase: string; message?: string }> = [];
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      onProgress: (e) => events.push(e),
    });

    expect(
      events.some(
        (e) =>
          e.phase === "warn" &&
          e.message?.includes("Token accounting schema"),
      ),
    ).toBe(true);

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records).toHaveLength(1);
    expect(records[0]!.input_tokens).toBe(3000); // not doubled

    const updated = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(updated.accountingSchemaVersion).toBe(2);
  });

  it("should tombstone codex buckets removed by an accounting schema rescan", async () => {
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    const rolloutPath = join(codexDir, "rollout-acct-tombstone.jsonl");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      rolloutPath,
      `${codexLines("2026-03-07T11:15:00.000Z", 4000, 400)}\n`,
    );
    const codexSessionsDir = join(dataDir, ".codex", "sessions");

    await executeSync({ stateDir, deviceId: "dev-1", codexSessionsDir });

    // Upgrade accounting semantics. The rollout that produced the bucket is
    // gone, but other rollouts remain, so the codex rescan is still complete.
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    delete cursorsData.accountingSchemaVersion;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));
    await rm(rolloutPath);
    await writeFile(
      join(codexDir, "rollout-acct-survivor.jsonl"),
      `${codexLines("2026-03-07T12:15:00.000Z", 100, 10)}\n`,
    );

    await executeSync({ stateDir, deviceId: "dev-1", codexSessionsDir });

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const tombstone = records.find((r) => r.hour_start.startsWith("2026-03-07T11"));
    expect(tombstone).toMatchObject({
      source: "codex",
      device_id: "dev-1",
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 0,
    });
    // The zeroed token bucket needs a matching zero accounting snapshot: the
    // ledger still holds the v1 basis, and replaying it against a server whose
    // usage base is now 0 is answered `base_mismatch` forever (a permanently
    // pending annotation that cannot self-heal).
    const details = (await new AccountingQueue(stateDir).readFromOffset(0)).records;
    const detailTombstone = details.find((r) => r.hour_start.startsWith("2026-03-07T11"));
    expect(detailTombstone).toMatchObject({ source: "codex", basis: { total_tokens: 0 } });
  });

  it("should never tombstone non-codex buckets on an accounting rescan", async () => {
    // v2 corrects Codex accounting only. A Claude project whose raw logs the
    // user has since rotated away must keep its history — "absent from this
    // scan" is not "this history is wrong". The queue keeps the bucket (it may
    // still be pending an upload); nothing zero is ever written for it.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-acct-keep");
    const sessionPath = join(claudeDir, "session.jsonl");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      sessionPath,
      `${claudeLine("2026-03-07T11:15:00.000Z", 4000, 400)}\n`,
    );
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      join(codexDir, "rollout-acct-keep.jsonl"),
      `${codexLines("2026-03-07T12:15:00.000Z", 100, 10)}\n`,
    );

    const dirs = {
      claudeDir: join(dataDir, ".claude"),
      codexSessionsDir: join(dataDir, ".codex", "sessions"),
    };
    await executeSync({ stateDir, deviceId: "dev-1", ...dirs });

    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    delete cursorsData.accountingSchemaVersion;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));
    await rm(sessionPath);

    await executeSync({ stateDir, deviceId: "dev-1", ...dirs });

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const kept = records.find((r) => r.source === "claude-code");
    expect(kept).toMatchObject({ total_tokens: 4400, hour_start: "2026-03-07T11:00:00.000Z" });
  });

  it("should not tombstone when codex discovered nothing (dir missing or unmounted)", async () => {
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      join(codexDir, "rollout-acct-gone.jsonl"),
      `${codexLines("2026-03-07T11:15:00.000Z", 4000, 400)}\n`,
    );
    const codexSessionsDir = join(dataDir, ".codex", "sessions");

    await executeSync({ stateDir, deviceId: "dev-1", codexSessionsDir });

    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    delete cursorsData.accountingSchemaVersion;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));
    // Whole sessions tree unavailable — zero rollouts discovered.
    await rm(codexSessionsDir, { recursive: true });

    await executeSync({ stateDir, deviceId: "dev-1", codexSessionsDir });

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as QueueRecord);
    // No zero-value tombstone is emitted, so the already-uploaded server row
    // for that hour survives the migration.
    expect(records.some((r) => r.total_tokens === 0)).toBe(false);
  });

  it("should not tombstone when a codex rollout failed to parse", async () => {
    const codexDir = join(dataDir, ".codex", "sessions", "2026", "03", "07");
    await mkdir(codexDir, { recursive: true });
    const gonePath = join(codexDir, "rollout-acct-fail-a.jsonl");
    await writeFile(gonePath, `${codexLines("2026-03-07T11:15:00.000Z", 4000, 400)}\n`);
    const codexSessionsDir = join(dataDir, ".codex", "sessions");

    await executeSync({ stateDir, deviceId: "dev-1", codexSessionsDir });

    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    delete cursorsData.accountingSchemaVersion;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // The rollout that produced the bucket is gone and the one that remains
    // cannot be read. A partial rescan must not be mistaken for evidence that
    // the missing hour should be deleted.
    await rm(gonePath);
    await writeFile(
      join(codexDir, "rollout-acct-fail-b.jsonl"),
      `${codexLines("2026-03-07T12:15:00.000Z", 100, 10)}\n`,
    );

    // Dynamic import: vi.spyOn needs the live module namespace object, which a
    // static named import does not provide.
    const codexParser = await import("../parsers/codex.js");
    const spy = vi
      .spyOn(codexParser, "parseCodexFile")
      .mockRejectedValue(new Error("Simulated unreadable rollout"));

    try {
      await executeSync({ stateDir, deviceId: "dev-1", codexSessionsDir });
    } finally {
      spy.mockRestore();
    }

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as QueueRecord);
    expect(records.some((r) => r.total_tokens === 0)).toBe(false);
  });

  it("should not tombstone when a codex directory could not be read", async () => {
    // Directory-walk errors are swallowed by design (one bad subtree must not
    // fail a sync), so an unreadable day directory looks exactly like "those
    // rollouts are gone". Zeroing on that would destroy valid history.
    const sessionsDir = join(dataDir, ".codex", "sessions");
    const keptDir = join(sessionsDir, "2026", "03", "07");
    const blockedDir = join(sessionsDir, "2026", "03", "08");
    await mkdir(keptDir, { recursive: true });
    await mkdir(blockedDir, { recursive: true });
    await writeFile(
      join(keptDir, "rollout-acct-readable.jsonl"),
      `${codexLines("2026-03-07T11:15:00.000Z", 100, 10)}\n`,
    );
    await writeFile(
      join(blockedDir, "rollout-acct-blocked.jsonl"),
      `${codexLines("2026-03-08T11:15:00.000Z", 4000, 400)}\n`,
    );

    await executeSync({ stateDir, deviceId: "dev-1", codexSessionsDir: sessionsDir });

    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    delete cursorsData.accountingSchemaVersion;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    await chmod(blockedDir, 0o000);
    try {
      await executeSync({ stateDir, deviceId: "dev-1", codexSessionsDir: sessionsDir });
    } finally {
      await chmod(blockedDir, 0o755);
    }

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as QueueRecord);
    // The hour behind the unreadable directory keeps its server row.
    expect(records.some((r) => r.total_tokens === 0)).toBe(false);
  });

  it("should allow genuinely new files without triggering rescan", async () => {
    // Scenario: sync Claude → add a new Pi file → sync again.
    // The new Pi file should be picked up in incremental mode (SUM),
    // NOT trigger a full rescan, because it's not in knownFilePaths.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-newfile");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // First sync — only Claude
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });

    const queueRaw1 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records1 = queueRaw1.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records1).toHaveLength(1);
    expect(records1[0].source).toBe("claude-code");
    expect(records1[0].input_tokens).toBe(1000);

    // Add a genuinely new Pi file
    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-newfile");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, "session-2026-03-07.jsonl"),
      piSession("2026-03-07T10:15:00.000Z", 2000, 200),
    );

    // Second sync — Claude + Pi, incremental
    const r2 = await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
    });

    // Should pick up only the new Pi delta (Claude skipped, unchanged)
    expect(r2.totalDeltas).toBe(1);
    expect(r2.sources.pi).toBe(1);
    expect(r2.sources.claude).toBe(0);

    // Queue should have both sources with correct values
    const queueRaw2 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records2 = queueRaw2.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const claude = records2.find((r) => r.source === "claude-code");
    const pi = records2.find((r) => r.source === "pi");
    expect(claude!.input_tokens).toBe(1000);  // Preserved from first sync
    expect(pi!.input_tokens).toBe(2000);  // New file, correctly SUM'd
  });

  // ===== Bug A2b: SQLite cursor entry lost (DB-based driver cursor-loss detection) =====

  it("should not inflate when openCodeSqlite cursor entry is lost but file cursors exist", async () => {
    // Scenario: sync Claude + OpenCode SQLite → manually delete openCodeSqlite
    // cursor entry → sync again → SQLite driver replays from rowId 0.
    // Without fix: incremental SUM → 2× inflation.
    // With fix: detects missing DB cursor via knownDbSources → full rescan → overwrite.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-dbcursor-loss");
    await mkdir(claudeDir, { recursive: true });
    const claudePath = join(claudeDir, "session.jsonl");
    await writeFile(
      claudePath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy-sqlite-db");

    const sqliteRows = [
      { id: "msg_001", session_id: "ses_001", time_created: 1739600000000, data: sqliteRowData({ role: "assistant", input: 500, output: 200, timeCreated: 1739600000000 }) },
    ];

    // First sync — both Claude (file) + OpenCode SQLite (DB)
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(sqliteRows),
    });

    // Verify initial queue state
    const queueRaw1 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records1 = queueRaw1.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const claude1 = records1.find((r) => r.source === "claude-code");
    const oc1 = records1.find((r) => r.source === "opencode");
    expect(claude1!.input_tokens).toBe(1000);
    expect(oc1!.input_tokens).toBe(500);

    // Verify knownDbSources was populated
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(cursorsData.knownDbSources).toBeDefined();
    expect(cursorsData.knownDbSources.openCodeSqlite).toBe(true);

    // Tamper: delete only the openCodeSqlite cursor entry (keep file cursors)
    delete cursorsData.openCodeSqlite;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Second sync — SQLite cursor is missing, file cursors still exist
    // Without fix: SQLite replays from 0 → SUM → 1000/400 (2×)
    // With fix: detects missing DB cursor → full rescan → overwrite → 500/200
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(sqliteRows),
    });

    const queueRaw2 = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records2 = queueRaw2.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const claude2 = records2.find((r) => r.source === "claude-code");
    const oc2 = records2.find((r) => r.source === "opencode");
    expect(claude2).toBeDefined();
    expect(oc2).toBeDefined();
    expect(oc2!.input_tokens).toBe(500);   // NOT 1000
    expect(oc2!.output_tokens).toBe(200);   // NOT 400
    expect(claude2!.input_tokens).toBe(1000);  // Preserved
    expect(claude2!.output_tokens).toBe(100);  // Preserved
  });

  it("should backfill knownDbSources from existing openCodeSqlite cursor on upgrade", async () => {
    // Scenario: cursors.json has knownFilePaths (v1.6.0) but NOT knownDbSources
    // (pre-fix). If openCodeSqlite cursor exists, knownDbSources should be
    // backfilled without triggering a full rescan.
    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy-sqlite-db");

    const sqliteRows = [
      { id: "msg_001", session_id: "ses_001", time_created: 1739600000000, data: sqliteRowData({ role: "assistant", input: 500, output: 200, timeCreated: 1739600000000 }) },
    ];

    // First sync — establishes cursor with knownDbSources
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(sqliteRows),
    });

    // Simulate v1.6.0 cursors: has knownFilePaths but NOT knownDbSources
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(cursorsData.knownDbSources).toBeDefined();
    delete cursorsData.knownDbSources;
    // Ensure knownFilePaths exists (v1.6.0+)
    if (!cursorsData.knownFilePaths) cursorsData.knownFilePaths = {};
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Second sync — should backfill knownDbSources, not inflate
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(sqliteRows),
    });

    // Verify knownDbSources was backfilled
    const updatedCursors = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(updatedCursors.knownDbSources).toBeDefined();
    expect(updatedCursors.knownDbSources.openCodeSqlite).toBe(true);

    // Verify no inflation
    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const oc = records.find((r) => r.source === "opencode");
    expect(oc!.input_tokens).toBe(500);  // NOT 1000
  });

  it("should trigger full rescan when knownDbSources is missing AND openCodeSqlite cursor already lost (upgrade edge case)", async () => {
    // Edge case: cursors.json has knownFilePaths (v1.6.0+) but NOT
    // knownDbSources, AND the openCodeSqlite cursor is already gone.
    // Without a full rescan, the SQLite driver replays from rowId 0 and
    // the incremental SUM branch doubles the totals.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-edge");
    await mkdir(claudeDir, { recursive: true });
    const claudePath = join(claudeDir, "session.jsonl");
    await writeFile(
      claudePath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy-sqlite-db");

    const sqliteRows = [
      { id: "msg_001", session_id: "ses_001", time_created: 1739600000000, data: sqliteRowData({ role: "assistant", input: 500, output: 200, timeCreated: 1739600000000 }) },
    ];

    // First sync — both Claude + OpenCode SQLite
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(sqliteRows),
    });

    // Simulate intermediate cursor state:
    //   - knownFilePaths present (v1.6.0+)
    //   - knownDbSources absent (pre-fix)
    //   - openCodeSqlite cursor already deleted (lost)
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    delete cursorsData.knownDbSources;
    delete cursorsData.openCodeSqlite;
    if (!cursorsData.knownFilePaths) cursorsData.knownFilePaths = {};
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Collect progress messages to verify full rescan was triggered
    const progressMessages: string[] = [];

    // Second sync — detects upgrade with lost DB cursor → full rescan
    // The rescan clears all cursors, so both Claude + SQLite are re-parsed
    // from scratch as a full scan (initialCursorEmpty = true).
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeDbPath: dbPath,
      openMessageDb: mockOpenMessageDb(sqliteRows),
      onProgress: (p) => progressMessages.push(p.message),
    });

    // Verify full rescan was triggered (not a silent backfill to {})
    expect(progressMessages.some((m) => m.includes("full rescan"))).toBe(true);

    // Verify no inflation — tokens should be exact, not doubled
    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const oc = records.find((r) => r.source === "opencode");
    expect(oc!.input_tokens).toBe(500);    // NOT 1000 (inflated)
    expect(oc!.output_tokens).toBe(200);   // NOT 400 (inflated)

    // Verify knownDbSources is now populated after the rescan
    const updated = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(updated.knownDbSources).toBeDefined();
    expect(updated.knownDbSources.openCodeSqlite).toBe(true);
  });

  // ===== Bug B: No-op sync re-marking history as unread =====

  it("should not re-mark uploaded records as unread on no-op sync", async () => {
    // Scenario: sync → upload (advances offset) → sync again (no new data)
    // → queue offset should stay advanced (not reset to 0)
    // This tests the bug where a no-op sync overwrites queue and resets
    // offset to 0, causing the next upload to re-send everything.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-noop");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1100, 110)}\n`,
    );

    // First sync
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });

    // Simulate successful upload: advance offset to end of queue file
    const { LocalQueue } = await import("../storage/local-queue.js");
    const queue = new LocalQueue(stateDir);
    const { newOffset } = await queue.readFromOffset(0);
    await queue.saveOffset(newOffset);

    // Verify offset is now > 0
    const offsetAfterUpload = await queue.loadOffset();
    expect(offsetAfterUpload).toBeGreaterThan(0);

    // Second sync — no new data
    const r2 = await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });
    expect(r2.totalDeltas).toBe(0);
    expect(r2.totalRecords).toBe(0);

    // Queue offset should NOT be reset to 0
    const offsetAfterNoop = await queue.loadOffset();
    expect(offsetAfterNoop).toBe(offsetAfterUpload);

    // Verify queue content is still there (not wiped)
    const { records } = await queue.readFromOffset(0);
    expect(records).toHaveLength(1);
    expect(records[0].input_tokens).toBe(1100);
  });

  it("should set queue offset to 0 after sync (ready for full upload read)", async () => {
    const claudeDir = join(dataDir, ".claude", "projects", "proj-offset");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
    });

    // Verify queue offset is 0
    const { LocalQueue } = await import("../storage/local-queue.js");
    const queue = new LocalQueue(stateDir);
    const offset = await queue.loadOffset();
    expect(offset).toBe(0);
  });

  // ===== Dirty-key tracking (doc 24) =====

  it("should populate dirtyKeys with all bucket keys on full scan", async () => {
    // Full scan (empty cursors) → dirtyKeys should contain every bucket key
    const claudeDir = join(dataDir, ".claude", "projects", "proj-dk-full");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${[
        claudeLine("2026-03-07T10:15:00.000Z", 1000, 100),
        claudeLine("2026-03-07T11:15:00.000Z", 2000, 200),
      ].join("\n")}\n`,
    );

    await executeSync({
      stateDir,
      deviceId: "dev-dk",
      claudeDir: join(dataDir, ".claude"),
    });

    const { LocalQueue } = await import("../storage/local-queue.js");
    const queue = new LocalQueue(stateDir);
    const dirtyKeys = await queue.loadDirtyKeys();

    // Should be an array (not undefined — we're past legacy)
    expect(dirtyKeys).toBeDefined();
    expect(dirtyKeys).toBeInstanceOf(Array);
    // Two distinct hour buckets → two dirty keys
    expect(dirtyKeys!.sort()).toEqual([
      "claude-code|glm-5|2026-03-07T10:00:00.000Z|dev-dk",
      "claude-code|glm-5|2026-03-07T11:00:00.000Z|dev-dk",
    ]);
  });

  it("should track only new bucket keys on incremental sync", async () => {
    // First sync → populates cursors; second sync with new data in a
    // different hour bucket → dirtyKeys should contain only the new bucket.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-dk-incr");
    await mkdir(claudeDir, { recursive: true });
    const filePath = join(claudeDir, "session.jsonl");
    await writeFile(
      filePath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // First sync (full scan)
    await executeSync({
      stateDir,
      deviceId: "dev-dk",
      claudeDir: join(dataDir, ".claude"),
    });

    // Simulate successful upload: clear dirtyKeys
    const { LocalQueue } = await import("../storage/local-queue.js");
    const queue = new LocalQueue(stateDir);
    await queue.saveDirtyKeys([]);

    // Append new data in a DIFFERENT hour bucket
    const existing = await readFile(filePath, "utf-8");
    await writeFile(
      filePath,
      `${existing + claudeLine("2026-03-07T12:15:00.000Z", 3000, 300)}\n`,
    );

    // Second sync — incremental
    await executeSync({
      stateDir,
      deviceId: "dev-dk",
      claudeDir: join(dataDir, ".claude"),
    });

    const dirtyKeys = await queue.loadDirtyKeys();
    expect(dirtyKeys).toBeDefined();
    // Only the NEW bucket key should be dirty (not the old 10:00 one)
    expect(dirtyKeys!).toEqual([
      "claude-code|glm-5|2026-03-07T12:00:00.000Z|dev-dk",
    ]);
  });

  it("should union new dirty keys with existing ones on incremental sync", async () => {
    // If dirtyKeys already has entries (e.g., upload hasn't run yet), a new
    // incremental sync should union (not replace) new keys into the set.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-dk-union");
    await mkdir(claudeDir, { recursive: true });
    const filePath = join(claudeDir, "session.jsonl");
    await writeFile(
      filePath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // First sync (full scan)
    await executeSync({
      stateDir,
      deviceId: "dev-dk",
      claudeDir: join(dataDir, ".claude"),
    });

    // DON'T clear dirtyKeys — simulate no upload yet
    // dirtyKeys should have the 10:00 bucket from full scan

    // Append data in a NEW hour bucket
    const existing = await readFile(filePath, "utf-8");
    await writeFile(
      filePath,
      `${existing + claudeLine("2026-03-07T13:15:00.000Z", 4000, 400)}\n`,
    );

    // Second sync — incremental, dirtyKeys not cleared
    await executeSync({
      stateDir,
      deviceId: "dev-dk",
      claudeDir: join(dataDir, ".claude"),
    });

    const { LocalQueue } = await import("../storage/local-queue.js");
    const queue = new LocalQueue(stateDir);
    const dirtyKeys = await queue.loadDirtyKeys();
    expect(dirtyKeys).toBeDefined();
    // Both the old and new bucket should be dirty
    expect(dirtyKeys!.sort()).toEqual([
      "claude-code|glm-5|2026-03-07T10:00:00.000Z|dev-dk",
      "claude-code|glm-5|2026-03-07T13:00:00.000Z|dev-dk",
    ]);
  });

  it("should not modify dirtyKeys on no-op sync (no new data)", async () => {
    // Sync with no changes → skip queue write entirely → dirtyKeys unchanged
    const claudeDir = join(dataDir, ".claude", "projects", "proj-dk-noop");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // First sync
    await executeSync({
      stateDir,
      deviceId: "dev-dk",
      claudeDir: join(dataDir, ".claude"),
    });

    // Simulate upload cleared dirtyKeys
    const { LocalQueue } = await import("../storage/local-queue.js");
    const queue = new LocalQueue(stateDir);
    await queue.saveDirtyKeys([]);

    // Second sync — no new data
    const r2 = await executeSync({
      stateDir,
      deviceId: "dev-dk",
      claudeDir: join(dataDir, ".claude"),
    });
    expect(r2.totalRecords).toBe(0);

    // dirtyKeys should still be [] (not modified)
    const dirtyKeys = await queue.loadDirtyKeys();
    expect(dirtyKeys).toEqual([]);
  });

  it("should include existing-bucket key when incremental data lands in same bucket", async () => {
    // Incremental data in the SAME hour bucket as existing → that key must
    // appear in dirtyKeys even though the bucket already existed in the queue.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-dk-same");
    await mkdir(claudeDir, { recursive: true });
    const filePath = join(claudeDir, "session.jsonl");
    await writeFile(
      filePath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    // First sync
    await executeSync({
      stateDir,
      deviceId: "dev-dk",
      claudeDir: join(dataDir, ".claude"),
    });

    // Simulate upload
    const { LocalQueue } = await import("../storage/local-queue.js");
    const queue = new LocalQueue(stateDir);
    await queue.saveDirtyKeys([]);

    // Append more data in the SAME hour bucket
    const existing = await readFile(filePath, "utf-8");
    await writeFile(
      filePath,
      `${existing + claudeLine("2026-03-07T10:25:00.000Z", 2000, 200)}\n`,
    );

    // Second sync — incremental, same bucket
    await executeSync({
      stateDir,
      deviceId: "dev-dk",
      claudeDir: join(dataDir, ".claude"),
    });

    const dirtyKeys = await queue.loadDirtyKeys();
    expect(dirtyKeys).toBeDefined();
    // The existing bucket is dirty because its values changed
    expect(dirtyKeys!).toEqual([
      "claude-code|glm-5|2026-03-07T10:00:00.000Z|dev-dk",
    ]);
  });

  // ===== Hermes SQLite integration =====

  // Fixed timestamp for deterministic tests (2026-04-03T10:00:00Z)
  const hermesTestStartedAt = 1775210400;

  /**
   * Helper: create a mock openHermesDb factory that returns rows from an in-memory array.
   */
  function mockOpenHermesDb(rows: Array<{ id: string; model: string | null; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; reasoning_tokens: number; started_at: number }>) {
    return (_dbPath: string) => ({
      querySessions: () => rows,
      close: () => {},
    });
  }

  it("should sync Hermes SQLite data to queue", async () => {
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 100, cache_write_tokens: 50, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];

    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const result = await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
    });

    expect(result.totalDeltas).toBe(1);
    expect(result.sources.hermes).toBe(1);
    expect(result.totalRecords).toBeGreaterThanOrEqual(1);
  });

  it("should be incremental for Hermes SQLite (second sync with same data)", async () => {
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];

    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const r1 = await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
    });
    expect(r1.totalDeltas).toBe(1);

    // Second sync — same rows, no new deltas
    const r2 = await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
    });
    expect(r2.totalDeltas).toBe(0);
  });

  it("marks a DB source known when a full scan carried its rows after a failure", async () => {
    // A full scan whose DB read throws keeps the source's old queue rows but
    // leaves no cursor, and the cursor-loss check only fires while the source
    // is in knownDbSources. Without the mark the next incremental run read
    // from a zero baseline and SUMmed it onto the carried row.
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");
    await executeSync({ stateDir, hermesDbPath: dbPath, openHermesDb: mockOpenHermesDb(rows) });

    // Lose every cursor, then fail the DB read: the scan is full and the
    // source's prior rows are carried.
    await rm(join(stateDir, "cursors.json"), { force: true });
    // The opener is also probed when the driver is built, so the handle
    // exists and it is the read that fails.
    const failing = (_dbPath: string) => ({
      querySessions: () => {
        throw new Error("Simulated read failure");
      },
      close: () => {},
    });
    const warnings: string[] = [];
    await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: failing,
      onProgress: (event) => {
        if (event.phase === "warn" && event.message) warnings.push(event.message);
      },
    });
    expect(warnings.some((m) => m.includes("Simulated read failure"))).toBe(true);

    const cursors = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8")) as {
      knownDbSources?: Record<string, true>;
    };
    expect(cursors.knownDbSources?.["hermesSqlite:default"]).toBe(true);

    // The next run takes the replay (a replace), not a zero-baseline SUM.
    const next = await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
    });
    const totalInput = (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);
    expect(totalInput).toBe(5000); // not 10000
    // The failed scan wrote a deferral for the unchanged database, so the
    // recovery run is skipped for the window rather than re-read; the carried
    // rows are exactly the replacement this replay owed, and once the window
    // expires the retry replaces rather than sums.
    expect(next.sources.hermes).toBe(0);
  });

  it("defers a failing DB source after a replay instead of rescanning every run", async () => {
    // The DB twin of the file deferral: a database whose clear-and-rescan
    // could not re-read it would otherwise cost that rescan on every
    // incremental run. The fingerprint covers the -wal sidecar because a
    // checkpoint rotates the main file's inode without changing its content.
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const claudeRoot = join(dataDir, ".claude");
    const claudeDir = join(claudeRoot, "projects", "proj-db-defer");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(join(claudeDir, "session.jsonl"), `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");
    await writeFile(`${dbPath}-wal`, "wal-dummy");

    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: dbPath };
    await executeSync({ ...opts, openHermesDb: mockOpenHermesDb(rows) });
    const inputOf = async () => (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);
    expect(await inputOf()).toBe(5400);

    // Lose the file cursors (keep knownFilePaths) so the run below takes the
    // clear-and-rescan restart; the failing DB then carries its queue row
    // into that full pass.
    const cursorsPath = join(stateDir, "cursors.json");
    const original = JSON.parse(await readFile(cursorsPath, "utf-8")) as { files: Record<string, unknown> };
    const claudePath = Object.keys(original.files)[0]!;
    await writeFile(cursorsPath, JSON.stringify({ ...original, files: {}, knownFilePaths: { [claudePath]: true } }));

    const failing = () => ({
      querySessions: () => { throw new Error("Simulated read failure"); },
      close: () => {},
    });
    const runWith = async (openHermesDb: ReturnType<typeof mockOpenHermesDb>) => {
      const warnings: string[] = [];
      await executeSync({ ...opts, openHermesDb, onProgress: (event) => {
        if (event.phase === "warn" && event.message) warnings.push(event.message);
      } });
      return warnings;
    };
    const replayWarnings = await runWith(failing);
    expect(replayWarnings.some((m) => m.includes("clearing cursors and restarting full scan"))).toBe(true);

    const afterReplay = JSON.parse(await readFile(cursorsPath, "utf-8")) as {
      replayDeferred?: Record<string, { fingerprint: string; at: number }>;
    };
    const entry = afterReplay.replayDeferred?.[dbPath];
    expect(entry).toBeDefined();
    expect(typeof entry!.fingerprint).toBe("string");
    expect(Number.isFinite(entry!.at)).toBe(true);

    // Unchanged database, seconds later: the deferral skips the rescan and
    // the carried rows stay as they are.
    const skipped = await runWith(mockOpenHermesDb(rows));
    expect(skipped.some((m) => m.includes("could not be re-read by a full scan"))).toBe(true);
    expect(skipped.some((m) => m.includes("cursor entry lost"))).toBe(false);
    expect(await inputOf()).toBe(5400);
  });

  it("retries a deferred DB source once the window expires", async () => {
    // The deferral bounds the waste while the database is unchanged; once the
    // window passes, the rescan is paid again — and it is a REPLACE, never a
    // SUM onto the carried rows.
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const claudeRoot = join(dataDir, ".claude");
    const claudeDir = join(claudeRoot, "projects", "proj-db-expiry");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(join(claudeDir, "session.jsonl"), `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: dbPath };
    await executeSync({ ...opts, openHermesDb: mockOpenHermesDb(rows) });

    const cursorsPath = join(stateDir, "cursors.json");
    const original = JSON.parse(await readFile(cursorsPath, "utf-8")) as { files: Record<string, unknown> };
    const claudePath = Object.keys(original.files)[0]!;
    await writeFile(cursorsPath, JSON.stringify({ ...original, files: {}, knownFilePaths: { [claudePath]: true } }));

    // Pay the replay once so a real fingerprint is on file, then age it past
    // the window without touching the database itself.
    const failing = () => ({
      querySessions: () => { throw new Error("Simulated read failure"); },
      close: () => {},
    });
    await executeSync({ ...opts, openHermesDb: failing });
    const deferred = JSON.parse(await readFile(cursorsPath, "utf-8")) as {
      replayDeferred?: Record<string, { fingerprint: string; at: number }>;
    };
    const entry = deferred.replayDeferred?.[dbPath];
    expect(entry).toBeDefined();
    await writeFile(cursorsPath, JSON.stringify({
      ...deferred,
      replayDeferred: { [dbPath]: { fingerprint: entry!.fingerprint, at: 0 } },
    }));

    const warnings: string[] = [];
    await executeSync({ ...opts, openHermesDb: mockOpenHermesDb(rows), onProgress: (event) => {
      if (event.phase === "warn" && event.message) warnings.push(event.message);
    } });
    expect(warnings.some((m) => m.includes("cursor entry lost — restarting as full scan"))).toBe(true);

    const totalInput = (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);
    expect(totalInput).toBe(5400); // replaced, not 10800
  });

  it("defers a database that stays unreadable after its cursor entry is lost", async () => {
    // A lost DB cursor triggers a clear-and-rescan. If the database still
    // cannot be read in that rescan, every later run repeated the whole
    // rescan (the replay-restart flag was only wired for the file path), so
    // the six-hour window never engaged for databases.
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const claudeRoot = join(dataDir, ".claude");
    await mkdir(join(claudeRoot, "projects", "proj-db-lost"), { recursive: true });
    await writeFile(join(claudeRoot, "projects", "proj-db-lost", "session.jsonl"), `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: dbPath };
    await executeSync({ ...opts, openHermesDb: mockOpenHermesDb(rows) });

    // File cursors stay; only the database's cursor entry is lost.
    const cursorsPath = join(stateDir, "cursors.json");
    const original = JSON.parse(await readFile(cursorsPath, "utf-8")) as Record<string, unknown>;
    delete original.hermesSqlite;
    await writeFile(cursorsPath, JSON.stringify(original));

    const failing = () => ({
      querySessions: () => { throw new Error("Simulated read failure"); },
      close: () => {},
    });
    const warnings: string[] = [];
    const run = async (db: ReturnType<typeof failing>) => {
      warnings.length = 0;
      await executeSync({ ...opts, openHermesDb: db, onProgress: (event) => {
        if (event.phase === "warn" && event.message) warnings.push(event.message);
      } });
      return warnings.slice();
    };

    const first = await run(failing);
    expect(first.some((m) => m.includes("cursor entry lost — restarting as full scan"))).toBe(true);
    const cur = JSON.parse(await readFile(cursorsPath, "utf-8")) as {
      replayDeferred?: Record<string, { fingerprint: string; at: number }>;
    };
    expect(cur.replayDeferred?.[dbPath]).toBeDefined();

    // Still unreadable, unchanged: the deferral skips the rescan.
    const second = await run(failing);
    expect(second.some((m) => m.includes("could not be re-read by a full scan"))).toBe(true);
    expect(second.some((m) => m.includes("cursor entry lost"))).toBe(false);

    const totalInput = (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);
    expect(totalInput).toBe(5400);
  });

  it("retries a deferred database whose file changed in place", async () => {
    // A rollback-journal SQLite file is written without a -wal sidecar and
    // keeps its inode: the fingerprint must cover the main file's size and
    // mtime, or a repaired database keeps being skipped for the whole window.
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const claudeRoot = join(dataDir, ".claude");
    await mkdir(join(claudeRoot, "projects", "proj-db-changed"), { recursive: true });
    await writeFile(join(claudeRoot, "projects", "proj-db-changed", "session.jsonl"), `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: dbPath };
    await executeSync({ ...opts, openHermesDb: mockOpenHermesDb(rows) });

    const cursorsPath = join(stateDir, "cursors.json");
    const original = JSON.parse(await readFile(cursorsPath, "utf-8")) as Record<string, unknown>;
    delete original.hermesSqlite;
    await writeFile(cursorsPath, JSON.stringify(original));

    const failing = () => ({
      querySessions: () => { throw new Error("Simulated read failure"); },
      close: () => {},
    });
    await executeSync({ ...opts, openHermesDb: failing });
    const deferred = JSON.parse(await readFile(cursorsPath, "utf-8")) as {
      replayDeferred?: Record<string, { fingerprint: string; at: number }>;
    };
    expect(deferred.replayDeferred?.[dbPath]).toBeDefined();

    // Same inode, different content: the deferral must not skip the retry.
    await writeFile(dbPath, "dummy-after-repair");
    const warnings: string[] = [];
    await executeSync({ ...opts, openHermesDb: failing, onProgress: (event) => {
      if (event.phase === "warn" && event.message) warnings.push(event.message);
    } });
    expect(warnings.some((m) => m.includes("cursor entry lost — restarting as full scan"))).toBe(true);
  });

  it("keeps carried database rows from being summed again when the database was unavailable", async () => {
    // Cursors lost while the database file is missing: the pre-check drops
    // the driver, so no driver.run() throw ever marks the source known. On
    // recovery the incremental run read the whole cumulative table from a
    // zero baseline and SUMmed it onto the carried rows — a local doubling
    // the server's absolute upsert cannot undo.
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const claudeRoot = join(dataDir, ".claude");
    await mkdir(join(claudeRoot, "projects", "proj-db-unavailable"), { recursive: true });
    await writeFile(join(claudeRoot, "projects", "proj-db-unavailable", "session.jsonl"), `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: dbPath };
    await executeSync({ ...opts, openHermesDb: mockOpenHermesDb(rows) });
    const totalInput = async () => (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);
    expect(await totalInput()).toBe(5400);

    // State loss, and the database is not on disk for that full scan.
    const cursorsPath = join(stateDir, "cursors.json");
    await rm(cursorsPath, { force: true });
    await rm(dbPath, { force: true });
    const lostWarnings: string[] = [];
    await executeSync({ ...opts, openHermesDb: mockOpenHermesDb(rows), onProgress: (event) => {
      if (event.phase === "warn" && event.message) lostWarnings.push(event.message);
    } });
    // The queue keeps the carried rows, and the source is marked known so
    // the first run that can read the database again replaces instead of sums.
    expect(await totalInput()).toBe(5400);
    expect(lostWarnings.some((m) => m.includes("Carried records"))).toBe(true);
    const afterLoss = JSON.parse(await readFile(cursorsPath, "utf-8")) as {
      knownDbSources?: Record<string, true>;
    };
    expect(afterLoss.knownDbSources?.["hermesSqlite:default"]).toBe(true);

    // The database returns: the recovery run takes the replay (replace).
    await writeFile(dbPath, "dummy");
    const recoveryWarnings: string[] = [];
    await executeSync({ ...opts, openHermesDb: mockOpenHermesDb(rows), onProgress: (event) => {
      if (event.phase === "warn" && event.message) recoveryWarnings.push(event.message);
    } });
    expect(recoveryWarnings.some((m) => m.includes("cursor entry lost — restarting as full scan"))).toBe(true);
    expect(await totalInput()).toBe(5400); // not 10400
  });

  it("replays a profile database that was absent from discovery when the cursors were lost", async () => {
    // Path discovery lists only profiles whose state.db exists at scan time.
    // A profile that is missing during the cursor-loss fetch leaves no key to
    // mark, so the first run that sees it again read the cumulative table
    // from a zero baseline and SUMmed it onto the carried rows (5400 → 10400).
    const claudeRoot = join(dataDir, ".claude");
    await mkdir(join(claudeRoot, "projects", "proj-db-profile-missing"), { recursive: true });
    await writeFile(join(claudeRoot, "projects", "proj-db-profile-missing", "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const hermesRoot = join(dataDir, "hermes");
    const profileDir = join(hermesRoot, "profiles", "p1");
    await mkdir(profileDir, { recursive: true });
    const profilePath = join(profileDir, "state.db");
    await writeFile(profilePath, "dummy");
    const defaultPath = join(hermesRoot, "state.db");

    const profileRows = [
      { id: "ses-p1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const openHermes = (dbPath: string) => ({
      querySessions: () => {
        if (dbPath !== profilePath) throw new Error("unexpected database");
        return profileRows;
      },
      close: () => {},
    });
    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: defaultPath,
      hermesProfileDbPaths: [{ dbPath: profilePath, dbKey: "profiles/p1" }] };
    const totalInput = async () => (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);

    await executeSync({ ...opts, openHermesDb: openHermes });
    expect(await totalInput()).toBe(5400);

    // State loss while the profile is not yet visible to discovery.
    const cursorsPath = join(stateDir, "cursors.json");
    await rm(cursorsPath, { force: true });
    await executeSync({ ...opts, hermesProfileDbPaths: [], openHermesDb: openHermes });
    expect(await totalInput()).toBe(5400);
    const afterLoss = JSON.parse(await readFile(cursorsPath, "utf-8")) as {
      knownDbSources?: Record<string, true>;
    };
    expect(afterLoss.knownDbSources?.["hermesSqlite:*"]).toBe(true);

    // The profile reappears: the run must replay (replace), not SUM.
    const warnings: string[] = [];
    await executeSync({ ...opts, openHermesDb: openHermes, onProgress: (event) => {
      if (event.phase === "warn" && event.message) warnings.push(event.message);
    } });
    expect(warnings.some((m) => m.includes("cursor entry lost — restarting as full scan"))).toBe(true);
    expect(await totalInput()).toBe(5400); // not 10400
  });

  it("keeps a carried bucket when only some of a source's databases could be read", async () => {
    // Two Hermes databases aggregate into one (source, model, hour) bucket.
    // When one cannot be read during a full scan, the scan's partial total
    // must not replace the carried bucket — 5000 would overwrite the 5200 the
    // server already holds; the missing 200 only returns with a full replay.
    const claudeRoot = join(dataDir, ".claude");
    await mkdir(join(claudeRoot, "projects", "proj-db-partial"), { recursive: true });
    await writeFile(join(claudeRoot, "projects", "proj-db-partial", "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const hermesRoot = join(dataDir, "hermes");
    const profileDir = join(hermesRoot, "profiles", "p2");
    await mkdir(profileDir, { recursive: true });
    const profilePath = join(profileDir, "state.db");
    await writeFile(profilePath, "dummy");
    const defaultPath = join(hermesRoot, "state.db");
    await writeFile(defaultPath, "dummy");

    const defaultRows = [
      { id: "ses-d", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const profileRows = [
      { id: "ses-p2", model: "claude-sonnet-4", input_tokens: 200, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const healthy = (dbPath: string) => ({
      querySessions: () => {
        if (dbPath === profilePath) return profileRows;
        if (dbPath === defaultPath) return defaultRows;
        throw new Error("unexpected database");
      },
      close: () => {},
    });
    const profileUnreadable = (dbPath: string) => ({
      querySessions: () => {
        if (dbPath === profilePath) throw new Error("Simulated read failure");
        if (dbPath === defaultPath) return defaultRows;
        throw new Error("unexpected database");
      },
      close: () => {},
    });
    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: defaultPath,
      hermesProfileDbPaths: [{ dbPath: profilePath, dbKey: "profiles/p2" }] };
    const totalInput = async () => (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);

    await executeSync({ ...opts, openHermesDb: healthy });
    expect(await totalInput()).toBe(5600); // claude 400 + hermes 5200

    await rm(join(stateDir, "cursors.json"), { force: true });
    const warnings: string[] = [];
    await executeSync({ ...opts, openHermesDb: profileUnreadable, onProgress: (event) => {
      if (event.phase === "warn" && event.message) warnings.push(event.message);
    } });
    // The partial scan (default only = 5000) must not shrink the bucket.
    expect(await totalInput()).toBe(5600);
    expect(warnings.some((m) => m.includes("keep their previous totals"))).toBe(true);

    // Once every database is readable again the deferral expires and the
    // full scan replaces the bucket with the same total.
    const recovery: string[] = [];
    const cursorsPath = join(stateDir, "cursors.json");
    const deferred = JSON.parse(await readFile(cursorsPath, "utf-8")) as {
      replayDeferred?: Record<string, { fingerprint: string; at: number }>;
    };
    if (deferred.replayDeferred) {
      for (const key of Object.keys(deferred.replayDeferred)) deferred.replayDeferred[key]!.at = 0;
      await writeFile(cursorsPath, JSON.stringify(deferred));
    }
    await executeSync({ ...opts, openHermesDb: healthy, onProgress: (event) => {
      if (event.phase === "warn" && event.message) recovery.push(event.message);
    } });
    expect(await totalInput()).toBe(5600);
  });

  it("keeps the Hermes wildcard when the replay still carried Hermes rows", async () => {
    // A file cursor loss starts a clear-and-rescan while the only Hermes
    // database is a profile missing from discovery. The replay carries the
    // profile's rows; clearing the wildcard there let the profile's return
    // SUM its cumulative table on top of them (5400 -> 10400).
    const claudeRoot = join(dataDir, ".claude");
    await mkdir(join(claudeRoot, "projects", "proj-db-replay"), { recursive: true });
    await writeFile(join(claudeRoot, "projects", "proj-db-replay", "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const hermesRoot = join(dataDir, "hermes");
    const profileDir = join(hermesRoot, "profiles", "p1");
    await mkdir(profileDir, { recursive: true });
    const profilePath = join(profileDir, "state.db");
    await writeFile(profilePath, "dummy");
    const defaultPath = join(hermesRoot, "state.db");

    const profileRows = [
      { id: "ses-p1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const openHermes = (dbPath: string) => ({
      querySessions: () => {
        if (dbPath !== profilePath) throw new Error("unexpected database");
        return profileRows;
      },
      close: () => {},
    });
    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: defaultPath,
      hermesProfileDbPaths: [{ dbPath: profilePath, dbKey: "profiles/p1" }] };
    const totalInput = async () => (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);

    await executeSync({ ...opts, openHermesDb: openHermes });
    expect(await totalInput()).toBe(5400);

    // Lose the file cursor (keep knownFilePaths) so this run takes the
    // clear-and-rescan restart, while the profile is not discoverable.
    const cursorsPath = join(stateDir, "cursors.json");
    const original = JSON.parse(await readFile(cursorsPath, "utf-8")) as { files: Record<string, unknown> };
    const claudePath = Object.keys(original.files)[0]!;
    await writeFile(cursorsPath, JSON.stringify({ ...original, files: {}, knownFilePaths: { [claudePath]: true } }));
    await executeSync({ ...opts, hermesProfileDbPaths: [], openHermesDb: openHermes });
    expect(await totalInput()).toBe(5400);
    const afterReplay = JSON.parse(await readFile(cursorsPath, "utf-8")) as {
      knownDbSources?: Record<string, true>;
    };
    expect(afterReplay.knownDbSources?.["hermesSqlite:*"]).toBe(true);

    // The profile returns: without the wildcard this SUMs 5000 onto 5400.
    const warnings: string[] = [];
    await executeSync({ ...opts, openHermesDb: openHermes, onProgress: (event) => {
      if (event.phase === "warn" && event.message) warnings.push(event.message);
    } });
    expect(warnings.some((m) => m.includes("cursor entry lost — restarting as full scan"))).toBe(true);
    expect(await totalInput()).toBe(5400);
  });

  it("keeps a shared bucket when a profile is not discovered during the loss scan", async () => {
    // The profile contributes 200 to the same bucket the readable default DB
    // fills with 5000. Path discovery omits the missing profile entirely, so
    // the pre-check never marks the source incomplete; the replayed default
    // then replaced the 5200 bucket with 5000 and could upload the shrink.
    const claudeRoot = join(dataDir, ".claude");
    await mkdir(join(claudeRoot, "projects", "proj-db-shared"), { recursive: true });
    await writeFile(join(claudeRoot, "projects", "proj-db-shared", "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const hermesRoot = join(dataDir, "hermes");
    const profileDir = join(hermesRoot, "profiles", "p1");
    await mkdir(profileDir, { recursive: true });
    const profilePath = join(profileDir, "state.db");
    await writeFile(profilePath, "dummy");
    const defaultPath = join(hermesRoot, "state.db");
    await writeFile(defaultPath, "dummy");

    const defaultRows = [
      { id: "ses-d", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const profileRows = [
      { id: "ses-p1", model: "claude-sonnet-4", input_tokens: 200, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const healthy = (dbPath: string) => ({
      querySessions: () => {
        if (dbPath === profilePath) return profileRows;
        if (dbPath === defaultPath) return defaultRows;
        throw new Error("unexpected database");
      },
      close: () => {},
    });
    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: defaultPath,
      hermesProfileDbPaths: [{ dbPath: profilePath, dbKey: "profiles/p1" }] };
    const totalInput = async () => (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);

    await executeSync({ ...opts, openHermesDb: healthy });
    expect(await totalInput()).toBe(5600);

    await rm(join(stateDir, "cursors.json"), { force: true });
    const warnings: string[] = [];
    await executeSync({ ...opts, hermesProfileDbPaths: [], openHermesDb: healthy, onProgress: (event) => {
      if (event.phase === "warn" && event.message) warnings.push(event.message);
    } });
    expect(await totalInput()).toBe(5600); // not 5400
    expect(warnings.some((m) => m.includes("keep their previous totals"))).toBe(true);
  });

  it("adopts a larger partial aggregate instead of freezing the bucket", async () => {
    // A partial scan can only under-see the source, but the databases it did
    // read can have grown. Keeping the carried value unconditionally dropped
    // that growth AND advanced the cursor past it.
    const claudeRoot = join(dataDir, ".claude");
    await mkdir(join(claudeRoot, "projects", "proj-db-growth"), { recursive: true });
    await writeFile(join(claudeRoot, "projects", "proj-db-growth", "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const hermesRoot = join(dataDir, "hermes");
    const profileDir = join(hermesRoot, "profiles", "p1");
    await mkdir(profileDir, { recursive: true });
    const profilePath = join(profileDir, "state.db");
    await writeFile(profilePath, "dummy");
    const defaultPath = join(hermesRoot, "state.db");
    await writeFile(defaultPath, "dummy");

    let defaultInput = 5000;
    const healthy = (dbPath: string) => ({
      querySessions: () => {
        if (dbPath === profilePath) return [{ id: "ses-p1", model: "claude-sonnet-4", input_tokens: 200, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt }];
        if (dbPath === defaultPath) return [{ id: "ses-d", model: "claude-sonnet-4", input_tokens: defaultInput, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt }];
        throw new Error("unexpected database");
      },
      close: () => {},
    });
    const profileUnreadable = (dbPath: string) => ({
      querySessions: () => {
        if (dbPath === profilePath) throw new Error("Simulated read failure");
        if (dbPath === defaultPath) return [{ id: "ses-d", model: "claude-sonnet-4", input_tokens: defaultInput, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt }];
        throw new Error("unexpected database");
      },
      close: () => {},
    });
    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: defaultPath,
      hermesProfileDbPaths: [{ dbPath: profilePath, dbKey: "profiles/p1" }] };
    const totalInput = async () => (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);

    await executeSync({ ...opts, openHermesDb: healthy });
    expect(await totalInput()).toBe(5600);

    await rm(join(stateDir, "cursors.json"), { force: true });
    defaultInput = 5300;
    await executeSync({ ...opts, openHermesDb: profileUnreadable });
    expect(await totalInput()).toBe(5700); // 400 + 5300, the growth is kept
  });

  it("defers an unreadable database in a database-only install", async () => {
    // Without a file cursor the run never leaves the full-scan mode, so the
    // deferral check keyed on the incremental path never applied and every
    // sync repeated the same failed scan.
    const hermesRoot = join(dataDir, "hermes");
    await mkdir(hermesRoot, { recursive: true });
    const dbPath = join(hermesRoot, "state.db");
    await writeFile(dbPath, "dummy");
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const opts = { stateDir, hermesDbPath: dbPath };
    await executeSync({ ...opts, openHermesDb: mockOpenHermesDb(rows) });

    await rm(join(stateDir, "cursors.json"), { force: true });
    const failing = () => ({
      querySessions: () => { throw new Error("Simulated read failure"); },
      close: () => {},
    });
    const run = async (db: ReturnType<typeof failing>) => {
      const warnings: string[] = [];
      await executeSync({ ...opts, openHermesDb: db, onProgress: (event) => {
        if (event.phase === "warn" && event.message) warnings.push(event.message);
      } });
      return warnings;
    };
    const first = await run(failing);
    expect(first.some((m) => m.includes("Simulated read failure"))).toBe(true);

    const second = await run(failing);
    expect(second.some((m) => m.includes("could not be re-read by a full scan"))).toBe(true);
    expect(second.some((m) => m.includes("Simulated read failure"))).toBe(false);
  });

  it("keeps the Hermes wildcard when a replay kept a shared bucket by substitution", async () => {
    // The replay reads the default database (5000) while the profile is not
    // discoverable, so the substitution keeps the carried 5200 bucket. That
    // kept bucket is not in carriedRecords (its key was scanned), and the
    // wildcard clear must count it anyway: the replay restart has wiped the
    // concrete profile key, so the wildcard is the only guard left when the
    // profile returns and SUMs 200 onto the kept bucket.
    const claudeRoot = join(dataDir, ".claude");
    await mkdir(join(claudeRoot, "projects", "proj-db-subst"), { recursive: true });
    await writeFile(join(claudeRoot, "projects", "proj-db-subst", "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 400, 40)}\n`);
    const hermesRoot = join(dataDir, "hermes");
    const profileDir = join(hermesRoot, "profiles", "p1");
    await mkdir(profileDir, { recursive: true });
    const profilePath = join(profileDir, "state.db");
    await writeFile(profilePath, "dummy");
    const defaultPath = join(hermesRoot, "state.db");
    await writeFile(defaultPath, "dummy");

    const defaultRows = [
      { id: "ses-d", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const profileRows = [
      { id: "ses-p1", model: "claude-sonnet-4", input_tokens: 200, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const healthy = (dbPath: string) => ({
      querySessions: () => {
        if (dbPath === profilePath) return profileRows;
        if (dbPath === defaultPath) return defaultRows;
        throw new Error("unexpected database");
      },
      close: () => {},
    });
    const opts = { stateDir, claudeDir: claudeRoot, hermesDbPath: defaultPath,
      hermesProfileDbPaths: [{ dbPath: profilePath, dbKey: "profiles/p1" }] };
    const totalInput = async () => (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);

    await executeSync({ ...opts, openHermesDb: healthy });
    expect(await totalInput()).toBe(5600); // 400 + 5000 + 200

    // Lose the file cursor so this run takes the clear-and-rescan restart
    // while the profile is not discoverable; the shared bucket survives by
    // substitution (fresh 5000 is not larger than carried 5200).
    const cursorsPath = join(stateDir, "cursors.json");
    const original = JSON.parse(await readFile(cursorsPath, "utf-8")) as { files: Record<string, unknown> };
    const claudePath = Object.keys(original.files)[0]!;
    await writeFile(cursorsPath, JSON.stringify({ ...original, files: {}, knownFilePaths: { [claudePath]: true } }));
    await executeSync({ ...opts, hermesProfileDbPaths: [], openHermesDb: healthy });
    expect(await totalInput()).toBe(5600);

    const afterReplay = JSON.parse(await readFile(cursorsPath, "utf-8")) as {
      knownDbSources?: Record<string, true>;
    };
    expect(afterReplay.knownDbSources?.["hermesSqlite:*"]).toBe(true);

    // The profile returns: without the wildcard this SUMs 200 onto 5200.
    const warnings: string[] = [];
    await executeSync({ ...opts, openHermesDb: healthy, onProgress: (event) => {
      if (event.phase === "warn" && event.message) warnings.push(event.message);
    } });
    expect(warnings.some((m) => m.includes("cursor entry lost — restarting as full scan"))).toBe(true);
    expect(await totalInput()).toBe(5600);
  });

  it("keeps a carried bucket when a deferred OpenCode database is skipped", async () => {
    // Cursor entry lost but the source known (the state knownDbSources
    // exists for), then the DB fails once and is skipped by the six-hour
    // deferral while the message file supplies a partial aggregate for the
    // same bucket. Without the skip marking the source incomplete, the
    // fresh 5000 replaced the carried 5200 although the warning claimed
    // the carried records stay.
    const dbDir = join(dataDir, "opencode");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "opencode.db");
    await writeFile(dbPath, "dummy");
    const msgDir = join(dataDir, "opencode", "message");
    const ts = 1739600000000;
    const rows = [
      { id: "msg_db", session_id: "ses_001", time_created: ts, data: sqliteRowData({ role: "assistant", modelID: "claude-opus-4.6", input: 5200, output: 0, timeCreated: ts }) },
    ];
    const failing = (_dbPath: string) => ({
      queryMessages: () => { throw new Error("Simulated read failure"); },
      close: () => {},
    });
    const totalInput = async () => (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
      .reduce((sum, r) => sum + r.input_tokens, 0);

    // Run 0: only the database, synced successfully.
    await executeSync({ stateDir, openCodeDbPath: dbPath, openMessageDb: mockOpenMessageDb(rows),
      openCodeMessageDir: join(dataDir, "no-message-dir") });
    expect(await totalInput()).toBe(5200);

    // Lose the DB cursor entry but keep the source known.
    const cursorsPath = join(stateDir, "cursors.json");
    const cursors = JSON.parse(await readFile(cursorsPath, "utf-8")) as Record<string, unknown>;
    delete cursors.openCodeSqlite;
    await writeFile(cursorsPath, JSON.stringify({ ...cursors, files: {} }));

    // Run 1: the database read throws; the catch writes the deferral.
    await executeSync({ stateDir, openCodeDbPath: dbPath, openMessageDb: failing,
      openCodeMessageDir: join(dataDir, "no-message-dir") });
    expect(await totalInput()).toBe(5200);

    // Run 2: a readable message file appears for the same bucket; the
    // database is skipped by the deferral.
    await mkdir(join(msgDir, "ses_001"), { recursive: true });
    await writeFile(join(msgDir, "ses_001", "msg_001.json"), opencodeMsg(ts, 5000, 0));
    const warnings: string[] = [];
    await executeSync({ stateDir, openCodeDbPath: dbPath, openMessageDb: failing, openCodeMessageDir: msgDir,
      onProgress: (event) => {
        if (event.phase === "warn" && event.message) warnings.push(event.message);
      } });
    expect(warnings.some((m) => m.includes("could not be re-read by a full scan"))).toBe(true);
    expect(await totalInput()).toBe(5200); // not 5000
  });

  it("should warn when Hermes DB exists but openHermesDb is not provided", async () => {
    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const events: Array<{ source: string; phase: string; message?: string }> = [];
    const result = await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      // openHermesDb is NOT provided
      onProgress: (e) => events.push(e),
    });

    expect(result.sources.hermes).toBe(0);
    expect(events.some((e) => e.source === "hermes" && e.phase === "warn" && e.message?.includes("not available"))).toBe(true);
  });

  it("should warn when Hermes openHermesDb returns null (failed to open)", async () => {
    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const events: Array<{ source: string; phase: string; message?: string }> = [];
    const result = await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: () => null, // factory returns null
      onProgress: (e) => events.push(e),
    });

    expect(result.sources.hermes).toBe(0);
    expect(events.some((e) => e.source === "hermes" && e.phase === "warn" && e.message?.includes("Failed to open"))).toBe(true);
  });

  it("should handle Hermes DB driver error gracefully (catch branch)", async () => {
    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const events: Array<{ source: string; phase: string; message?: string }> = [];
    const result = await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: () => ({
        querySessions: () => { throw new Error("DB corrupted"); },
        close: () => {},
      }),
      onProgress: (e) => events.push(e),
    });

    expect(result.sources.hermes).toBe(0);
    expect(events.some((e) => e.source === "hermes" && e.phase === "warn" && e.message?.includes("Skipping"))).toBe(true);
  });

  it("should detect Hermes DB cursor loss and restart full scan", async () => {
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];

    // Need a file-based source to make initialCursorEmpty = false after cursor corruption
    const claudeDir = join(dataDir, ".claude", "projects", "proj-loss");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    // First sync to establish cursor with both sources
    const r1 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
    });
    expect(r1.totalDeltas).toBe(2); // 1 claude + 1 hermes

    // Corrupt cursor: remove hermesSqlite but keep knownDbSources
    const { CursorStore } = await import("../storage/cursor-store.js");
    const cursorStore = new CursorStore(stateDir);
    const cursors = await cursorStore.load();
    delete (cursors as Record<string, unknown>).hermesSqlite;
    await cursorStore.save(cursors);

    // Second sync should detect cursor loss and restart
    const events: Array<{ source: string; phase: string; message?: string }> = [];
    const r2 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
      onProgress: (e) => events.push(e),
    });

    expect(events.some((e) => e.phase === "warn" && e.message?.includes("cursor entry lost"))).toBe(true);
    // After restart, should rescan all
    expect(r2.totalDeltas).toBeGreaterThanOrEqual(1);
  });

  it("should detect Hermes DB inode change and restart full scan", async () => {
    const rows = [
      { id: "ses-h1", model: "claude-sonnet-4", input_tokens: 5000, output_tokens: 800, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];

    // Need a file-based source to make initialCursorEmpty = false
    const claudeDir = join(dataDir, ".claude", "projects", "proj-inode");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    // First sync
    const r1 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
    });
    expect(r1.totalDeltas).toBe(2);

    // Tamper cursor: change the hermesSqlite.default inode to force mismatch
    const { CursorStore } = await import("../storage/cursor-store.js");
    const cursorStore = new CursorStore(stateDir);
    const cursors = await cursorStore.load();
    const hermesCursors = (cursors as Record<string, unknown>).hermesSqlite as Record<string, Record<string, unknown>>;
    hermesCursors.default!.inode = 999999; // fake inode
    await cursorStore.save(cursors);

    const events: Array<{ source: string; phase: string; message?: string }> = [];
    const r2 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
      onProgress: (e) => events.push(e),
    });

    expect(events.some((e) => e.phase === "warn" && e.message?.includes("inode changed"))).toBe(true);
    expect(r2.totalDeltas).toBeGreaterThanOrEqual(1);
  });

  it("opens the replay deferral window for files it could not re-read after a DB inode rescan", async () => {
    // The inode-mismatch restart IS a replay: the cursors were cleared and the
    // run repays the full scan. A file that fails to parse during that rescan
    // keeps its carried queue rows, so the deferral window must be written
    // exactly as it is on the file-replay and DB-cursor-lost restarts —
    // otherwise the next incremental run pays one more full rescan before the
    // repeat-skip logic engages.
    const rows = [
      { id: "ses-inode-d1", model: "claude-sonnet-4", input_tokens: 500, output_tokens: 80, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];
    const claudeDir = join(dataDir, ".claude", "projects", "proj-inode-defer");
    await mkdir(claudeDir, { recursive: true });
    const claudeFile = join(claudeDir, "session.jsonl");
    await writeFile(claudeFile, `${claudeLine("2026-03-09T10:00:00.000Z", 1000, 100)}\n`);

    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const r1 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
    });
    expect(r1.totalDeltas).toBeGreaterThanOrEqual(1);

    // Hide the claude file so the inode-triggered rescan cannot re-read it,
    // then force the Hermes inode mismatch.
    const { CursorStore } = await import("../storage/cursor-store.js");
    await chmod(claudeFile, 0o000);
    try {
      const cursorStore = new CursorStore(stateDir);
      const cursors = await cursorStore.load();
      const hermesCursors = (cursors as Record<string, unknown>).hermesSqlite as Record<string, Record<string, unknown>>;
      hermesCursors.default!.inode = 999999;
      await cursorStore.save(cursors);

      await executeSync({
        stateDir,
        claudeDir: join(dataDir, ".claude"),
        hermesDbPath: dbPath,
        openHermesDb: mockOpenHermesDb(rows),
      });
    } finally {
      await chmod(claudeFile, 0o755);
    }

    const after = await new CursorStore(stateDir).load();
    const deferred = (after as { replayDeferred?: Record<string, { fingerprint: string; at: number }> }).replayDeferred;
    expect(deferred?.[claudeFile]).toBeDefined();
  });

  it("should detect file cursor loss and trigger replay with progress events", async () => {
    // Setup two sources
    const claudeDir = join(dataDir, ".claude", "projects", "proj-file-loss");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 1000, 100)}\n`,
    );

    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-fl");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, "session-fl.jsonl"),
      piSession("2026-03-07T10:15:00.000Z", 2000, 200),
    );

    // First sync
    const r1 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
    });
    expect(r1.totalDeltas).toBe(2);

    // Tamper: delete Claude file cursor but keep it in knownFilePaths
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    cursorsData.files = Object.fromEntries(Object.entries(cursorsData.files).filter(
      ([key]) => !(key.includes("proj-file-loss") && key.includes(".claude")),
    ));
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Second sync with onProgress — should capture cursor loss and replay events
    const events: Array<{ source: string; phase: string; message?: string }> = [];
    const r2 = await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
      onProgress: (e) => events.push(e),
    });

    // Should detect cursor loss and restart
    expect(events.some((e) => e.phase === "warn" && e.message?.includes("Cursor entry lost"))).toBe(true);
    expect(events.some((e) => e.phase === "warn" && e.message?.includes("Replay condition detected"))).toBe(true);
    // After restart, values should be correct (not inflated)
    expect(r2.totalDeltas).toBe(2);
  });

  // ===== Coverage: hermes cursor migration (flat → Record) =====

  it("should migrate old flat hermesSqlite cursor to multi-profile Record format", async () => {
    const rows = [
      { id: "ses-m1", model: "claude-sonnet-4", input_tokens: 3000, output_tokens: 300, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];

    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    // First sync to establish cursor
    await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
    });

    // Tamper cursors.json: convert hermesSqlite to old flat format (with sessionTotals at top level)
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    const defaultCursor = cursorsData.hermesSqlite?.default;
    expect(defaultCursor).toBeDefined();
    // Replace Record<dbKey, cursor> with flat cursor that has sessionTotals
    cursorsData.hermesSqlite = { ...defaultCursor, sessionTotals: defaultCursor.sessionTotals ?? {} };
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Second sync should detect old format and migrate
    const events: Array<{ source: string; phase: string; message?: string }> = [];
    const r2 = await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
      onProgress: (e) => events.push(e),
    });

    expect(events.some((e) => e.phase === "warn" && e.message?.includes("multi-profile"))).toBe(true);
    expect(r2.totalDeltas).toBeGreaterThanOrEqual(0);
  });

  // ===== Coverage: knownFilePaths upgrade with onProgress =====

  it("should emit progress event when upgrading from old cursors without knownFilePaths", async () => {
    const claudeDir = join(dataDir, ".claude", "projects", "proj-upgrade2");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 5000, 500)}\n`,
    );

    // First sync
    await executeSync({ stateDir, claudeDir: join(dataDir, ".claude") });

    // Remove knownFilePaths from cursors (keep accountingSchemaVersion)
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    delete cursorsData.knownFilePaths;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Second sync with onProgress
    const events: Array<{ source: string; phase: string; message?: string }> = [];
    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      onProgress: (e) => events.push(e),
    });

    expect(events.some((e) => e.phase === "warn" && e.message?.includes("one-time full rescan"))).toBe(true);
  });

  // ===== Coverage: knownDbSources backfill (non-empty cursors, no DB cursors) =====

  it("should trigger full rescan when knownDbSources missing and no DB cursors exist", async () => {
    const claudeDir = join(dataDir, ".claude", "projects", "proj-dbsrc");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:15:00.000Z", 4000, 400)}\n`,
    );

    // First sync
    await executeSync({ stateDir, claudeDir: join(dataDir, ".claude") });

    // Remove knownDbSources from cursors (simulate pre-knownDbSources era)
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    delete cursorsData.knownDbSources;
    // Also ensure no DB cursors exist
    delete cursorsData.openCodeSqlite;
    delete cursorsData.hermesSqlite;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Second sync with onProgress — should detect missing knownDbSources and rescan
    const events: Array<{ source: string; phase: string; message?: string }> = [];
    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      onProgress: (e) => events.push(e),
    });

    expect(events.some((e) => e.phase === "warn" && e.message?.includes("Upgrading cursor format (DB)"))).toBe(true);
  });

  // ===== Coverage: file inode change with onProgress =====

  it("should emit progress event on file inode change", async () => {
    const claudeDir = join(dataDir, ".claude", "projects", "proj-inode-prog");
    await mkdir(claudeDir, { recursive: true });
    const filePath = join(claudeDir, "session.jsonl");
    const content = `${claudeLine("2026-03-07T10:15:00.000Z", 3000, 300)}\n`;
    await writeFile(filePath, content);

    // First sync
    await executeSync({ stateDir, claudeDir: join(dataDir, ".claude") });

    const inodeBefore = (await stat(filePath)).ino;

    // Simulate inode change
    await replaceFileWithNewInode(filePath, content);

    if ((await stat(filePath)).ino === inodeBefore) {
      // Filesystem reused inode after replace; inode-only detection does not apply here.
      return;
    }

    // Second sync with onProgress
    const events: Array<{ source: string; phase: string; message?: string }> = [];
    await executeSync({
      stateDir,
      claudeDir: join(dataDir, ".claude"),
      onProgress: (e) => events.push(e),
    });

    expect(events.some((e) => e.phase === "warn" && e.message?.includes("File inode changed"))).toBe(true);
  });

  // ===== Coverage: hermesProfileDbPaths =====

  it("should sync Hermes profile databases via hermesProfileDbPaths", async () => {
    const rows = [
      { id: "ses-p1", model: "claude-sonnet-4", input_tokens: 2000, output_tokens: 200, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];

    const dbDir = join(dataDir, "hermes", "profiles", "tomato");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const result = await executeSync({
      stateDir,
      hermesProfileDbPaths: [{ dbPath, dbKey: "profiles/tomato" }],
      openHermesDb: mockOpenHermesDb(rows),
    });

    expect(result.totalDeltas).toBe(1);
  });

  // ===== Coverage: displayName fallback "Hermes SQLite" when no dbKey =====

  it("should use fallback display name when Hermes driver has no dbKey", async () => {
    // This is tricky to test directly since all Hermes drivers should have dbKey.
    // But we can verify the displayName logic by checking progress events from a
    // normal Hermes sync (which will show "Hermes SQLite (default)").
    const rows = [
      { id: "ses-dn1", model: "claude-sonnet-4", input_tokens: 1000, output_tokens: 100, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, started_at: hermesTestStartedAt },
    ];

    const dbDir = join(dataDir, "hermes");
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.db");
    await writeFile(dbPath, "dummy");

    const events: Array<{ source: string; phase: string; message?: string }> = [];
    await executeSync({
      stateDir,
      hermesDbPath: dbPath,
      openHermesDb: mockOpenHermesDb(rows),
      onProgress: (e) => events.push(e),
    });

    // Should see "Hermes SQLite (default)" in discover messages
    expect(events.some((e) => e.message?.includes("Hermes SQLite"))).toBe(true);
  });

  // ===== Alias prune: Multica-style symlink path collapses to canonical =====

  it("should prune cursor entries whose path is a symlink alias of a discovered file", async () => {
    // Reproduce the post-#154 cleanup scenario. cursors.json arrives with
    // two entries pointing at the same physical file via different paths;
    // discovery now returns only the canonical path. The alias-prune step
    // must drop the stale path AND its knownFilePaths companion.
    const realDir = join(dataDir, "codex-sessions");
    const aliasDir = join(dataDir, "multica/run-7/codex-home/sessions");
    await mkdir(realDir, { recursive: true });
    await mkdir(join(dataDir, "multica/run-7/codex-home"), { recursive: true });
    const realPath = join(realDir, "2026/03/07/rollout-canon.jsonl");
    await mkdir(join(realDir, "2026/03/07"), { recursive: true });
    await writeFile(
      realPath,
      `${JSON.stringify({
        timestamp: "2026-03-07T10:15:00.000Z",
        type: "token_count",
        payload: {
          info: {
            model: "gpt-5",
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 },
          },
        },
      })}\n`,
    );
    // The Multica codex-home/sessions/ symlink → real codex-sessions
    await symlink(realDir, aliasDir);
    const aliasPath = join(aliasDir, "2026/03/07/rollout-canon.jsonl");

    await executeSync({
      stateDir,
      deviceId: "dev-1",
      codexSessionsDir: realDir,
    });

    // Inject the alias-path cursor that older versions would have written.
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    cursorsData.files[aliasPath] = { ...cursorsData.files[realPath] };
    cursorsData.knownFilePaths[aliasPath] = true;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    await executeSync({
      stateDir,
      deviceId: "dev-1",
      codexSessionsDir: realDir,
    });

    const after = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(after.files[realPath]).toBeDefined();
    expect(after.files[aliasPath]).toBeUndefined();
    expect(after.knownFilePaths[realPath]).toBe(true);
    expect(after.knownFilePaths[aliasPath]).toBeUndefined();
  });

  // ===== Alias prune: must NOT break OpenCode mtime-skipped cursors =====

  it("should not drop cursors for files in OpenCode mtime-skipped directories", async () => {
    // Regression for the high-severity bug in the original prune attempt:
    //   1. First sync establishes an OpenCode cursor.
    //   2. Second sync (no file changes) sees the OpenCode session dir
    //      mtime is unchanged, so discoverOpenCodeFiles skips the dir and
    //      returns nothing for OpenCode. The cursor MUST survive.
    //   3. Third sync adds a new message in that same dir. With cursors
    //      intact, only the new message is counted as a delta. If the
    //      cursor had been dropped, the original message would be replayed
    //      and summed, inflating tokens.
    //
    // Claude is along for the ride so that initialCursorEmpty stays false
    // and a hypothetical replay would actually hit the incremental SUM
    // path — that's the corner the buggy version blew up on.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-companion");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:00:00.000Z", 50, 5)}\n`,
    );

    const ocDir = join(dataDir, "opencode", "message", "ses_mtime_skip");
    await mkdir(ocDir, { recursive: true });
    await writeFile(
      join(ocDir, "msg_001.json"),
      opencodeMsg(1771120749059, 100, 50),
    );

    // Sync 1: establish both cursors.
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });

    // Sync 2: nothing changed. OpenCode dir mtime stable → discovery
    // returns no OpenCode files. Cursor must NOT be pruned.
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });

    const midCursors = JSON.parse(
      await readFile(join(stateDir, "cursors.json"), "utf-8"),
    );
    expect(midCursors.files[join(ocDir, "msg_001.json")]).toBeDefined();

    // Sync 3: add a new message → driver discovers it incrementally,
    // emits only the new delta. Totals should be 100+200=300 / 50+100=150.
    await writeFile(
      join(ocDir, "msg_002.json"),
      opencodeMsg(1771120799059, 200, 100),
    );

    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const opencodeTotals = records
      .filter((r) => r.source === "opencode")
      .reduce(
        (acc, r) => ({ input: acc.input + r.input_tokens, output: acc.output + r.output_tokens }),
        { input: 0, output: 0 },
      );
    expect(opencodeTotals.input).toBe(300);
    expect(opencodeTotals.output).toBe(150);
  });

  // ===== Missing prune: cursor for a deleted file is removed =====

  it("should drop cursors and knownFilePaths entries for files that no longer exist on disk", async () => {
    // PR #152's deleted-file bloat case. Heavy users accumulate
    // cursors for hundreds of thousands of rotated/deleted files,
    // pushing cursors.json into the hundreds of MB and making
    // JSON.parse hang. Each sync's stat() identifies these and
    // evicts them in lockstep from cursors.files and knownFilePaths.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-missing");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:00:00.000Z", 1, 1)}\n`,
    );

    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });

    const ghostPath = join(dataDir, "vanished/session.jsonl");
    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    cursorsData.files[ghostPath] = {
      inode: 7_777_777,
      mtimeMs: 0,
      size: 0,
      offset: 0,
      updatedAt: "2026-03-07T09:00:00.000Z",
    };
    cursorsData.knownFilePaths[ghostPath] = true;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });

    const after = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(after.files[ghostPath]).toBeUndefined();
    expect(after.knownFilePaths[ghostPath]).toBeUndefined();
    // The live cursor must still be present.
    const livePath = join(claudeDir, "session.jsonl");
    expect(after.files[livePath]).toBeDefined();
    expect(after.knownFilePaths[livePath]).toBe(true);
  });

  // ===== Missing prune must not touch OpenCode mtime-skipped cursors =====

  it("should not drop OpenCode cursors during the missing-prune pass when the file still exists", async () => {
    // Double-check that adding the missing-prune branch did not regress
    // the mtime-skip case. OpenCode dir mtime unchanged → discovery omits
    // the file → stat() of the cursor path still succeeds (file is real)
    // → no inode match in liveInodes → cursor MUST be kept. Then a new
    // message in that dir produces only the incremental delta.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-keep-oc");
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, "session.jsonl"),
      `${claudeLine("2026-03-07T10:00:00.000Z", 50, 5)}\n`,
    );
    const ocDir = join(dataDir, "opencode", "message", "ses_mtime_skip2");
    await mkdir(ocDir, { recursive: true });
    await writeFile(
      join(ocDir, "msg_001.json"),
      opencodeMsg(1771120749059, 100, 50),
    );

    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });

    await writeFile(
      join(ocDir, "msg_002.json"),
      opencodeMsg(1771120799059, 200, 100),
    );
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });

    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const opencodeTotals = records
      .filter((r) => r.source === "opencode")
      .reduce(
        (acc, r) => ({ input: acc.input + r.input_tokens, output: acc.output + r.output_tokens }),
        { input: 0, output: 0 },
      );
    expect(opencodeTotals.input).toBe(300);
    expect(opencodeTotals.output).toBe(150);
  });

  // ===== Parse-throw must NOT leak a known-only entry =====

  it("should not record a knownFilePaths entry for a file whose parser throws", async () => {
    // Reviewer's path: parse loop discovers a file, parser throws,
    // cursor is NOT written but the path used to land in knownFilePaths.
    // On the next sync, with the file still present and the parser still
    // throwing, the discovery loop would see no cursor + known-path-set
    // membership and trip cursor-loss → full rescan. We pin the new
    // behaviour by asserting knownFilePaths NEVER carries the bad path,
    // and that a third sync (parser now succeeds) takes the genuinely-
    // new path instead of the full-rescan path.
    const claudeDir = join(dataDir, ".claude", "projects", "proj-throw");
    await mkdir(claudeDir, { recursive: true });
    const goodPath = join(claudeDir, "good.jsonl");
    const badPath = join(claudeDir, "bad.jsonl");
    await writeFile(goodPath, `${claudeLine("2026-03-07T10:00:00.000Z", 1000, 100)}\n`);
    await writeFile(badPath, `${claudeLine("2026-03-07T10:05:00.000Z", 2000, 200)}\n`);

    const claudeParser = await import("../parsers/claude.js");
    const origParse = claudeParser.parseClaudeFile;
    const spy = vi.spyOn(claudeParser, "parseClaudeFile").mockImplementation(
      async (opts) => {
        if (opts.filePath === badPath) {
          throw new Error("Simulated parser explosion");
        }
        return origParse(opts);
      },
    );

    try {
      await executeSync({
        stateDir,
        deviceId: "dev-1",
        claudeDir: join(dataDir, ".claude"),
      });

      const cursors1 = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
      expect(cursors1.files[goodPath]).toBeDefined();
      expect(cursors1.files[badPath]).toBeUndefined();
      expect(cursors1.knownFilePaths[goodPath]).toBe(true);
      // The regression itself: bad path must NOT be in knownFilePaths.
      expect(cursors1.knownFilePaths[badPath]).toBeUndefined();

      // Capture progress events from the second sync (parser still
      // broken). No "Cursor entry lost" warning should fire — that
      // would prove we tripped the cursor-loss replay-detection branch
      // and restarted as a full scan.
      const events: Array<{ phase: string; message?: string }> = [];
      await executeSync({
        stateDir,
        deviceId: "dev-1",
        claudeDir: join(dataDir, ".claude"),
        onProgress: (e) => events.push({ phase: e.phase, message: e.message }),
      });
      expect(
        events.some((e) => e.message?.includes("Cursor entry lost")),
      ).toBe(false);

      const cursors2 = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
      expect(cursors2.knownFilePaths[badPath]).toBeUndefined();
    } finally {
      spy.mockRestore();
    }

    // Third sync: parser is healthy. The previously-bad file is treated
    // as a genuinely new file (incremental SUM), not a replay-detected
    // full rescan. Concretely: total Claude deltas across all syncs add
    // up to 1000 (good, first sync) + 2000 (bad, third sync) = 3000.
    const r3 = await executeSync({
      stateDir,
      deviceId: "dev-1",
      claudeDir: join(dataDir, ".claude"),
    });
    expect(r3.sources.claude).toBe(1);
    const queueRaw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
    const records = queueRaw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    const claudeTotal = records
      .filter((r) => r.source === "claude-code")
      .reduce((acc, r) => acc + r.input_tokens, 0);
    expect(claudeTotal).toBe(3000);
  });

  it("should leave OpenCode cursors inside mtime-skipped session dirs unevaluated", async () => {
    // Performance regression: without protectedPrefixes the prune pass
    // would stat() every message file every empty sync, undoing the
    // whole point of the OpenCode mtime-skip optimization (66K+ files
    // on real installs).
    //
    // We prove "not evaluated" with a falsifiable construct: after the
    // first sync establishes a real cursor for msg_a.json, we inject a
    // FAKE cursor for a path inside the same session dir that does
    // NOT exist on disk. If prune were to stat() entries inside the
    // skipped dir, it would classify the fake path as missing and drop
    // it. With protectedPrefixes in place, the fake entry survives —
    // proving the prune pass never even called stat() on it.
    const ocDir = join(dataDir, "opencode", "message", "ses_protect");
    await mkdir(ocDir, { recursive: true });
    const realPath = join(ocDir, "msg_a.json");
    await writeFile(realPath, opencodeMsg(1771120749059, 10, 5));

    await executeSync({
      stateDir,
      deviceId: "dev-1",
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });

    const cursorsPath = join(stateDir, "cursors.json");
    const cursorsData = JSON.parse(await readFile(cursorsPath, "utf-8"));
    const fakePathInsideSkipped = join(ocDir, "msg_does_not_exist.json");
    cursorsData.files[fakePathInsideSkipped] = {
      inode: 12_345_678,
      mtimeMs: 0,
      size: 0,
      lastTotals: null,
      messageKey: null,
      updatedAt: "2026-03-07T09:00:00.000Z",
    };
    cursorsData.knownFilePaths[fakePathInsideSkipped] = true;
    await writeFile(cursorsPath, JSON.stringify(cursorsData));

    // Second sync: dir mtime unchanged → ses_protect is mtime-skipped →
    // the fake cursor's path falls under a protectedPrefix → prune must
    // not touch it.
    await executeSync({
      stateDir,
      deviceId: "dev-1",
      openCodeMessageDir: join(dataDir, "opencode", "message"),
    });

    const after = JSON.parse(await readFile(cursorsPath, "utf-8"));
    expect(after.files[fakePathInsideSkipped]).toBeDefined();
    expect(after.knownFilePaths[fakePathInsideSkipped]).toBe(true);
    // The real cursor is still there too.
    expect(after.files[realPath]).toBeDefined();
  });

  describe("legacy Claude cursor upgrade path", () => {
    // A cursor written by an older pew version is ByteOffsetCursor-shaped:
    // it has `offset` but no `seenIds` field. If the driver silently rescans
    // from offset 0 inside incremental mode, the parser re-emits every past
    // usage row and executeSync's SUM branch doubles those buckets in the
    // local queue. The fix is to route legacy cursors through the same
    // full-rescan path the orchestrator already uses for inode changes and
    // lost cursors — that clears cursors, restarts, and takes the
    // overwrite-not-append branch.
    it("does not double-count into queue when a legacy Claude cursor is encountered", async () => {
      const claudeRoot = join(dataDir, ".claude");
      const projDir = join(claudeRoot, "projects", "p1");
      await mkdir(projDir, { recursive: true });
      const sessionPath = join(projDir, "A.jsonl");

      // Historical row: one assistant message, already recorded.
      const row = (id: string, ts: string) =>
        JSON.stringify({
          type: "assistant",
          timestamp: ts,
          message: {
            id,
            model: "glm-5",
            usage: {
              input_tokens: 100,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 50,
            },
          },
        });
      await writeFile(sessionPath, `${row("msg_A", "2026-06-01T10:00:00.000Z")}\n`);

      // Preseed a LEGACY cursor (no seenIds field) that says the file has
      // been fully parsed to its current size. Also preseed knownFilePaths
      // + knownDbSources so no other upgrade-rescan path kicks in.
      const { stat } = await import("node:fs/promises");
      const st = await stat(sessionPath);
      await mkdir(stateDir, { recursive: true });
      const cursorsPath = join(stateDir, "cursors.json");
      await writeFile(
        cursorsPath,
        JSON.stringify({
          version: 1,
          files: {
            [sessionPath]: {
              inode: st.ino,
              mtimeMs: st.mtimeMs,
              size: st.size,
              offset: st.size,
              updatedAt: "2026-06-01T10:01:00.000Z",
              // no seenIds — legacy shape
            },
          },
          knownFilePaths: { [sessionPath]: true },
          knownDbSources: {},
          updatedAt: "2026-06-01T10:01:00.000Z",
        }),
      );

      // Preseed queue with the historical bucket (already uploaded state).
      const queuePath = join(stateDir, "queue.jsonl");
      await writeFile(
        queuePath,
        `${JSON.stringify({
          source: "claude-code",
          model: "glm-5",
          hour_start: "2026-06-01T10:00:00.000Z",
          device_id: "dev-legacy",
          input_tokens: 100,
          cached_input_tokens: 0,
          output_tokens: 50,
          reasoning_output_tokens: 0,
          total_tokens: 150,
        })}\n`,
      );

      // User upgrades. Then Claude Code appends a rewrite of msg_A past the
      // recorded offset (streaming retry / resume — the id repeats, tokens
      // are the same). This is where the bug bites.
      const { appendFile } = await import("node:fs/promises");
      await appendFile(
        sessionPath,
        `${row("msg_A", "2026-06-01T10:00:30.000Z")}\n`,
      );

      await executeSync({
        stateDir,
        deviceId: "dev-legacy",
        claudeDir: claudeRoot,
      });

      // Read the queue back. The bucket must still be 100/50, not 200/100.
      const queueRaw = await readFile(queuePath, "utf-8");
      const rows: QueueRecord[] = queueRaw
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      const claudeRow = rows.find((r) => r.source === "claude-code");
      expect(claudeRow).toBeDefined();
      expect(claudeRow!.input_tokens).toBe(100);
      expect(claudeRow!.output_tokens).toBe(50);
      expect(claudeRow!.total_tokens).toBe(150);

      // Cursor should have been rewritten with the modern shape (seenIds present).
      const updatedCursors = JSON.parse(await readFile(cursorsPath, "utf-8"));
      expect(
        updatedCursors.files[sessionPath].seenIds,
      ).toBeDefined();
    });

    it("does not double-count when a legacy cursor is unchanged and another file shares its message.id", async () => {
      // Skip-order regression: the naive fix put needsReplay AFTER shouldSkip
      // in the per-file loop. When A's bytes are unchanged, shouldSkip returns
      // true and the legacy check is never reached. Then B (new file, same
      // message.id) parses without A's seenIds in the context and re-emits,
      // and executeSync's SUM branch doubles the queue bucket.
      const claudeRoot = join(dataDir, ".claude");
      const projDir = join(claudeRoot, "projects", "p1");
      await mkdir(projDir, { recursive: true });
      const A = join(projDir, "A.jsonl");
      const B = join(projDir, "B.jsonl");
      const row = (id: string, ts: string) =>
        JSON.stringify({
          type: "assistant",
          timestamp: ts,
          message: {
            id,
            model: "glm-5",
            usage: {
              input_tokens: 100,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 50,
            },
          },
        });
      await writeFile(A, `${row("msg_cross", "2026-06-01T10:00:00.000Z")}\n`);

      const { stat } = await import("node:fs/promises");
      const stA = await stat(A);
      await mkdir(stateDir, { recursive: true });
      const cursorsPath = join(stateDir, "cursors.json");
      await writeFile(
        cursorsPath,
        JSON.stringify({
          version: 1,
          files: {
            [A]: {
              inode: stA.ino,
              mtimeMs: stA.mtimeMs,
              size: stA.size,
              offset: stA.size,
              updatedAt: "2026-06-01T10:01:00.000Z",
              // no seenIds — legacy
            },
          },
          knownFilePaths: { [A]: true },
          knownDbSources: {},
          updatedAt: "2026-06-01T10:01:00.000Z",
        }),
      );
      const queuePath = join(stateDir, "queue.jsonl");
      await writeFile(
        queuePath,
        `${JSON.stringify({
          source: "claude-code",
          model: "glm-5",
          hour_start: "2026-06-01T10:00:00.000Z",
          device_id: "dev-legacy",
          input_tokens: 100,
          cached_input_tokens: 0,
          output_tokens: 50,
          reasoning_output_tokens: 0,
          total_tokens: 150,
        })}\n`,
      );

      // A is unchanged. B is a new sibling file that carries the same
      // message.id (subagent parent/child sharing).
      await writeFile(B, `${row("msg_cross", "2026-06-01T10:00:30.000Z")}\n`);

      await executeSync({
        stateDir,
        deviceId: "dev-legacy",
        claudeDir: claudeRoot,
      });

      const queueRaw = await readFile(queuePath, "utf-8");
      const rows: QueueRecord[] = queueRaw
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      const claudeRow = rows.find((r) => r.source === "claude-code");
      expect(claudeRow).toBeDefined();
      expect(claudeRow!.input_tokens).toBe(100);
      expect(claudeRow!.output_tokens).toBe(50);
      expect(claudeRow!.total_tokens).toBe(150);
    });
  });

  // ===== ZCode SQLite token driver integration =====

  // ===== Unprojectable usage evidence =====

  // `toEvidenceRecord` throws on counters the wire contract cannot express.
  // The projection runs during sync, before any queue or cursor is written, so
  // an uncaught throw aborted every source's results and — because the cursor
  // never advanced — repeated on every later sync. A single corrupt log line
  // must cost one event, not the whole tool.
  it("skips a usage-evidence event it cannot represent instead of failing the sync", async () => {
    const piDir = join(dataDir, ".pi", "agent", "sessions", "proj-bad-evidence");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      join(piDir, "session.jsonl"),
      `${[
        JSON.stringify({ type: "session", id: "sess-bad", timestamp: "2026-03-07T10:00:00.000Z" }),
        // A compaction event whose counter is not a safe integer: the evidence
        // projection rejects it, but the ordinary message below must survive.
        JSON.stringify({ type: "compaction", id: "c1", timestamp: "2026-03-07T10:05:00.000Z",
          usage: { input: 1e21, output: 5 } }),
        JSON.stringify({ type: "message", timestamp: "2026-03-07T10:15:00.000Z",
          message: { role: "assistant", model: "pi-model", usage: { input: 2000, output: 200 } } }),
      ].join("\n")}\n`,
    );

    const warnings: string[] = [];
    const result = await executeSync({
      stateDir,
      deviceId: "dev-1",
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
      onProgress: (event) => {
        if (event.phase === "warn") warnings.push(event.message ?? "");
      },
    });

    expect(result.totalRecords).toBeGreaterThan(0);
    const records = (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .split("\n").filter(Boolean).map((l) => JSON.parse(l) as QueueRecord);
    const pi = records.find((r) => r.source === "pi");
    expect(pi).toBeDefined();
    expect(pi!.input_tokens).toBe(2000);
    expect(warnings.some((w) => w.includes("evidence"))).toBe(true);

    // The cursor advanced past the corrupt line: a second sync finds nothing
    // new and does not repeat the warning forever.
    const second = await executeSync({
      stateDir,
      deviceId: "dev-1",
      piSessionsDir: join(dataDir, ".pi", "agent", "sessions"),
    });
    expect(second.totalDeltas).toBe(0);
  });

  it("commits an incremental sync whose queue state file carries no dirtyKeys (legacy offset mode)", async () => {
    // A queue state written before dirtyKeys existed is `{ offset }` only.
    // sync.ts read `await queue.loadOffset()` without awaiting it and spread
    // the promise over the legacy fallback branch, after the cursors had
    // already advanced in memory, so every such sync threw before the commit.
    const claudeRoot = join(dataDir, ".claude");
    const projDir = join(claudeRoot, "projects", "p1");
    await mkdir(projDir, { recursive: true });
    const sessionPath = join(projDir, "A.jsonl");
    await writeFile(sessionPath, `${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n`);
    const opts = { stateDir, deviceId: "dev-legacy", claudeDir: claudeRoot };
    await executeSync(opts);

    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "queue.state.json"), `${JSON.stringify({ offset: 0 })}\n`);
    await writeFile(
      sessionPath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n${claudeLine("2026-03-07T10:45:00.000Z", 7, 3)}\n`,
    );

    const second = await executeSync(opts);
    expect(second.sources.claude).toBe(1);
    const records = (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((line) => JSON.parse(line) as QueueRecord);
    const secondBucket = records.find((r) => r.hour_start === "2026-03-07T10:30:00.000Z");
    expect(secondBucket?.input_tokens).toBe(7);
    expect(secondBucket?.output_tokens).toBe(3);
    const dirty = JSON.parse(await readFile(join(stateDir, "queue.state.json"), "utf-8"));
    expect(dirty.dirtyKeys).toContain("claude-code|glm-5|2026-03-07T10:30:00.000Z|dev-legacy");
  });

  it("advances the cursors of files whose data was read when the queue write fails", async () => {
    // A non-ENOENT read error on queue.jsonl (EACCES, EIO, EMFILE) aborts the
    // run at the end of the scan. The parsed deltas only live in memory until
    // the commit, so a cursor that did not advance makes the next run read
    // the same bytes again — and those bytes are gone for good.
    const claudeRoot = join(dataDir, ".claude");
    const projDir = join(claudeRoot, "projects", "p1");
    await mkdir(projDir, { recursive: true });
    const sessionPath = join(projDir, "A.jsonl");
    await writeFile(sessionPath, `${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n`);
    await executeSync({ stateDir, deviceId: "dev-fail", claudeDir: claudeRoot });
    const before = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
    const beforeOffset = before.files[sessionPath].offset;
    const sizeBefore = Buffer.byteLength(`${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n`);

    await writeFile(
      sessionPath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n${claudeLine("2026-03-07T10:45:00.000Z", 7, 3)}\n`,
    );
    // A read-only queue.jsonl: reading it succeeds, the commit rewrite fails
    // with EACCES after the parse loop. Run as root nothing fails, so the
    // assertions below hold on their own for the ungated sync it then is.
    await writeFile(join(stateDir, "queue.jsonl"), `${JSON.stringify({ stale: true })}\n`);
    await chmod(join(stateDir, "queue.jsonl"), 0o444);

    // Fails whether or not the running user can write a read-only file. The
    // recovery path merges the journal and advances the cursors; the old
    // path advanced nothing and left the new bytes for the next run to
    // re-read, after which a later success would have passed over them.
    await executeSync({ stateDir, deviceId: "dev-fail", claudeDir: claudeRoot });
    const after = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
    expect(beforeOffset).toBe(sizeBefore);
    expect(after.files[sessionPath].offset).toBeGreaterThan(beforeOffset);
  });

  it("does not advance cursors when the run fails before the commit is staged", async () => {
    // The recovery path used to advance the cursors of every file whose data
    // had been read whenever no journal was pending — including failures that
    // happened before commitSync was reached at all. In that direction the
    // parsed deltas exist only in memory and were never queued (the queue
    // state read itself was the failure), so the advance destroyed the new
    // tokens and accounting rows for good. Before the commit nothing durable
    // holds them; the next run has to re-read the same bytes.
    const claudeRoot = join(dataDir, ".claude");
    const projDir = join(claudeRoot, "projects", "p1");
    await mkdir(projDir, { recursive: true });
    const sessionPath = join(projDir, "A.jsonl");
    await writeFile(sessionPath, `${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n`);
    await executeSync({ stateDir, deviceId: "dev-fail", claudeDir: claudeRoot });
    const before = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
    const beforeOffset = before.files[sessionPath].offset;
    const sizeBefore = Buffer.byteLength(`${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n`);

    await writeFile(
      sessionPath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n${claudeLine("2026-03-07T10:45:00.000Z", 7, 3)}\n`,
    );
    // An unreadable queue state file: the scan itself succeeds, and the
    // failure surfaces when the queue's dirty set is loaded — after the
    // deltas were parsed, before the journal was written.
    await rm(join(stateDir, "queue.state.json"), { force: true });
    await mkdir(join(stateDir, "queue.state.json"));

    await expect(executeSync({ stateDir, deviceId: "dev-fail", claudeDir: claudeRoot })).rejects.toThrow();
    const mid = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
    expect(beforeOffset).toBe(sizeBefore);
    expect(mid.files[sessionPath].offset).toBe(beforeOffset);

    // With the state file readable again the new event must reach the queue.
    await rm(join(stateDir, "queue.state.json"), { recursive: true, force: true });
    await executeSync({ stateDir, deviceId: "dev-fail", claudeDir: claudeRoot });
    const records = (await readFile(join(stateDir, "queue.jsonl"), "utf-8"))
      .trim().split("\n").map((l) => JSON.parse(l) as QueueRecord);
    expect(records.some((r) => r.hour_start === "2026-03-07T10:30:00.000Z" && r.total_tokens === 10)).toBe(true);
  });

  it("does not advance cursors when the run fails after the journal was staged", async () => {
    // With the journal staged the queue write has begun (or is about to);
    // its extent is the replay boundary. Advancing the cursors here would let
    // a later successful run start past records the queue never took.
    const claudeRoot = join(dataDir, ".claude");
    const projDir = join(claudeRoot, "projects", "p1");
    await mkdir(projDir, { recursive: true });
    const sessionPath = join(projDir, "A.jsonl");
    await writeFile(sessionPath, `${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n`);
    await executeSync({ stateDir, deviceId: "dev-staged", claudeDir: claudeRoot });
    const before = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
    const beforeOffset = before.files[sessionPath].offset;

    await writeFile(
      sessionPath,
      `${claudeLine("2026-03-07T10:15:00.000Z", 100, 10)}\n${claudeLine("2026-03-07T10:45:00.000Z", 7, 3)}\n`,
    );
    // A directory at the staging path: the journal write fails after it began,
    // so the run fails past the point where cursors may advance.
    await mkdir(join(stateDir, "sync-commit.json.tmp"));
    await expect(executeSync({ stateDir, deviceId: "dev-staged", claudeDir: claudeRoot })).rejects.toThrow();
    await rm(join(stateDir, "sync-commit.json.tmp"), { recursive: true, force: true });
    const after = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
    expect(after.files[sessionPath].offset).toBe(beforeOffset);
  });

  // ===== Upstream issue regressions (#708-#711), ported 2026-12-08 =====
  describe("upstream issue regressions (#708-#711)", () => {
    it("#708: keeps cursors and does not double-count after a transient directory EACCES", async () => {
      const claudeRoot = join(dataDir, ".claude");
      const dirA = join(claudeRoot, "projects", "proj-a");
      const dirB = join(claudeRoot, "projects", "proj-b");
      await mkdir(dirA, { recursive: true });
      await mkdir(dirB, { recursive: true });
      const fileA = join(dirA, "a.jsonl");
      const fileB = join(dirB, "b.jsonl");
      await writeFile(fileA, `${claudeLine("2026-06-02T10:00:00.000Z", 1000, 200)}\n`);
      await writeFile(fileB, `${claudeLine("2026-06-02T10:00:00.000Z", 3000, 600)}\n`);

      const totalTokens = async () => {
        const raw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
        return raw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
          .reduce((sum, r) => sum + r.input_tokens + r.output_tokens, 0);
      };

      await executeSync({ stateDir, deviceId: "dev-708", claudeDir: claudeRoot });
      expect(await totalTokens()).toBe(4800);

      const warns: string[] = [];
      await chmod(dirB, 0o000);
      try {
        await executeSync({
          stateDir,
          deviceId: "dev-708",
          claudeDir: claudeRoot,
          onProgress: (e) => { if (e.phase === "warn" && e.message) warns.push(e.message); },
        });
        const cursorsMid = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
        expect(cursorsMid.files[fileA]).toBeDefined();
        expect(cursorsMid.files[fileB]).toBeDefined();
        expect(cursorsMid.knownFilePaths[fileB]).toBe(true);
        expect(warns.some((m) => m.includes(fileB) && m.includes("Keeping cursor"))).toBe(true);
        expect(await totalTokens()).toBe(4800);
      } finally {
        await chmod(dirB, 0o755);
      }

      // Restored: the historical usage must not be re-SUM'd.
      await executeSync({ stateDir, deviceId: "dev-708", claudeDir: claudeRoot });
      expect(await totalTokens()).toBe(4800);
    });

    it("#709: reads the first line once terminated instead of parking the file", async () => {
      const claudeRoot = join(dataDir, ".claude");
      const filePath = join(claudeRoot, "projects", "proj-709", "session.jsonl");
      await mkdir(join(claudeRoot, "projects", "proj-709"), { recursive: true });
      const firstLine = claudeLine("2026-06-03T10:00:00.000Z", 3000, 600);
      const secondLine = claudeLine("2026-06-03T10:01:00.000Z", 1000, 200);

      // Sync 1: the first line has no trailing newline yet — nothing complete.
      await writeFile(filePath, firstLine);
      const r1 = await executeSync({ stateDir, deviceId: "dev-709", claudeDir: claudeRoot });
      expect(r1.totalDeltas).toBe(0);
      const cursorsAfter1 = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
      expect(cursorsAfter1.files[filePath].offset).toBe(0);

      // Sync 2: the first line is terminated and a second line is appended.
      await writeFile(filePath, `${firstLine}\n${secondLine}\n`);
      const warns: string[] = [];
      const r2 = await executeSync({
        stateDir,
        deviceId: "dev-709",
        claudeDir: claudeRoot,
        onProgress: (e) => { if (e.phase === "warn" && e.message) warns.push(e.message); },
      });
      expect(r2.totalDeltas).toBe(2);
      const raw = await readFile(join(stateDir, "queue.jsonl"), "utf-8");
      const total = raw.trim().split("\n").map((l) => JSON.parse(l) as QueueRecord)
        .reduce((sum, r) => sum + r.input_tokens + r.output_tokens, 0);
      expect(total).toBe(4800);
      const cursorsAfter2 = JSON.parse(await readFile(join(stateDir, "cursors.json"), "utf-8"));
      expect(cursorsAfter2.files[filePath].continuityBroken).toBeUndefined();
    });

    it("#710: detects an mtime-pinned equal-size rewrite via ctimeMs", async () => {
      const { utimes } = await import("node:fs/promises");
      const claudeRoot = join(dataDir, ".claude");
      const filePath = join(claudeRoot, "projects", "proj-710", "session.jsonl");
      await mkdir(join(claudeRoot, "projects", "proj-710"), { recursive: true });
      const lineA = `${claudeLine("2026-06-04T10:00:00.000Z", 1000, 200)}\n`;
      const lineB = `${claudeLine("2026-06-04T10:00:00.000Z", 2000, 400)}\n`;
      expect(Buffer.byteLength(lineA)).toBe(Buffer.byteLength(lineB));

      const pinned = new Date("2026-06-04T10:00:00.000Z");
      await writeFile(filePath, lineA);
      await utimes(filePath, pinned, pinned);
      await executeSync({ stateDir, deviceId: "dev-710", claudeDir: claudeRoot });
      const orig = await stat(filePath);

      // In-place equal-size overwrite with mtime pinned back to the original
      // instant: inode, size and mtime all match; only ctime moves.
      await new Promise((r) => setTimeout(r, 20));
      await writeFile(filePath, lineB);
      await utimes(filePath, pinned, pinned);
      const pinnedStat = await stat(filePath);
      expect(pinnedStat.ino).toBe(orig.ino);
      expect(pinnedStat.size).toBe(orig.size);
      expect(pinnedStat.mtimeMs).toBe(orig.mtimeMs);
      expect(pinnedStat.ctimeMs).not.toBe(orig.ctimeMs);

      const warns: string[] = [];
      await executeSync({
        stateDir,
        deviceId: "dev-710",
        claudeDir: claudeRoot,
        onProgress: (e) => { if (e.phase === "warn" && e.message) warns.push(e.message); },
      });
      // The rewrite cannot be replayed safely (equal size, pinned mtime), so
      // the continuity check parks the file loudly instead of fast-skipping.
      expect(warns.some((m) => m.includes(filePath))).toBe(true);
    });

    it("#710: detects inode reuse via birthtimeMs and replays instead of skipping", async () => {
      const claudeRoot = join(dataDir, ".claude");
      const filePath = join(claudeRoot, "projects", "proj-710b", "session.jsonl");
      await mkdir(join(claudeRoot, "projects", "proj-710b"), { recursive: true });
      await writeFile(filePath, `${claudeLine("2026-06-04T11:00:00.000Z", 1000, 200)}\n`);
      await executeSync({ stateDir, deviceId: "dev-710b", claudeDir: claudeRoot });
      const cur = await stat(filePath);
      if (cur.birthtimeMs <= 0) return; // filesystem without birth time

      // Forge a cursor that matches inode+size+mtime+ctime but predates the
      // file's actual birth — the shape a same-inode replacement leaves.
      const cursorsPath = join(stateDir, "cursors.json");
      const cursors = JSON.parse(await readFile(cursorsPath, "utf-8"));
      const entry = cursors.files[filePath];
      expect(entry.birthtimeMs).toBe(cur.birthtimeMs);
      entry.birthtimeMs = cur.birthtimeMs - 60_000;
      await writeFile(cursorsPath, JSON.stringify(cursors));

      const warns: string[] = [];
      await executeSync({
        stateDir,
        deviceId: "dev-710b",
        claudeDir: claudeRoot,
        onProgress: (e) => { if (e.phase === "warn" && e.message) warns.push(e.message); },
      });
      expect(warns.some((m) => m.includes("inode reused"))).toBe(true);
    });

    it("#710: stamps ctime/birthtime onto legacy cursors without re-reading", async () => {
      // Cursors written by older builds lack ctimeMs/birthtimeMs. The fast-
      // skip must keep working for them (3-field compare) and the migration
      // must stamp the new fields from the stat of the unchanged pass, or the
      // hardened comparison would never start applying.
      const claudeRoot = join(dataDir, ".claude");
      const dirA = join(claudeRoot, "projects", "proj-legacy-a");
      const dirB = join(claudeRoot, "projects", "proj-legacy-b");
      await mkdir(dirA, { recursive: true });
      await mkdir(dirB, { recursive: true });
      const fileA = join(dirA, "a.jsonl");
      const fileB = join(dirB, "b.jsonl");
      await writeFile(fileA, `${claudeLine("2026-06-06T10:00:00.000Z", 100, 10)}\n`);
      await writeFile(fileB, `${claudeLine("2026-06-06T10:00:00.000Z", 200, 20)}\n`);
      await executeSync({ stateDir, deviceId: "dev-legacy", claudeDir: claudeRoot });

      const cursorsPath = join(stateDir, "cursors.json");
      const cursors = JSON.parse(await readFile(cursorsPath, "utf-8"));
      expect(cursors.files[fileA].ctimeMs).toBeDefined();
      // Strip to the legacy shape — one field per file so both halves of the
      // "either field missing" condition run.
      delete cursors.files[fileA].ctimeMs;
      delete cursors.files[fileA].birthtimeMs;
      delete cursors.files[fileB].birthtimeMs;
      await writeFile(cursorsPath, JSON.stringify(cursors));

      const warns: string[] = [];
      const r2 = await executeSync({
        stateDir,
        deviceId: "dev-legacy",
        claudeDir: claudeRoot,
        onProgress: (e) => { if (e.phase === "warn" && e.message) warns.push(e.message); },
      });
      expect(r2.totalDeltas).toBe(0);
      expect(warns).toEqual([]);
      const after = JSON.parse(await readFile(cursorsPath, "utf-8"));
      const statA = await stat(fileA);
      expect(after.files[fileA].ctimeMs).toBe(statA.ctimeMs);
      if (statA.birthtimeMs > 0) {
        expect(after.files[fileA].birthtimeMs).toBe(statA.birthtimeMs);
        expect(after.files[fileB].birthtimeMs).toBe((await stat(fileB)).birthtimeMs);
      }
      // fileB kept its ctimeMs and only gained the missing birthtime.
      expect(after.files[fileB].ctimeMs).toBe((await stat(fileB)).ctimeMs);
    });

    it("#711: warns and reports parseFailures when a token file is unreadable (EACCES)", async () => {
      const claudeRoot = join(dataDir, ".claude");
      const badFile = join(claudeRoot, "projects", "proj-711", "bad.jsonl");
      await mkdir(join(claudeRoot, "projects", "proj-711"), { recursive: true });
      await writeFile(badFile, `${claudeLine("2026-06-05T10:00:00.000Z", 1000, 200)}\n`);

      const events: Array<{ phase: string; message?: string }> = [];
      await chmod(badFile, 0o000);
      try {
        const res = await executeSync({
          stateDir,
          deviceId: "dev-711",
          claudeDir: claudeRoot,
          onProgress: (e) => events.push(e),
        });
        expect(res.sources.claude).toBe(0);
        expect(res.parseFailures).toBe(1);
        expect(events.some((e) => e.phase === "warn" && e.message?.includes(badFile) && /EACCES/i.test(e.message))).toBe(true);
        const done = events.find((e) => e.phase === "done");
        expect(done?.message).toContain("1 file failed");
      } finally {
        await chmod(badFile, 0o644);
      }

      // Once readable again the file parses cleanly with zero failures.
      const res2 = await executeSync({ stateDir, deviceId: "dev-711", claudeDir: claudeRoot });
      expect(res2.parseFailures).toBe(0);
      expect(res2.sources.claude).toBe(1);
    });

    it("#711: reports multiple failed files with a plural count", async () => {
      const claudeRoot = join(dataDir, ".claude");
      const bad = [];
      for (const name of ["p1", "p2"]) {
        const dir = join(claudeRoot, "projects", `proj-711-${name}`);
        await mkdir(dir, { recursive: true });
        const file = join(dir, "bad.jsonl");
        await writeFile(file, `${claudeLine("2026-06-07T10:00:00.000Z", 10, 1)}\n`);
        await chmod(file, 0o000);
        bad.push(file);
      }
      try {
        const events: Array<{ phase: string; message?: string }> = [];
        const res = await executeSync({
          stateDir,
          deviceId: "dev-711p",
          claudeDir: claudeRoot,
          onProgress: (e) => events.push(e),
        });
        expect(res.parseFailures).toBe(2);
        const done = events.find((e) => e.phase === "done");
        expect(done?.message).toContain("2 files failed");
      } finally {
        for (const file of bad) await chmod(file, 0o644);
      }
    });
  });
});
