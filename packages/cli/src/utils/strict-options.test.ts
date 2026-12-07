import { afterEach, describe, expect, it, vi } from "vitest";
import { defineCommand } from "@nocoo/base-cli";
import { enforceKnownOptions, unknownOptionKeys, unknownRootArgs, withStrictOptions } from "./strict-options.js";

describe("unknownOptionKeys", () => {
  it("names flags that the command did not declare", () => {
    expect(unknownOptionKeys({ dropRevoked: { type: "boolean" } }, { _: [], "drp-revoked": true })).toEqual(["drp-revoked"]);
  });

  it("accepts citty's double-write of a declared camelCase option", () => {
    // citty emits both spellings once `dropRevoked` is declared; the kebab
    // twin must not be mistaken for an unknown flag.
    expect(unknownOptionKeys({ dropRevoked: { type: "boolean" } }, { _: [], "drop-revoked": true, dropRevoked: true })).toEqual([]);
  });

  it("accepts a declared literal-kebab option", () => {
    expect(unknownOptionKeys({ "not-before": { type: "string" } }, { _: [], "not-before": "123" })).toEqual([]);
  });

  it("ignores builtin keys and negative booleans of declared options", () => {
    expect(unknownOptionKeys({ dev: { type: "boolean" } }, { _: [], help: true, version: false, dev: false })).toEqual([]);
  });

  it("treats every key as unknown when the command declares no options", () => {
    expect(unknownOptionKeys(undefined, { _: [], force: true })).toEqual(["force"]);
  });
});

describe("unknownRootArgs", () => {
  it("flags a flag given before the subcommand — citty leaves it to the root run", () => {
    expect(unknownRootArgs(["--bogus", "status"], ["status"])).toEqual(["--bogus"]);
  });

  it("flags a bare unknown flag", () => {
    expect(unknownRootArgs(["--bogus"], [])).toEqual(["--bogus"]);
  });

  it("accepts the global --dev flag and all known subcommands", () => {
    expect(unknownRootArgs(["--dev", "status"], ["status"])).toEqual([]);
    expect(unknownRootArgs(["sync", "--host", "http://x"], ["sync"])).toEqual([]);
  });

  it("ignores a flag after the subcommand — the subcommand's own check owns it", () => {
    expect(unknownRootArgs(["status", "--bogus"], ["status"])).toEqual([]);
  });

  it("does not mistake an option's value for a subcommand", () => {
    // The caller supplies the value-flag list from the subcommand declarations.
    expect(unknownRootArgs(["--host", "status"], ["sync"], ["--host"])).toEqual([]);
    expect(unknownRootArgs(["--host=http://x", "status"], ["sync"], ["--host"])).toEqual([]);
  });

  it("stops at -- and reports several unknown flags together", () => {
    expect(unknownRootArgs(["--x", "--y", "status"], ["status"])).toEqual(["--x", "--y"]);
    expect(unknownRootArgs(["--x", "--", "--y", "status"], ["status"])).toEqual(["--x"]);
  });

  it("passes a bare invocation with no flags", () => {
    expect(unknownRootArgs([], ["status"])).toEqual([]);
  });
});

describe("enforceKnownOptions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  const syncLike = defineCommand({
    meta: { name: "sync" },
    args: { dropRevoked: { type: "boolean" }, host: { type: "string" } },
    run() {},
  });

  it("passes a correct invocation", () => {
    const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(enforceKnownOptions(syncLike, { _: [], "drop-revoked": true, dropRevoked: true, host: "http://x" })).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it("fails with the valid options and a closest-match hint", () => {
    const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(enforceKnownOptions(syncLike, { _: [], "drp-revoked": true })).toBe(false);
    expect(process.exitCode).toBe(1);
    const text = log.mock.calls.flat().map(String).join(" ");
    expect(text).toContain("--drp-revoked");
    expect(text).toContain("did you mean --drop-revoked?");
    expect(text).toContain("--host");
  });

  it("says so when the command takes no options at all", () => {
    const log = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const reset = defineCommand({ meta: { name: "reset" }, run() {} });
    expect(enforceKnownOptions(reset, { _: [], force: true })).toBe(false);
    expect(log.mock.calls.flat().map(String).join(" ")).toContain("takes no options");
  });
});

describe("withStrictOptions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  /** The wrapper only wraps subcommands; the root's run sees the subcommand's options. */
  function wrapAsSub(cmd: ReturnType<typeof defineCommand>) {
    const main = withStrictOptions(defineCommand({
      meta: { name: "pew" },
      subCommands: { test: cmd },
      run() {},
    }));
    return (main.subCommands as Record<string, { run: (ctx: never) => unknown }>).test;
  }

  it("does not run the command when an unknown option is present", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const ran = vi.fn();
    const cmd = wrapAsSub(defineCommand({
      meta: { name: "sync" },
      args: { dev: { type: "boolean" } },
      run: ran,
    }));
    await cmd.run!({ args: { _: [], drp: true } } as never);
    expect(ran).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("runs the command untouched when every option is known", async () => {
    const ran = vi.fn();
    const cmd = wrapAsSub(defineCommand({
      meta: { name: "sync" },
      args: { dev: { type: "boolean" } },
      run: ran,
    }));
    await cmd.run!({ args: { _: [], dev: true } } as never);
    expect(ran).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(0);
  });

  it("wraps subcommands too", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const subRan = vi.fn();
    const main = withStrictOptions(defineCommand({
      meta: { name: "pew" },
      subCommands: { sync: defineCommand({ meta: { name: "sync" }, args: {}, run: subRan }) },
      run() {},
    }));
    const sub = (main.subCommands as Record<string, { run: (ctx: never) => unknown }>).sync;
    await sub.run({ args: { _: [], bogus: 1 } } as never);
    expect(subRan).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
