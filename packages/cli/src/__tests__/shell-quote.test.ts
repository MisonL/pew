import { describe, expect, it } from "vitest";
import { hookCommandArg, shellArg } from "../notifier/shell-quote.js";

describe("shellArg", () => {
  it("emits a conservative value verbatim", () => {
    expect(shellArg("/home/u/.config/pew/bin/notify.cjs")).toBe("/home/u/.config/pew/bin/notify.cjs");
  });

  it("double-quotes a space-only path, matching the legacy spelling", () => {
    expect(shellArg("/Users/John Doe/pew")).toBe('"/Users/John Doe/pew"');
  });

  it("single-quotes a path a POSIX shell would expand", () => {
    expect(shellArg("/home/$(id)/pew")).toBe("'/home/$(id)/pew'");
    expect(shellArg("a`b")).toBe("'a`b'");
  });

  it("closes and reopens single quotes around an embedded quote", () => {
    expect(shellArg("it's $HOME")).toBe("'it'\\''s $HOME'");
  });

  it("single-quotes a value carrying a backslash or quote", () => {
    expect(shellArg('a\\b"c$d')).toBe("'a\\b\"c$d'");
  });
});

describe("hookCommandArg", () => {
  it("delegates to shellArg on POSIX platforms", () => {
    expect(hookCommandArg("/opt/pew notify", "linux")).toBe('"/opt/pew notify"');
    expect(hookCommandArg("/opt/pew", "darwin")).toBe("/opt/pew");
  });

  it("double-quotes for cmd.exe on Windows", () => {
    expect(hookCommandArg("C:\\Program Files\\nodejs\\node.exe", "win32")).toBe(
      '"C:\\Program Files\\nodejs\\node.exe"',
    );
  });

  it("refuses values cmd.exe cannot carry safely", () => {
    // %VAR% expands even inside double quotes, and a quote cannot be escaped.
    expect(hookCommandArg("C:\\100%\\node.exe", "win32")).toBeNull();
    expect(hookCommandArg('C:\\a"b\\node.exe', "win32")).toBeNull();
  });
});
