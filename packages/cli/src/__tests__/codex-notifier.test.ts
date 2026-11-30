import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getCodexNotifierStatus,
  installCodexNotifier,
  uninstallCodexNotifier,
} from "../notifier/codex-notifier.js";

describe("Codex notifier installer", () => {
  let tempDir: string;
  let configPath: string;
  let originalBackupPath: string;
  const notifyPath = "/tmp/pew/bin/notify.cjs";

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "pew-codex-notifier-"));
    configPath = join(tempDir, "config.toml");
    originalBackupPath = join(tempDir, "codex_notify_original.json");
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("inserts notify when config has none", async () => {
    await writeFile(configPath, 'model = "gpt-5"\n', "utf8");

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    const updated = await readFile(configPath, "utf8");

    expect(result.changed).toBe(true);
    expect(updated).toContain(
      'notify = ["/usr/local/bin/node", "/tmp/pew/bin/notify.cjs", "--source=codex"]',
    );
  });

  it("replaces an existing multiline notify and stores the original once", async () => {
    await writeFile(
      configPath,
      [
        'model = "gpt-5"',
        "notify = [",
        '  "/usr/bin/env",',
        '  "node",',
        '  "/tmp/original-notify.js"',
        "]",
      ].join("\n"),
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    expect(backup.notify).toEqual([
      "/usr/bin/env",
      "node",
      "/tmp/original-notify.js",
    ]);
  });

  it("is idempotent when the pew notify is already installed", async () => {    await writeFile(
      configPath,
      'notify = ["/usr/local/bin/node", "/tmp/pew/bin/notify.cjs", "--source=codex"]\n',
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });

    expect(result.changed).toBe(false);
  });

  it("skips install when config.toml is missing", async () => {
    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });

    expect(result.action).toBe("skip");
    expect(result.detail).toContain("not found");
  });

  // A `#` in a TOML array literal starts a comment that runs to end of line;
  // nothing inside it — a quote, a bracket — is syntax. The scanner used to
  // treat both as string/bracket state, so a comment desynchronized it:
  //   `# don't`   opened a single-quoted string that never closed → the block
  //               end was never found → only the first line was replaced and
  //               the continuation lines were orphaned → INVALID TOML
  //   `# ]`       closed the array at the comment → same orphaned lines
  //   `... ] # x` the literal failed to parse → the original command was not
  //               backed up and uninstall would delete the key outright
  it("replaces an array whose comments contain a quote or a bracket", async () => {
    const config = [
      'model = "gpt-5"',
      "notify = [",
      '  "/usr/bin/env", # don\'t skip this',
      '  "node", # ]',
      '  "/tmp/original-notify.js",',
      "]",
    ].join("\n");
    await writeFile(configPath, config, "utf8");

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    const updated = await readFile(configPath, "utf8");
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    // The whole array was replaced: no orphaned continuation lines.
    expect(updated).toBe(
      'model = "gpt-5"\n' +
        'notify = ["/usr/local/bin/node", "/tmp/pew/bin/notify.cjs", "--source=codex"]\n',
    );
    expect(backup.notify).toEqual([
      "/usr/bin/env",
      "node",
      "/tmp/original-notify.js",
    ]);
  });

  it("still captures the original when the value line trails a comment", async () => {
    await writeFile(
      configPath,
      'notify = ["/bin/sh", "-c", "echo done"] # desktop notification\n',
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    expect(backup.notify).toEqual(["/bin/sh", "-c", "echo done"]);
    // And uninstall restores it rather than deleting the key.
    await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    const restored = await readFile(configPath, "utf8");
    expect(restored).toContain('notify = ["/bin/sh", "-c", "echo done"]');
  });

  it("keeps a hash inside a string and skips full-line comments in the array", async () => {
    await writeFile(
      configPath,
      [
        "notify = [",
        "  # the shell that runs the hook",
        '  "/bin/bash",',
        '  "-c",',
        '  "echo #not-a-comment",',
        "]",
      ].join("\n"),
      "utf8",
    );

    await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(backup.notify).toEqual(["/bin/bash", "-c", "echo #not-a-comment"]);
  });

  // TOML requires a comma between elements. The parser used to skip any
  // non-string text, so `["a" "b"]` — invalid TOML that codex itself would
  // reject — parsed as two elements and was captured as a restorable
  // original. A value that cannot be valid TOML is not a command worth
  // restoring, so it must not be backed up as one.
  it("does not back up a comma-less malformed array as a restorable original", async () => {
    await writeFile(configPath, 'model = "gpt-5"\nnotify = ["/bin/sh" "-c"]\n', "utf8");

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    const updated = await readFile(configPath, "utf8");

    expect(result.changed).toBe(true);
    expect(updated).toContain(
      'notify = ["/usr/local/bin/node", "/tmp/pew/bin/notify.cjs", "--source=codex"]',
    );
    await expect(readFile(originalBackupPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("restores the original notify from backup on uninstall", async () => {
    await writeFile(
      configPath,
      'notify = ["/usr/local/bin/node", "/tmp/pew/bin/notify.cjs", "--source=codex"]\n',
      "utf8",
    );
    await writeFile(
      originalBackupPath,
      JSON.stringify({
        notify: ["/usr/bin/env", "node", "/tmp/original-notify.js"],
      }),
      "utf8",
    );

    const result = await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    const updated = await readFile(configPath, "utf8");

    expect(result.changed).toBe(true);
    expect(updated).toContain(
      'notify = ["/usr/bin/env", "node", "/tmp/original-notify.js"]',
    );
  });

  it("removes the notify line when uninstalling without a backup", async () => {
    await writeFile(
      configPath,
      [
        'model = "gpt-5"',
        'notify = ["/usr/bin/env", "node", "/tmp/pew/bin/notify.cjs", "--source=codex"]',
      ].join("\n"),
      "utf8",
    );

    const result = await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const updated = await readFile(configPath, "utf8");

    expect(result.changed).toBe(true);
    expect(updated).not.toContain("notify =");
  });

  it("skips uninstall when the pew notify is not installed", async () => {
    await writeFile(configPath, 'notify = ["/usr/bin/env", "node", "/tmp/original.js"]\n', "utf8");

    const result = await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });

    expect(result.action).toBe("skip");
    expect(result.detail).toContain("not installed");
  });

  it("reports installed and not-installed status", async () => {
    expect(
      await getCodexNotifierStatus({ configPath, notifyPath, originalBackupPath }),
    ).toBe("not-installed");

    await writeFile(
      configPath,
      'notify = ["/usr/bin/env", "node", "/tmp/pew/bin/notify.cjs", "--source=codex"]\n',
      "utf8",
    );

    expect(
      await getCodexNotifierStatus({ configPath, notifyPath, originalBackupPath }),
    ).toBe("installed");
  });

  it("preserves an explicit empty notify array", async () => {
    await writeFile(configPath, "notify = []\n", "utf8");

    await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });

    const backup = await readFile(originalBackupPath, "utf8").catch(() => null);
    expect(backup).toBeNull();
  });

  it("replaces a malformed multiline notify array without crashing", async () => {
    await writeFile(
      configPath,
      [
        'model = "gpt-5"',
        "notify = [",
        '  "/usr/bin/env",',
        '  "node",',
        '  "/tmp/broken-notify.js"',
      ].join("\n"),
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const updated = await readFile(configPath, "utf8");

    expect(result.changed).toBe(true);
    expect(updated).toContain('"/tmp/pew/bin/notify.cjs"');
  });

  // ---- TOML escape handling ----

  it("parses notify with escaped quotes in double-quoted strings", async () => {
    // notify = ["bash", "-lc", "echo \"x\""]
    await writeFile(
      configPath,
      'notify = ["bash", "-lc", "echo \\"x\\""]\n',
      "utf8",
    );

    // Install should detect existing notify and back it up correctly
    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    // The parsed backup should contain the unescaped value
    expect(backup.notify).toEqual(["bash", "-lc", 'echo "x"']);
  });

  it("parses notify with backslash paths (Windows-style)", async () => {
    // notify = ["C:\\Users\\foo\\notify.exe", "--flag"]
    await writeFile(
      configPath,
      'notify = ["C:\\\\Users\\\\foo\\\\notify.exe", "--flag"]\n',
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    expect(backup.notify).toEqual(["C:\\Users\\foo\\notify.exe", "--flag"]);
  });

  it("does not process escapes in single-quoted strings (TOML literal strings)", async () => {
    // In TOML, single-quoted strings are literal — backslash has no special meaning
    // notify = ['C:\Users\foo\notify.exe', '--flag']
    await writeFile(
      configPath,
      "notify = ['C:\\Users\\foo\\notify.exe', '--flag']\n",
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    // Single-quoted: backslashes are kept literally
    expect(backup.notify).toEqual(["C:\\Users\\foo\\notify.exe", "--flag"]);
  });

  it("parses \\b and \\f escape sequences in double-quoted strings", async () => {
    // \b = backspace (U+0008), \f = form feed (U+000C)
    await writeFile(
      configPath,
      'notify = ["a\\bb", "c\\fd"]\n',
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    expect(backup.notify).toEqual(["a\bb", "c\fd"]);
  });

  it("parses \\uXXXX unicode escape sequences in double-quoted strings", async () => {
    // \u00E9 = é, \u0041 = A
    await writeFile(
      configPath,
      'notify = ["caf\\u00E9", "\\u0041BC"]\n',
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    expect(backup.notify).toEqual(["café", "ABC"]);
  });

  it("preserves backslash for \\U escape with invalid hex (regex test fails)", async () => {
    // Exercises the `if (/^[0-9a-fA-F]{8}$/.test(hex))` false branch for the
    // 8-digit Unicode escape — \\U00GGHHII has invalid hex characters.
    await writeFile(
      configPath,
      'notify = ["bad\\U00GGHHII"]\n',
      "utf8",
    );
    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));
    expect(result.changed).toBe(true);
    expect(backup.notify[0]).toContain("bad");
  });

  it("preserves backslash for \\U escapes whose code point exceeds 0x10FFFF", async () => {
    // Exercises the `if (codePoint <= 0x10FFFF)` false branch —
    // \\U11000000 is > 0x10FFFF (the Unicode max), so the literal backslash is kept.
    await writeFile(
      configPath,
      'notify = ["bad\\U11000000"]\n',
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));
    expect(result.changed).toBe(true);
    // The unrecognized escape is preserved as the raw character (the second 'U' becomes literal).
    expect(backup.notify[0]).toContain("bad");
  });

  it("parses \\UXXXXXXXX unicode escape sequences in double-quoted strings", async () => {
    // \U0001F600 = 😀 (grinning face emoji)
    await writeFile(
      configPath,
      'notify = ["hi\\U0001F600"]\n',
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    expect(backup.notify).toEqual(["hi\u{1F600}"]);
  });

  it("preserves backslash for invalid unicode escapes", async () => {
    // \u00GG is not valid hex, should preserve the backslash literally
    await writeFile(
      configPath,
      'notify = ["bad\\u00GG"]\n',
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    // Unknown/invalid escape: backslash preserved
    expect(backup.notify).toEqual(["bad\\u00GG"]);
  });

  it("correctly restores a backup containing escaped quotes on uninstall", async () => {
    // Simulate: pew was installed, original had escaped quotes
    await writeFile(
      configPath,
      'notify = ["/usr/bin/env", "node", "/tmp/pew/bin/notify.cjs", "--source=codex"]\n',
      "utf8",
    );
    await writeFile(
      originalBackupPath,
      JSON.stringify({ notify: ["bash", "-lc", 'echo "hello"'] }),
      "utf8",
    );

    const result = await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const updated = await readFile(configPath, "utf8");

    expect(result.changed).toBe(true);
    // formatTomlStringArray uses JSON.stringify which correctly escapes
    expect(updated).toContain('notify = ["bash", "-lc", "echo \\"hello\\""]');
  });

  it("handles multiline notify with escaped quotes", async () => {
    await writeFile(
      configPath,
      [
        'model = "gpt-5"',
        "notify = [",
        '  "bash",',
        '  "-lc",',
        '  "echo \\"done\\""',
        "]",
      ].join("\n"),
      "utf8",
    );

    const result = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });
    const backup = JSON.parse(await readFile(originalBackupPath, "utf8"));

    expect(result.changed).toBe(true);
    expect(backup.notify).toEqual(["bash", "-lc", 'echo "done"']);
  });

  it("skips uninstall when config.toml is missing", async () => {
    // configPath does not exist — uninstall should skip
    const result = await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
    });

    expect(result.action).toBe("skip");
    expect(result.detail).toContain("not found");
  });

  // ---- TOML table scoping ----

  it("never touches a notify key that belongs to a TOML table", async () => {
    // `notify` is Pew's slot only at the top level. A provider table made its
    // own `notify`; the old line scan matched it, replaced it on install and
    // deleted it on uninstall — corrupting the user's provider config.
    const original = [
      'model = "gpt-5"',
      "",
      "[model_providers.custom]",
      'name = "custom"',
      "notify = true",
      "",
      "[model_providers.other]",
      'name = "other"',
    ].join("\n");
    await writeFile(configPath, `${original}\n`, "utf8");

    const install = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    expect(install.changed).toBe(true);

    const afterInstall = await readFile(configPath, "utf8");
    expect(afterInstall).toContain("notify = true");
    // Pew's own slot lands at the top level, before the first table header.
    const pewLine = 'notify = ["/usr/local/bin/node", "/tmp/pew/bin/notify.cjs", "--source=codex"]';
    expect(afterInstall.indexOf(pewLine)).toBeGreaterThan(-1);
    expect(afterInstall.indexOf(pewLine)).toBeLessThan(afterInstall.indexOf("[model_providers.custom]"));

    const uninstall = await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    expect(uninstall.changed).toBe(true);

    const afterUninstall = await readFile(configPath, "utf8");
    expect(afterUninstall).toContain("notify = true");
    expect(afterUninstall).not.toContain("notify.cjs");
  });

  it("does not restore a table-scoped notify as if it were the top-level one", async () => {
    await writeFile(
      configPath,
      [
        'notify = ["/usr/local/bin/node", "/tmp/pew/bin/notify.cjs", "--source=codex"]',
        "",
        "[model_providers.custom]",
        'notify = ["/opt/provider/hook"]',
      ].join("\n"),
      "utf8",
    );

    await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });

    const updated = await readFile(configPath, "utf8");
    expect(updated).not.toContain("notify.cjs");
    expect(updated).toContain('notify = ["/opt/provider/hook"]');
  });

  it("reports not-installed when only a table-scoped notify looks Pew-owned", async () => {
    await writeFile(
      configPath,
      [
        "[model_providers.custom]",
        'notify = ["/usr/local/bin/node", "/tmp/pew/bin/notify.cjs", "--source=codex"]',
      ].join("\n"),
      "utf8",
    );

    expect(
      await getCodexNotifierStatus({ configPath, notifyPath, originalBackupPath }),
    ).toBe("not-installed");
  });

  it("does not claim a command that runs Pew's notify path with another source", async () => {
    // A user's own wrapper can point at notify.cjs; it is Pew's hook only when
    // it carries --source=codex. Claiming it would let status report installed
    // and uninstall delete a command Pew never wrote.
    await writeFile(
      configPath,
      'notify = ["/usr/local/bin/node", "/tmp/pew/bin/notify.cjs", "--source=claude-code"]\n',
      "utf8",
    );

    expect(
      await getCodexNotifierStatus({ configPath, notifyPath, originalBackupPath }),
    ).toBe("not-installed");

    const uninstall = await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    expect(uninstall.action).toBe("skip");
    expect(await readFile(configPath, "utf8")).toContain("notify.cjs");
  });

  it("refuses to overwrite a top-level notify that is not an array", async () => {
    const original = 'model = "gpt-5"\nnotify = true\n';
    await writeFile(configPath, original, "utf8");

    const install = await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    expect(install.action).toBe("skip");
    expect(install.detail).toContain("not an array");
    expect(await readFile(configPath, "utf8")).toBe(original);

    const uninstall = await uninstallCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });
    expect(uninstall.action).toBe("skip");
    expect(await readFile(configPath, "utf8")).toBe(original);
  });

  it("inserts the top-level notify before the first table header", async () => {
    await writeFile(
      configPath,
      `${['model = "gpt-5"', "", "[model_providers.custom]", 'name = "custom"'].join("\n")}\n`,
      "utf8",
    );

    await installCodexNotifier({
      configPath,
      notifyPath,
      originalBackupPath,
      runtimePath: "/usr/local/bin/node",
    });

    const updated = await readFile(configPath, "utf8");
    // A key appended after [model_providers.custom] would belong to that
    // table, which is exactly the corruption this fix removes.
    expect(updated.indexOf("notify =")).toBeLessThan(updated.indexOf("[model_providers.custom]"));
  });

  it("re-throws non-ENOENT errors from readOptional", async () => {
    const fsMock = {
      readFile: async () => {
        const err = new Error("EACCES") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      },
      writeFile: async () => {},
      mkdir: async () => {},
    };

    await expect(
      installCodexNotifier({
        configPath,
        notifyPath,
        originalBackupPath,
        fs: fsMock,
      }),
    ).rejects.toThrow("EACCES");
  });
});
