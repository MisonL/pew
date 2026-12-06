import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forEachJsonlLine } from "./jsonl-scan.js";

describe("forEachJsonlLine", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pew-jsonl-scan-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function collect(filePath: string, opts: Partial<Parameters<typeof forEachJsonlLine>[0]> = {}) {
    const lines: string[] = [];
    await forEachJsonlLine({
      filePath,
      start: 0,
      end: Number.MAX_SAFE_INTEGER,
      onLine: (line) => lines.push(line.toString("utf8")),
      ...opts,
    });
    return lines;
  }

  it("delivers every complete line with the EOL stripped", async () => {
    const file = join(dir, "a.jsonl");
    await writeFile(file, '{"a":1}\n{"b":2}\n{"usage":3}\n');
    expect(await collect(file)).toEqual(['{"a":1}', '{"b":2}', '{"usage":3}']);
  });

  it("strips the trailing CR of CRLF pairs", async () => {
    const file = join(dir, "crlf.jsonl");
    await writeFile(file, '{"a":1}\r\n{"b":2}\r\n');
    expect(await collect(file)).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("only honors the start..end window", async () => {
    const file = join(dir, "window.jsonl");
    const content = '{"a":1}\n{"b":2}\n{"c":3}\n';
    await writeFile(file, content);
    const secondLineStart = content.indexOf('{"b"');
    const thirdLineEnd = content.length;
    expect(await collect(file, { start: secondLineStart, end: thirdLineEnd })).toEqual(['{"b":2}', '{"c":3}']);
  });

  it("delivers nothing for an empty file or an empty window", async () => {
    const file = join(dir, "empty.jsonl");
    await writeFile(file, "");
    expect(await collect(file)).toEqual([]);
    expect(await collect(file, { start: 0, end: 0 })).toEqual([]);
  });

  it("delivers a trailing unterminated line, matching readline", async () => {
    const file = join(dir, "no-eol.jsonl");
    await writeFile(file, '{"a":1}\n{"b":2}');
    expect(await collect(file)).toEqual(['{"a":1}', '{"b":2}']);
  });

  describe("fastPath", () => {
    it("skips lines lacking every needle and delivers all that contain one", async () => {
      const file = join(dir, "fast.jsonl");
      await writeFile(file, '{"t":"skip"}\n{"t":"token_count"}\n{"t":"skip"}\n{"t":"session_meta"}\n{"t":"turn_context"}\n');
      expect(await collect(file, { fastPath: ['"token_count"', '"session_meta"', '"turn_context"'] })).toEqual([
        '{"t":"token_count"}',
        '{"t":"session_meta"}',
        '{"t":"turn_context"}',
      ]);
    });

    it("finds a needle in a line that spans several read chunks", async () => {
      const file = join(dir, "chunk-spanning.jsonl");
      const padding = "x".repeat(700 * 1024);
      await writeFile(file, `{"pad":"${padding}","usage":{"input_tokens":1}}\n{"short":"skip"}\n{"usage":{}}\n`);
      const lines = await collect(file, { fastPath: ['"usage"'] });
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(padding);
      expect(lines[1]).toBe('{"usage":{}}');
    });

    it("delivers everything when no fastPath is given", async () => {
      const file = join(dir, "no-fast.jsonl");
      await writeFile(file, '{"a":1}\nplain text\n\n');
      expect(await collect(file)).toEqual(['{"a":1}', "plain text", ""]);
    });
  });

  it("propagates an onLine error and stops the scan", async () => {
    const file = join(dir, "boom.jsonl");
    await writeFile(file, '{"a":1}\n{"b":2}\n');
    const seen: string[] = [];
    await expect(
      forEachJsonlLine({
        filePath: file,
        start: 0,
        end: Number.MAX_SAFE_INTEGER,
        onLine: (line) => {
          const text = line.toString("utf8");
          seen.push(text);
          if (text === '{"b":2}') throw new Error("boom");
        },
      }),
    ).rejects.toThrow("boom");
    expect(seen).toEqual(['{"a":1}', '{"b":2}']);
  });
});
