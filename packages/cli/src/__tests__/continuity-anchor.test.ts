import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CONTINUITY_ANCHOR_COUNT,
  applyResumeEndBound,
  applyResumeStartOffset,
  hashRecord,
  isOffsetCursor,
  readContinuityAnchors,
  resolveJsonlContinuity,
  usesJsonlOffsetResume,
} from "../utils/continuity-anchor.js";

function rec(id: string): Buffer {
  return Buffer.from(`{"id":"${id}"}\n`, "utf8");
}

describe("usesJsonlOffsetResume", () => {
  it("covers every offset JSONL source and excludes vscode json", () => {
    expect(usesJsonlOffsetResume("grok", "/x/unified.jsonl")).toBe(true);
    expect(usesJsonlOffsetResume("claude-code", "/x/a.jsonl")).toBe(true);
    expect(usesJsonlOffsetResume("codex", "/x/rollout.jsonl")).toBe(true);
    expect(usesJsonlOffsetResume("openclaw", "/x/s.jsonl")).toBe(true);
    expect(usesJsonlOffsetResume("pi", "/x/s.jsonl")).toBe(true);
    expect(usesJsonlOffsetResume("copilot-cli", "/x/process.log")).toBe(true);
    expect(usesJsonlOffsetResume("vscode-copilot", "/x/edit.jsonl")).toBe(false);
    expect(usesJsonlOffsetResume("vscode-copilot", "/x/edit.json")).toBe(false);
    expect(usesJsonlOffsetResume("workbuddy", "/x/s.jsonl")).toBe(true);
    expect(usesJsonlOffsetResume("gemini-cli", "/x/session.json")).toBe(false);
    expect(usesJsonlOffsetResume("hermes", "/x/state.db")).toBe(false);
  });
});

describe("isOffsetCursor / applyResumeStartOffset", () => {
  it("detects offset cursors", () => {
    expect(isOffsetCursor(undefined)).toBe(false);
    expect(
      isOffsetCursor({
        inode: 1,
        mtimeMs: 1,
        size: 10,
        updatedAt: "t",
      }),
    ).toBe(false);
    expect(
      isOffsetCursor({
        inode: 1,
        mtimeMs: 1,
        size: 10,
        offset: 10,
        updatedAt: "t",
      }),
    ).toBe(true);
  });

  it("patches startOffset in place", () => {
    const resume = { kind: "byte-offset" as const, startOffset: 99 };
    applyResumeStartOffset(resume, 12);
    expect(resume.startOffset).toBe(12);
    applyResumeStartOffset({ kind: "array-index" }, 3);
  });

  it("stamps endBound onto resume state", () => {
    const resume = { kind: "byte-offset" as const, startOffset: 0 };
    applyResumeEndBound(resume, 50);
    expect(resume).toMatchObject({ endBound: 50 });
  });
});

