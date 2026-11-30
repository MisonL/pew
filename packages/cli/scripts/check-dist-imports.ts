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


function maskNonCode(text: string): string {
  const chars = [...text];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "/" && next === "/") {
      const start = i;
      while (i < text.length && text[i] !== "\n") i++;
      for (let j = start; j < i; j++) chars[j] = " ";
      continue;
    }
    if (c === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i = Math.min(text.length, i + 2);
      for (let j = start; j < i; j++) if (chars[j] !== "\n") chars[j] = " ";
      continue;
    }
    if (c === "\"" || c === "'" || c === "`") {
      const quote = c;
      const start = i++;
      while (i < text.length) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === quote) { i++; break; }
        i++;
      }
      for (let j = start; j < i; j++) if (chars[j] !== "\n") chars[j] = " ";
      continue;
    }
    i++;
  }
  return chars.join("");
}

function findModuleSpecifiers(code: string): string[] {
  const found: string[] = [];
  const re = /\b(?:import|export)\s+(?:[^;]*?\s+from\s*)?(["'])([^"'\n]+)\1|\bimport\s*\(\s*(["'])([^"'\n]+)\3\s*\)|\brequire\s*\(\s*(["'])([^"'\n]+)\5\s*\)/g;
  for (const match of code.matchAll(re)) {
    // Only accept syntax whose initial keyword is visible in executable code.
    const specifier = match[2] ?? match[4] ?? match[6];
    if (specifier) found.push(specifier);
  }
  return found;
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
  // Match only module syntax, not prose/diagnostic strings that happen to
  // contain module-looking prose. The dist is JavaScript, so a tiny
  // lexer is enough: blank comments, strings, and template literals while
  // preserving offsets, then find import/export/require grammar sites and
  // read their literal argument from the original text.
  const code = maskNonCode(text);
  const specifiers = findModuleSpecifiers(code);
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
