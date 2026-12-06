/**
 * Detection for conditionally-disabled tests, shared by the CLI gate
 * (scripts/check-conditional-test-skips.ts) and its unit tests.
 *
 * Covers the shapes oxc-parser hands us: `it.skipIf(...)`, the `.each` form,
 * computed members (`it["skipIf"]`) and aliased imports
 * (`import { it as t } from "vitest"; t.skipIf(...)`). The gate exists because
 * biome's noSkippedTests/noFocusedTests pass these clean.
 */
import { parseSync } from "oxc-parser";

// The test-defining roots whose conditional modifiers we care about.
const TEST_ROOTS = new Set(["it", "test", "describe", "suite", "context"]);
// Modifiers that make a test's execution depend on the environment.
const CONDITIONAL_MODIFIERS = new Set(["skipIf", "runIf"]);

export interface Violation {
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
  name?: string;
  value?: unknown;
  object?: OxcNode;
  property?: OxcNode;
  computed?: boolean;
  callee?: OxcNode;
  source?: { value?: string };
  specifiers?: OxcNode[];
  imported?: OxcNode;
  local?: OxcNode;
  [key: string]: unknown;
}

/**
 * Local names bound to a test root: `import { it as t } from ...`, a
 * namespace import of vitest (`import * as vt from "vitest"`, with
 * `vt.<root>` then recognised by the chain walker), and a variable alias
 * (`const t = it`, `const t = vt.it`). Other modules' namespace imports are
 * not test namespaces — `import * as utils from "./utils"` followed by
 * `utils.test.skipIf(...)` is not a vitest call.
 */
function collectLocalRoots(
  node: OxcNode | null | undefined,
  roots: Set<string>,
  namespaces: Set<string>,
  modifiers: Set<string>,
): void {
  if (!node || typeof node !== "object") return;
  if (node.type === "ImportDeclaration" && Array.isArray(node.specifiers)) {
    const fromVitest = node.source?.value === "vitest" || node.source?.value === "bun:test";
    for (const spec of node.specifiers) {
      if (spec?.type === "ImportNamespaceSpecifier") {
        const local = spec.local?.name;
        if (local && fromVitest) namespaces.add(local);
        continue;
      }
      if (spec?.type !== "ImportSpecifier") continue;
      const imported = spec.imported?.name ?? (typeof spec.imported?.value === "string" ? spec.imported.value : undefined);
      const local = spec.local?.name;
      if (imported && local && TEST_ROOTS.has(imported)) roots.add(local);
    }
  }
  if (node.type === "VariableDeclarator") {
    const local = (node.id as OxcNode | undefined)?.name;
    const init = node.init as OxcNode | undefined;
    if (local && init?.type === "Identifier" && roots.has(init.name ?? "")) roots.add(local);
    // `const t = vt.it` — a member alias of a namespace's test root, which
    // the chain walker used to stop at.
    if (local && init?.type === "MemberExpression") {
      const name = propertyName(init);
      if (name && TEST_ROOTS.has(name) && init.object?.type === "Identifier" &&
          namespaces.has(init.object.name ?? "")) {
        roots.add(local);
      }
    }
    // `const { skipIf } = it` / `const { runIf: run } = vt.test` — the
    // destructured modifier is called bare (`skipIf(cond)(...)`), a legal
    // vitest shape that Biome's noSkippedTests does not cover either.
    const pattern = node.id as OxcNode | undefined;
    if (pattern?.type === "ObjectPattern" && Array.isArray(pattern.properties) && init) {
      const sourceIsRoot =
        (init.type === "Identifier" && roots.has(init.name ?? "")) ||
        (init.type === "MemberExpression" &&
          TEST_ROOTS.has(propertyName(init) ?? "") &&
          init.object?.type === "Identifier" &&
          namespaces.has(init.object.name ?? ""));
      if (sourceIsRoot) {
        for (const prop of pattern.properties) {
          if (prop?.type !== "Property") continue;
          const key = prop.key as OxcNode | undefined;
          const keyName =
            key?.type === "Identifier" ? key.name :
            key?.type === "Literal" && typeof key.value === "string" ? key.value :
            null;
          const value = prop.value as OxcNode | undefined;
          const boundName =
            value?.type === "Identifier" ? value.name :
            value?.type === "AssignmentPattern" ? (value.left as OxcNode | undefined)?.name :
            null;
          if (keyName && boundName && CONDITIONAL_MODIFIERS.has(keyName)) modifiers.add(boundName);
        }
      }
    }
  }
  for (const key in node) {
    if (key === "loc" || key === "start" || key === "end" || key === "type") continue;
    const value = (node as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) collectLocalRoots(item as OxcNode, roots, namespaces, modifiers);
    } else if (value && typeof value === "object" && "type" in (value as object)) {
      collectLocalRoots(value as OxcNode, roots, namespaces, modifiers);
    }
  }
}

