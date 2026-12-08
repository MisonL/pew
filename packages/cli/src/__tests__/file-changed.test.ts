import { describe, it, expect } from "vitest";
import { fileUnchanged, isInodeReused } from "../utils/file-changed.js";

describe("fileUnchanged", () => {
  const curr = {
    inode: 100,
    mtimeMs: 1709827200000,
    size: 4096,
    ctimeMs: 1709827200500,
    birthtimeMs: 1709827000000,
  };

  it("returns false when prev is undefined (first scan)", () => {
    expect(fileUnchanged(undefined, curr)).toBe(false);
  });

  it("returns true when all tracked fields match", () => {
    expect(fileUnchanged({ ...curr }, curr)).toBe(true);
  });

  it("returns true for a legacy cursor lacking ctimeMs/birthtimeMs when inode+mtime+size match", () => {
    // Cursors written before the ctime/birthtime upgrade must keep fast-
    // skipping; the extra fields are compared only when both sides have them.
    expect(fileUnchanged({ inode: 100, mtimeMs: 1709827200000, size: 4096 }, curr)).toBe(true);
  });

  it("returns false when inode differs (file replaced)", () => {
    expect(fileUnchanged({ ...curr, inode: 999 }, curr)).toBe(false);
  });

  it("returns false when mtimeMs differs (file modified)", () => {
    expect(fileUnchanged({ ...curr, mtimeMs: 1709827100000 }, curr)).toBe(false);
  });

  it("returns false when size differs (content changed)", () => {
    expect(fileUnchanged({ ...curr, size: 2048 }, curr)).toBe(false);
  });

  it("returns false when ctimeMs differs even if inode+mtimeMs+size match", () => {
    // An in-place equal-size rewrite with mtime pinned back via utimes: only
    // ctime still moves, so without comparing it the file fast-skips and the
    // new content is never read.
    expect(fileUnchanged({ ...curr, ctimeMs: 1709827200100 }, curr)).toBe(false);
  });

  it("returns false when positive birthtimeMs differs (inode reuse)", () => {
    // A replaced file that landed on the same inode number with the same
    // size and mtime; birth time is the only field that still proves it.
    expect(fileUnchanged({ ...curr, birthtimeMs: 1709826000000 }, curr)).toBe(false);
  });

  it("ignores non-positive birthtimeMs on filesystems without birth time", () => {
    expect(fileUnchanged({ ...curr, birthtimeMs: 0 }, { ...curr, birthtimeMs: 0 })).toBe(true);
  });

  it("compares ctimeMs only when both sides carry it", () => {
    expect(fileUnchanged({ inode: 100, mtimeMs: 1709827200000, size: 4096 }, curr)).toBe(true);
  });

  it("returns false when prev.mtimeMs is undefined (old cursor format)", () => {
    expect(fileUnchanged({ inode: 100, size: 4096 }, curr)).toBe(false);
  });

  it("returns false when prev.size is undefined (old cursor format)", () => {
    expect(fileUnchanged({ inode: 100, mtimeMs: 1709827200000 }, curr)).toBe(false);
  });

  it("returns false when both mtimeMs and size are undefined (old cursor)", () => {
    expect(fileUnchanged({ inode: 100 }, curr)).toBe(false);
  });
});

describe("isInodeReused", () => {
  const curr = {
    inode: 100,
    mtimeMs: 1709827200000,
    size: 4096,
    ctimeMs: 1709827200500,
    birthtimeMs: 1709827000000,
  };

  it("returns true when the inode matches and positive birthtimeMs differs", () => {
    expect(isInodeReused({ inode: 100, birthtimeMs: 1709826000000 }, curr)).toBe(true);
  });

  it("returns false when the inode differs", () => {
    expect(isInodeReused({ inode: 101, birthtimeMs: 1709826000000 }, curr)).toBe(false);
  });

  it("returns false when birthtimeMs matches or is absent, zero or unknown", () => {
    expect(isInodeReused({ inode: 100, birthtimeMs: curr.birthtimeMs }, curr)).toBe(false);
    expect(isInodeReused({ inode: 100, birthtimeMs: 0 }, curr)).toBe(false);
    expect(isInodeReused({ inode: 100 }, curr)).toBe(false);
    expect(isInodeReused(undefined, curr)).toBe(false);
  });
});
