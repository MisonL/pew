import { afterEach, describe, expect, it, vi } from "vitest";
import { rejectUnknownDirectArgs, unknownArgs } from "./strict-argv";

describe("unknownArgs", () => {
  const spec = { valueFlags: ["--base-url"], booleanFlags: ["--password-stdin"] };

  it("accepts an empty argv and well-formed invocations", () => {
    expect(unknownArgs([], spec)).toEqual([]);
    expect(unknownArgs(["--base-url", "http://rqlite:4001"], spec)).toEqual([]);
    expect(unknownArgs(["--base-url=http://rqlite:4001"], spec)).toEqual([]);
    expect(unknownArgs(["--password-stdin"], spec)).toEqual([]);
  });

  it("rejects a mistyped flag instead of letting the default win", () => {
    // `verify-migrations.ts --base-urll X` used to silently verify the
    // built-in default URL instead of the intended instance. The would-be
    // value surfaces as an unexpected argument too — the message names both.
    expect(unknownArgs(["--base-urll", "http://prod:4001"], spec)).toEqual(["--base-urll", "http://prod:4001"]);
  });

  it("rejects a value flag with no value at the end", () => {
    expect(unknownArgs(["--base-url"], spec)).toEqual(["--base-url"]);
  });

  it("rejects a stray positional — the flag is probably missing", () => {
    expect(unknownArgs(["http://prod:4001"], spec)).toEqual(["http://prod:4001"]);
    expect(unknownArgs(["--base-url", "http://x", "extra"], spec)).toEqual(["extra"]);
  });

  it("rejects a boolean flag given a value", () => {
    expect(unknownArgs(["--password-stdin=true"], spec)).toEqual(["--password-stdin"]);
  });

  it("reports every unknown token together", () => {
    expect(unknownArgs(["--x", "--base-url", "u", "--y"], spec)).toEqual(["--x", "--y"]);
  });
});

describe("rejectUnknownDirectArgs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  const spec = { valueFlags: ["--base-url"] };
  const usage = "usage: script [--base-url URL]";

  it("lets a well-formed invocation through without touching the exit code", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(rejectUnknownDirectArgs("script", ["--base-url", "http://x"], spec, usage)).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it("rejects an unknown token before anything connects", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(rejectUnknownDirectArgs("script", ["--base-urll", "http://x"], spec, usage)).toBe(false);
    expect(process.exitCode).toBe(1);
    const text = log.mock.calls.flat().map(String).join(" ");
    expect(text).toContain("script: unexpected argument(s): --base-urll");
    expect(text).toContain(usage);
  });
});