/** True when `node` is a member chain rooted at a test-defining identifier. */
function isTestRootedChain(node: OxcNode | undefined, roots: Set<string>, namespaces: Set<string>): boolean {
  let cur = node;
  while (cur) {
    if (
      cur.type === "ParenthesizedExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "ChainExpression"
    ) {
      cur = (cur as { expression?: OxcNode }).expression;
      continue;
    }
    if (cur.type === "Identifier") return roots.has(cur.name ?? "");
    if (cur.type === "MemberExpression") {
      // `vt.it.skipIf` — a namespace import's member chain only counts when
      // the member it hangs off is itself a test root (`vt.it`, not `vt.x`).
      const name = propertyName(cur);
      const object = cur.object;
      if (name && TEST_ROOTS.has(name) && object?.type === "Identifier" &&
          namespaces.has(object.name ?? "")) {
        return true;
      }
      cur = cur.object;
      continue;
    }
    // `it.each([...]).skipIf(...)` — the modifier's object is the `it.each`
    // call; descend through it so the each-form is not a blind spot.
    if (cur.type === "CallExpression") {
      cur = cur.callee;
      continue;
    }
    return false;
  }
  return false;
}

/** The property name of a member expression, literal or computed-literal. */
function propertyName(node: OxcNode): string | null {
  const prop = node.property;
  if (!prop) return null;
  if (prop.type === "Identifier") return prop.name ?? null;
  if (prop.type === "StringLiteral" && typeof prop.value === "string") return prop.value;
  if (prop.type === "Literal" && typeof prop.value === "string") return prop.value;
  return null;
}

/** Returns the flagged modifier name when `node` is `it.skipIf`-shaped. */
function conditionalModifier(
  node: OxcNode | undefined,
  roots: Set<string>,
  namespaces: Set<string>,
  modifiers: Set<string>,
): string | null {
  // A destructured modifier called bare: `skipIf(cond)("x", ...)`.
  if (node?.type === "Identifier") {
    const name = node.name ?? "";
    return modifiers.has(name) ? name : null;
  }
  if (node?.type !== "MemberExpression") return null;
  const name = propertyName(node);
  if (name === null || !CONDITIONAL_MODIFIERS.has(name)) return null;
  if (!isTestRootedChain(node.object, roots, namespaces)) return null;
  return name;
}

// oxc-parser does not always attach `loc` to every node, so derive the
// position from the byte offset rather than trusting `node.loc`.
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
  src: string,
  roots: Set<string>,
  namespaces: Set<string>,
  modifiers: Set<string>,
  out: Violation[],
): void {
  if (!node || typeof node !== "object") return;
  if (node.type === "CallExpression") {
    const modifier = conditionalModifier(node.callee, roots, namespaces, modifiers);
    if (modifier) {
      const startPos = node.start ?? 0;
      const line = node.loc?.start.line ?? posToLine(src, startPos);
      const col = node.loc?.start.column ?? posToCol(src, startPos);
      const endPos = node.end ?? startPos;
      out.push({
        line,
        col: col + 1,
        snippet: (src.slice(startPos, endPos).split("\n")[0] ?? "").trim(),
      });
    }
  }
  for (const key in node) {
    if (key === "loc" || key === "start" || key === "end" || key === "type") continue;
    const value = (node as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) collect(item as OxcNode, src, roots, namespaces, modifiers, out);
    } else if (value && typeof value === "object" && "type" in (value as object)) {
      collect(value as OxcNode, src, roots, namespaces, modifiers, out);
    }
  }
}

/** Scan one file's source; throws when the source does not parse. */
export function scanSource(filePath: string, src: string): Violation[] {
  const r = parseSync(filePath, src);
  if (r.errors.length > 0) {
    throw new Error(r.errors.map((e) => e.message).join("; "));
  }
  const roots = new Set(TEST_ROOTS);
  const namespaces = new Set<string>();
  const modifiers = new Set<string>();
  // Two passes so a variable alias of an alias (`const t2 = t`) resolves.
  collectLocalRoots(r.program as unknown as OxcNode, roots, namespaces, modifiers);
  collectLocalRoots(r.program as unknown as OxcNode, roots, namespaces, modifiers);
  const out: Violation[] = [];
  collect(r.program as unknown as OxcNode, src, roots, namespaces, modifiers, out);
  return out.sort((a, b) => a.line - b.line || a.col - b.col);
}
