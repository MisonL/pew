#!/usr/bin/env bun
/**
 * Static guard against dynamic `delete obj[computed]`.
 *
 * Rationale: `delete obj[key]` hides property removal from the type
 * system and defeats optimizer inlining. tseslint's `no-dynamic-delete`
 * (strict tier) blocks `delete obj[computed]` but permits
 * `delete obj.staticName` and `delete obj["static-literal"]`.
 *
 * Uses `oxc-parser` (Rust-native, ESTree AST) rather than the
 * `typescript` compiler API. Reason: TypeScript 7 (native / preview)
 * has "not ready" status for its consumer API and no longer exposes
 * a standalone `createSourceFile` / `forEachChild`. oxc gives us a
 * stable single-file parse that works regardless of what typescript
 * version tsc itself is at.
 *
 * biome 2.5 has no equivalent — `noDelete` is a blanket ban and
 * would fire on legitimate `Record<string, unknown>` deletes. This
 * script + that gap is the smallest wedge to reach strict parity.
 *
 * Extend ALLOWED_SITES with justified sites (each entry requires a reason).
 * Keys are `${repoRelPath}:${1-indexed-line}` — per-line, NOT per-file, so
 * new dynamic deletes in the same file still trigger.
 */

import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";

import { walkSourceFiles } from "./lib/source-walk";

// Bun provides import.meta.dir; vitest's module runner does not, and the
// unit tests import scanSource from here.
const HERE = (import.meta as { dir?: string }).dir ?? dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..");

// Whole-repo scan; the linter that used to run this gate (eslint strict)
// ran against everything, so we mirror that scope. Sub-tree excludes are
// applied inside walk().
//
// pre-commit runs this gate with cwd set to a temp snapshot of the Git
// index (see .husky/pre-commit), so `import.meta.dir/..` is that snapshot.
const ROOTS = [REPO_ROOT];

// Whitelist: `${repoRelPath}:${line}` → reason. Line is 1-indexed and
// points at the `delete` statement itself. Per-line, so a new violation in
// the same file will NOT be silently allowed.
const ALLOWED_SITES: Record<string, string> = {
  "deploy/selfhost/basic-auth.test.ts:60":
    "test env restore: dynamic key from const KEYS list, moved here from reset-password.test.ts with the resolver under test",
};

interface Violation {
  path: string;
  line: number;
  col: number;
  snippet: string;
}

interface Loc {
  line: number;
  column: number;
}

interface OxcNode {
  type: string;
  start?: number;
  end?: number;
  loc?: { start: Loc; end: Loc };
  operator?: string;
  argument?: OxcNode;
  expression?: OxcNode;
  object?: OxcNode;
  property?: OxcNode;
  computed?: boolean;
  name?: string;
  callee?: OxcNode;
  arguments?: OxcNode[];
  [key: string]: unknown;
}

function isDynamicComputedTail(expr: OxcNode | undefined): boolean {
  if (!expr) return false;
  let cur = expr;
  while (
    cur.type === "ParenthesizedExpression" ||
    cur.type === "TSNonNullExpression" ||
    cur.type === "ChainExpression" ||
    // `delete (obj[key] as unknown)` — tsc rejects the unary form under
    // --strict, but scripts/ has no tsc lane, so see through the assertion
    // rather than trusting a check that does not run here.
    cur.type === "TSAsExpression" ||
    cur.type === "TSSatisfiesExpression"
  ) {
    cur = cur.expression as OxcNode;
  }
  if (cur.type !== "MemberExpression") return false;
  if (!cur.computed) return false;
  const prop = cur.property;
  if (!prop) return false;
  if (prop.type === "Literal") return false;
  if (prop.type === "TemplateLiteral") {
    const q = prop as unknown as { expressions: unknown[] };
    if (Array.isArray(q.expressions) && q.expressions.length === 0) return false;
  }
  return true;
}

/** Strip wrappers that do not change what the callee is. */
function unwrapCallee(node: OxcNode | undefined): OxcNode | undefined {
  let cur = node;
  while (
    cur &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "ChainExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSInstantiationExpression")
  ) {
    cur = cur.expression as OxcNode | undefined;
  }
  return cur;
}

/** The static name `Reflect.deleteProperty` may be spelled with. */
function memberNameOf(node: OxcNode | undefined): string | null {
  if (!node) return null;
  if (node.type === "Identifier") return node.name ?? null;
  // `Reflect["deleteProperty"]` is legal TypeScript and Biome-invisible.
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "StringLiteral" && typeof node.value === "string") return node.value;
  return null;
}

