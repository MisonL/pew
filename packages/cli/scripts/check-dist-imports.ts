/**
 * Pre-publish guard: the tarball must be installable.
 *
 * The published package declares only `@nocoo/base-cli` as a dependency;
 * `@pew/core` is a private workspace devDependency. A value import of it in
 * `src/` compiles into `dist/` as `import … from "@pew/core"` and npm
 * consumers hit ERR_MODULE_NOT_FOUND at startup. Source-level tests catch the
 * import (core-runtime-imports.test.ts), but they run against the worktree,
 * not against what `npm publish` would actually ship — this checks the built
 * output, which is what goes into the tarball.
 *
 * Every PACKAGE.json dependency is allowed (the consumer installs those); any
 * other bare specifier is a package private to this workspace (they are all
 * `private: true`) and ships nowhere.
 *
 * Run automatically by `prepublishOnly`, and by hand with
 * `bun scripts/check-dist-imports.ts` after `bun run build`.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

const DIST = join(import.meta.dir, "..", "dist");

/** Bare specifiers a Node builtin does not make resolvable for a consumer. */
const BUILTIN = /^(node:|fs$|fs\/promises$|path$|url$|os$|crypto$|util$|stream$|readline$|child_process$|http$|https$|assert$|events$|zlib$|string_decoder$|buffer$|process$|timers$|tty$|net$|dns$|module$|v8$|worker_threads$|perf_hooks$|querystring$)/;

function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) return parts.slice(0, 2).join("/");
  return parts[0] ?? specifier;
}

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => {
    throw new Error(`dist/ is missing — run \`bun run build\` in packages/cli first (${dir})`);
  });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith(".js")) yield full;
  }
}

const pkg = JSON.parse(await readFile(join(import.meta.dir, "..", "package.json"), "utf-8")) as {
  dependencies?: Record<string, string>;
};
const allowed = new Set(Object.keys(pkg.dependencies ?? {}));

const offenders: string[] = [];
for await (const file of walk(DIST)) {
  const text = await readFile(file, "utf-8");
  // Static `from "x"`, `import("x")` and `require("x")`.
  const specifiers = [
    ...text.matchAll(/\bfrom\s*["']([^"']+)["']/g),
    ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
    ...text.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g),
  ].map((m) => m[1] ?? "").filter((specifier) => specifier !== "");
  for (const specifier of specifiers) {
    if (specifier.startsWith(".") || specifier.startsWith("/") || BUILTIN.test(specifier)) continue;
    const name = packageNameOf(specifier);
    if (!allowed.has(name)) offenders.push(`${relative(DIST, file)} imports ${specifier} (not in dependencies)`);
  }
}

if (offenders.length > 0) {
  console.error("check-dist-imports: the built CLI imports packages it does not depend on.");
  for (const line of offenders) console.error(`  ${line}`);
  console.error("Import the value from the local mirror (utils/ingest-contract.ts, utils/session-time.ts) or declare the package in dependencies.");
  process.exit(1);
}
console.log("check-dist-imports: dist/ imports only declared dependencies and builtins.");
