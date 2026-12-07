/**
 * CLI smoke tests for @nocoo/pew.
 *
 * Validates that the CLI entry point and all subcommands are defined correctly.
 */
import { readVersion } from "@nocoo/base-cli";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { main, isSource } from "../cli.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const expectedVersion = readVersion(dirname(dirname(__dirname)));

describe("CLI main command", () => {
  it("should have correct meta", () => {
    expect(main.meta?.name).toBe("pew");
    expect(main.meta?.version).toBe(expectedVersion);
    expect(main.meta?.description).toBeDefined();
  });

  it("should register all subcommands", () => {
    const subCommands = main.subCommands;
    expect(subCommands).toBeDefined();

    const names = Object.keys(subCommands!);
    expect(names).toContain("sync");
    expect(names).toContain("status");
    expect(names).toContain("login");
    expect(names).toContain("notify");
    expect(names).toContain("init");
    expect(names).toContain("uninstall");
    expect(names).toContain("reset");
    expect(names).toContain("update");
    expect(names).toContain("logout");
    expect(names).toContain("enrich");
  });

  it("should have exactly 10 subcommands", () => {
    const names = Object.keys(main.subCommands!);
    expect(names).toHaveLength(10);
  });

  it("should accept every supported source in isSource, including workbuddy", async () => {
    const { SOURCES } = await import("@pew/core");
    for (const source of SOURCES) {
      expect(isSource(source), source).toBe(true);
    }
    expect(isSource("workbuddy")).toBe(true);
    expect(isSource("not-a-source")).toBe(false);
  });
});

describe("notify hook contract", () => {
  // The generated notify handler forwards whatever the AI tool appended to
  // its command line (`codex-notifier.ts` documents the shape as
  // [runtime, notifyPath, --source=codex, ...]); Codex appends one JSON event
  // argument. withStrictOptions rejects bare positionals on every command, so
  // notify must declare that slot or the hook would stop syncing on Codex.
  it("accepts the tool payload token the handler forwards", async () => {
    const { enforceKnownOptions } = await import("../utils/strict-options.js");
    const notify = main.subCommands!.notify as Parameters<typeof enforceKnownOptions>[0];
    expect(enforceKnownOptions(notify, { _: ['{"type":"agent-turn-complete"}'], source: "codex" })).toBe(true);
  });

  it("still rejects a second bare token, so a real typo stays loud", async () => {
    const { enforceKnownOptions } = await import("../utils/strict-options.js");
    const notify = main.subCommands!.notify as Parameters<typeof enforceKnownOptions>[0];
    const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(enforceKnownOptions(notify, { _: ['{"type":"x"}', "extra"], source: "codex" })).toBe(false);
    expect(log.mock.calls.flat().map(String).join(" ")).toContain("Unexpected argument");
    vi.restoreAllMocks();
    process.exitCode = 0;
  });
});

describe("source-domain parity", () => {
  it("accepts every source core lists, so `sync --source` never rejects a supported tool", async () => {
    // The guard both lines once carried. It was dropped while removing
    // workbuddy from this line, which is correct: the assertion is against
    // whichever core set the tree is built with, so it holds on both.
    const { isSource } = await import("../cli.js");
    const { SOURCES } = await import("@pew/core");
    for (const source of SOURCES) expect(isSource(source), source).toBe(true);
    expect(isSource("not-a-source")).toBe(false);
  });
});