// The key argument of Reflect.deleteProperty: a static literal is equivalent
// to `delete obj.staticName`; anything computed at runtime is the same dynamic
// delete the unary form is banned for.
function isDynamicKeyArgument(arg: OxcNode | undefined): boolean {
  if (!arg) return true;
  if (arg.type === "Literal") return false;
  if (arg.type === "TemplateLiteral") {
    const q = arg as unknown as { expressions: unknown[] };
    if (Array.isArray(q.expressions) && q.expressions.length === 0) return false;
  }
  return true;
}

function report(node: OxcNode, path: string, src: string, out: Violation[]): void {
  const startPos = node.start ?? 0;
  const line = node.loc?.start.line ?? posToLine(src, startPos);
  const col = node.loc?.start.column ?? posToCol(src, startPos);
  const endPos = node.end ?? startPos;
  const site = `${path}:${line}`;
  if (site in ALLOWED_SITES) return;
  out.push({
    path,
    line,
    col: col + 1,
    snippet: (src.slice(startPos, endPos).split("\n")[0] ?? "").trim(),
  });
}

function posToLine(src: string, pos: number): number {
  let line = 1;
  for (let i = 0; i < pos && i < src.length; i++) {
    if (src.charCodeAt(i) === 10) line++;
  }
  return line;
}

function posToCol(src: string, pos: number): number {
  let col = 0;
  for (let i = pos - 1; i >= 0; i--) {
    if (src.charCodeAt(i) === 10) break;
    col++;
  }
  return col;
}

function collect(
  node: OxcNode | null | undefined,
  path: string,
  src: string,
  out: Violation[],
): void {
  if (!node || typeof node !== "object") return;
  if (node.type === "UnaryExpression" && node.operator === "delete") {
    if (isDynamicComputedTail(node.argument)) {
      report(node, path, src, out);
    }
  }
  // Reflect.deleteProperty(obj, key) is the standard equivalent of a dynamic
  // delete and must not slip past the gate — including the parenthesized
  // callee and the computed-literal property spelling, both of which are
  // legal TypeScript that Biome does not look at.
  if (node.type === "CallExpression") {
    const callee = unwrapCallee(node.callee as OxcNode | undefined);
    if (
      callee?.type === "MemberExpression" &&
      callee.object?.type === "Identifier" &&
      callee.object.name === "Reflect" &&
      memberNameOf(callee.property) === "deleteProperty" &&
      Array.isArray(node.arguments) &&
      node.arguments.length >= 2 &&
      isDynamicKeyArgument(node.arguments[1])
    ) {
      report(node, path, src, out);
    }
  }
  for (const key in node) {
    if (key === "loc" || key === "start" || key === "end" || key === "type") continue;
    const value = (node as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) collect(item as OxcNode, path, src, out);
    } else if (value && typeof value === "object" && "type" in (value as object)) {
      collect(value as OxcNode, path, src, out);
    }
  }
}

/** Scan one file's source; throws when the source does not parse. */
export function scanSource(filePath: string, src: string): Violation[] {
  const r = parseSync(filePath, src);
  if (r.errors.length > 0) {
    throw new Error(r.errors.map((e) => e.message).join("; "));
  }
  const out: Violation[] = [];
  collect(r.program as unknown as OxcNode, filePath, src, out);
  return out.sort((a, b) => a.line - b.line || a.col - b.col);
}

async function main(): Promise<void> {
  const violations: Violation[] = [];
  let scannedCount = 0;

  for await (const full of walkSourceFiles(REPO_ROOT, { match: /\.(tsx|ts|mts|cts)$/ })) {
    scannedCount++;
    const src = readFileSync(full, "utf-8");
    const repoRel = relative(REPO_ROOT, full);
    try {
      violations.push(...scanSource(repoRel, src));
    } catch (e) {
      console.error(`✗ parse error ${repoRel}: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
  }

  if (scannedCount === 0) {
    console.error(
      `FATAL: scanned 0 files under ${ROOTS.join(", ")} — misconfigured?`,
    );
    process.exit(1);
  }

  if (violations.length === 0) {
    console.log(
      `✓ no dynamic delete found (${scannedCount} files scanned, ${Object.keys(ALLOWED_SITES).length} whitelisted)`,
    );
    process.exit(0);
  }

  console.error(
    `✗ dynamic delete forbidden (${violations.length} site${violations.length === 1 ? "" : "s"}):\n`,
  );
  for (const v of violations) {
    console.error(`  ${v.path}:${v.line}:${v.col}`);
    console.error(`    ${v.snippet}`);
  }
  console.error(
    "\n  Use a static property name, or refactor to a Map/Record helper.",
  );
  console.error(
    "  If truly necessary, add a `" + "$" + "{repoRelPath}:$" + "{line}` entry to ALLOWED_SITES with a reason.",
  );
  process.exit(1);
}

if (import.meta.main) void main();