describe("readContinuityAnchors / resolveJsonlContinuity", () => {
  let dir: string;
  let filePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pew-continuity-"));
    filePath = join(dir, "log.jsonl");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps at most three trailing complete records", async () => {
    const body = Buffer.concat([rec("a"), rec("b"), rec("c"), rec("d")]);
    await writeFile(filePath, body);
    const anchors = await readContinuityAnchors(filePath, body.length);
    expect(anchors).toHaveLength(CONTINUITY_ANCHOR_COUNT);
    expect(anchors.map((a) => a.length)).toEqual([
      rec("b").length,
      rec("c").length,
      rec("d").length,
    ]);
    expect(anchors[2]!.sha256).toBe(hashRecord(rec("d")));
  });

  it("appends when anchors still sit immediately before offset", async () => {
    const body = Buffer.concat([rec("a"), rec("b"), rec("c")]);
    await writeFile(filePath, body);
    const anchors = await readContinuityAnchors(filePath, body.length);
    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: body.length,
      cursorSize: body.length,
      offset: body.length,
      anchors,
    });
    expect(decision).toEqual({ action: "append", startOffset: body.length });
  });

  it("rebases after a retained suffix plus new content", async () => {
    const dropped = rec("old");
    const kept = Buffer.concat([rec("a"), rec("b"), rec("c")]);
    const original = Buffer.concat([dropped, kept]);
    await writeFile(filePath, original);
    const anchors = await readContinuityAnchors(filePath, original.length);

    const added = rec("new");
    const rewritten = Buffer.concat([kept, added]);
    await writeFile(filePath, rewritten);

    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: rewritten.length,
      cursorSize: original.length,
      offset: original.length,
      anchors,
    });
    expect(decision).toEqual({ action: "rebase", startOffset: kept.length });
  });

  it("rebases after shrink then regrowth past the old size", async () => {
    const dropped = Buffer.concat([rec("x"), rec("y")]);
    const kept = Buffer.concat([rec("a"), rec("b"), rec("c")]);
    const original = Buffer.concat([dropped, kept]);
    await writeFile(filePath, original);
    const anchors = await readContinuityAnchors(filePath, original.length);

    const grown = Buffer.concat([kept, rec("n1"), rec("n2"), rec("n3")]);
    expect(grown.length).toBeGreaterThan(original.length);
    await writeFile(filePath, grown);

    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: grown.length,
      cursorSize: original.length,
      offset: original.length,
      anchors,
    });
    expect(decision).toEqual({ action: "rebase", startOffset: kept.length });
  });

  // The recovery scan streams the file in 64 KiB chunks and reassembles records
  // that straddle a boundary. Every everyday file fits in one chunk, so the
  // reassembly branch only runs on a file large enough to split a record —
  // exactly the case where a bug would silently lose an anchor and turn a
  // genuine continuation into a false "skip" (re-reading the whole log).
  it("finds anchors whose records straddle a read-chunk boundary", async () => {
    const filler = Buffer.from(`{"pad":"${"p".repeat(70_000)}"}\n`, "utf8");
    const tail = Buffer.concat([rec("a1"), rec("a2"), rec("a3")]);
    const file = Buffer.concat([filler, tail]);
    await writeFile(filePath, file);

    const anchors = await readContinuityAnchors(filePath, file.length);
    expect(anchors?.map((a) => a.length)).toEqual(
      [rec("a1").length, rec("a2").length, rec("a3").length],
    );

    // The same file, one record longer: continuation must be proven.
    const grown = Buffer.concat([file, rec("a4")]);
    await writeFile(filePath, grown);
    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: grown.length,
      cursorSize: file.length,
      offset: file.length,
      anchors,
    });
    expect(decision.action).toBe("append");
  });

  it("finds anchors when a single record is longer than a chunk", async () => {
    const huge = Buffer.from(`{"big":"${"x".repeat(150_000)}"}\n`, "utf8");
    const tail = Buffer.concat([rec("b1"), rec("b2")]);
    const file = Buffer.concat([huge, tail]);
    await writeFile(filePath, file);

    // The anchor window (1 MiB) covers the whole file, so all three trailing
    // records come back — including the 150 KB one the stream had to
    // reassemble across three read chunks.
    const anchors = await readContinuityAnchors(filePath, file.length);
    expect(anchors?.map((a) => a.length)).toEqual([huge.length, rec("b1").length, rec("b2").length]);

    const grown = Buffer.concat([file, rec("b3")]);
    await writeFile(filePath, grown);
    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: grown.length,
      cursorSize: file.length,
      offset: file.length,
      anchors,
    });
    expect(decision.action).toBe("append");
  });

  it("carries a partial line across many chunks instead of dropping it", async () => {
    // 4000 short records (~80 KB) guarantee several 64 KiB read chunks, and the
    // record sitting on a boundary is split. If the carry-over were dropped,
    // that record would vanish from the stream and the anchor set would not
    // match the file — a continuation would be misreported as a rewrite.
    const lines = Array.from({ length: 6000 }, (_, i) => `{"id":"r${String(i).padStart(5, "0")}","v":123456}\n`);
    const body = Buffer.from(lines.join(""), "utf8");
    expect(body.length).toBeGreaterThan(64 * 1024 * 2);
    const tail = Buffer.concat([rec("t1"), rec("t2"), rec("t3")]);
    const file = Buffer.concat([body, tail]);
    await writeFile(filePath, file);

    const anchors = await readContinuityAnchors(filePath, file.length);
    expect(anchors?.map((a) => a.length)).toEqual([rec("t1").length, rec("t2").length, rec("t3").length]);

    // Drop the first half of the log so the anchors no longer sit at the old
    // offset: this is the path that streams the file from byte 0, reassembling
    // records across 64 KiB chunk boundaries. Dropping the carry-over would
    // lose the split record and report the file as unrelated ("skip").
    // Split on a record boundary so the retained suffix starts with a whole
    // record; the stream must then find the anchors at that exact offset.
    const lineBytes = Buffer.byteLength(lines[3000]!);
    const cut = Math.floor(body.length / 2 / lineBytes) * lineBytes;
    const kept = Buffer.concat([body.subarray(cut), tail]);
    await writeFile(filePath, kept);
    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: kept.length,
      cursorSize: file.length,
      offset: file.length,
      anchors,
    });
    // rebase continues AFTER the matched anchor group, i.e. at the end of the
    // trailing records — not where the retained suffix begins.
    expect(decision).toEqual({ action: "rebase", startOffset: kept.length });
  });

  it("skips an equal-size rewrite whose records do not match", async () => {
    const original = Buffer.concat([rec("aaa"), rec("bbb"), rec("ccc")]);
    const rewritten = Buffer.concat([rec("xxx"), rec("yyy"), rec("zzz")]);
    expect(rewritten.length).toBe(original.length);
    await writeFile(filePath, original);
    const anchors = await readContinuityAnchors(filePath, original.length);
    await writeFile(filePath, rewritten);

    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: rewritten.length,
      cursorSize: original.length,
      offset: original.length,
      anchors,
    });
    expect(decision).toEqual({ action: "skip", reason: "unproven-discontinuity" });
  });

  it("skips a clear rewrite with no matching anchors", async () => {
    const original = Buffer.concat([rec("a"), rec("b"), rec("c")]);
    await writeFile(filePath, original);
    const anchors = await readContinuityAnchors(filePath, original.length);
    const rewritten = Buffer.concat([rec("x"), rec("y"), rec("z")]);
    await writeFile(filePath, rewritten);

    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: rewritten.length,
      cursorSize: original.length,
      offset: original.length,
      anchors,
    });
    expect(decision).toEqual({ action: "skip", reason: "unproven-discontinuity" });
  });

  it("skips a legacy cursor whose file shrank", async () => {
    const original = Buffer.concat([rec("a"), rec("b"), rec("c")]);
    await writeFile(filePath, original);
    const shrunk = rec("c");
    await writeFile(filePath, shrunk);

    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: shrunk.length,
      cursorSize: original.length,
      offset: original.length,
      anchors: undefined,
    });
    expect(decision).toEqual({ action: "skip", reason: "unproven-discontinuity" });
  });

  it("skips a poisoned offset past EOF without anchors", async () => {
    const body = rec("a");
    await writeFile(filePath, body);
    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: body.length,
      cursorSize: 80,
      offset: 5240354,
      anchors: undefined,
    });
    expect(decision).toEqual({ action: "skip", reason: "unproven-discontinuity" });
  });

  it("returns null when the file cannot be read", async () => {
    expect(await readContinuityAnchors(join(dir, "missing.jsonl"), 10)).toBeNull();
  });

  it("returns no anchors at offset 0", async () => {
    await writeFile(filePath, rec("a"));
    expect(await readContinuityAnchors(filePath, 0)).toEqual([]);
  });

  it("hashes CRLF records without the terminator", () => {
    const lf = Buffer.from('{"id":"a"}\n');
    const crlf = Buffer.from('{"id":"a"}\r\n');
    expect(hashRecord(lf)).toBe(hashRecord(crlf));
  });

  it("skips when the log path cannot be read with anchors", async () => {
    const decision = await resolveJsonlContinuity({
      filePath: join(dir, "missing.jsonl"),
      fileSize: 10,
      cursorSize: 10,
      offset: 99,
      anchors: [{ sha256: "ab", length: 3 }],
    });
    expect(decision).toEqual({ action: "skip", reason: "unproven-discontinuity" });
  });

  it("skips a legacy equal-size rewrite", async () => {
    const body = Buffer.concat([rec("a"), rec("b")]);
    await writeFile(filePath, body);
    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: body.length,
      cursorSize: body.length,
      offset: body.length,
      anchors: undefined,
    });
    expect(decision).toEqual({ action: "skip", reason: "unproven-discontinuity" });
  });

  it("reads an anchor when the last record is larger than 1 MiB", async () => {
    const head = rec("a");
    const mid = rec("b");
    const huge = Buffer.from(`{"id":"${"x".repeat(1_100_000)}"}\n`);
    const body = Buffer.concat([head, mid, huge]);
    await writeFile(filePath, body);
    const anchors = await readContinuityAnchors(filePath, body.length);
    expect(anchors).not.toBeNull();
    expect(anchors).toHaveLength(3);
    expect(anchors?.[2]?.length).toBe(huge.length);
    expect(anchors?.[2]?.sha256).toBe(hashRecord(huge));
  });

  it("appends from zero after an observed empty epoch", async () => {
    const grown = Buffer.concat([rec("n1"), rec("n2")]);
    await writeFile(filePath, grown);
    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: grown.length,
      cursorSize: 0,
      offset: 0,
      anchors: [],
    });
    expect(decision).toEqual({ action: "append", startOffset: 0 });
  });

  it("appends from zero when a non-empty first line was previously unterminated", async () => {
    // Issue #709: sync 1 saw only a first line with no trailing newline, so
    // zero complete records were consumed (offset stays 0) while the recorded
    // cursor size was already non-zero. Once the line is terminated the old
    // `offset === 0 && cursorSize === 0` guard failed and the whole file was
    // parked as unproven-discontinuity — every line lost until the next
    // rewrite. An offset of 0 means nothing was consumed, whatever the size.
    const grown = Buffer.concat([rec("first"), rec("second")]);
    await writeFile(filePath, grown);
    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: grown.length,
      cursorSize: rec("first").length - 1,
      offset: 0,
      anchors: [],
    });
    expect(decision).toEqual({ action: "append", startOffset: 0 });
  });

  it("skips any changed legacy cursor without anchors", async () => {
    const body = Buffer.concat([rec("a"), rec("b")]);
    const grown = Buffer.concat([body, rec("c")]);
    await writeFile(filePath, grown);
    const decision = await resolveJsonlContinuity({
      filePath,
      fileSize: grown.length,
      cursorSize: body.length,
      offset: body.length,
      anchors: undefined,
    });
    expect(decision).toEqual({ action: "skip", reason: "unproven-discontinuity" });
  });
});
