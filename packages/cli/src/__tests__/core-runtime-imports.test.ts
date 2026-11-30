import { describe, expect, it } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The published CLI must never load `@pew/core` at runtime.
 *
 * `@pew/core` is a private package declared as a `devDependency: workspace:*`
 * of `@pew/cli`. tsc erases `import type` entirely, but a VALUE import is
 * emitted into dist and resolved by ESM at startup — npm consumers do not have
 * `@pew/core` installed, so `pew --help` dies with ERR_MODULE_NOT_FOUND. The
 * WorkBuddy parsers shipped exactly such an import in round 63/64; this test
 * pins the rule for the whole source tree so a new value import cannot reach
 * a release unnoticed.
 */

const SRC_ROOT = join(__dirname, "..");

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      files.push(...(await collectTsFiles(join(dir, entry.name))));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(join(dir, entry.name));
    }
  }
  return files;
}

describe("@pew/core runtime imports", () => {
  it("never imports @pew/core as a value anywhere in packages/cli/src", async () => {
    const files = await collectTsFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(50);
    const offenders: string[] = [];
    for (const file of files) {
      const text = await readFile(file, "utf-8");
      // Strip block/line comments so a commented-out example cannot trip it.
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      for (const match of stripped.matchAll(/import\s+(?!type\b)[^;]*?\bfrom\s+"@pew\/core"/g)) {
        offenders.push(`${file}: ${match[0].split("\n")[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
