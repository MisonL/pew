import type { CommandDef } from "@nocoo/base-cli";
import { log } from "../log.js";

/**
 * Strict option checking for the CLI.
 *
 * citty parses with mri and silently ignores options the command did not
 * declare: `pew sync --drp-revoked` ran the default drop-nothing behaviour
 * instead of the requested `--drop-revoked`, with no hint that the flag was
 * a typo. Every wrapped command therefore fails on the first unknown
 * option, names it, and lists what the command accepts.
 *
 * citty emits BOTH spellings of a declared option (`dropRevoked` and
 * `drop-revoked`), so a declared key is accepted in both forms; only keys
 * outside that set are unknown.
 */

/** Keys citty itself contributes, plus the bare `--` passthrough. */
const BUILTIN_ARG_KEYS = new Set(["_", "--", "help", "version"]);

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

/** Option keys present in `parsed` that the command never declared. */
export function unknownOptionKeys(
  declared: Readonly<Record<string, unknown>> | undefined,
  parsed: Readonly<Record<string, unknown>>,
): string[] {
  const known = new Set<string>();
  for (const key of Object.keys(declared ?? {})) {
    known.add(key);
    known.add(kebab(key));
  }
  return Object.keys(parsed).filter((key) => !BUILTIN_ARG_KEYS.has(key) && !known.has(key));
}

/** Flags that are valid at root scope: the global --dev plus citty's builtins. */
const ROOT_KNOWN_FLAGS = new Set(["--dev", "--help", "-h", "--version", "-v"]);

/**
 * Flags passed before a subcommand. citty gives the whole raw argv to the
 * root run, but only the subcommand parses the flags that follow its name:
 * `pew --bogus status` used to run `status` with the typo silently ignored.
 * The global `--dev` flag is honoured by isDevMode() on process.argv, so it
 * stays valid here; --help/-h/--version/-v are citty's own builtins. Tokens
 * after the first subcommand are left to that command's own check.
 *
 * Every other flag is rejected at root scope, including names that some
 * subcommand declares (`--host status`, `--code login`): citty cannot deliver
 * a pre-subcommand flag or its value to the subcommand, so allowing the name
 * would only downgrade "flag in the wrong position" from a loud unknown
 * command to a silent drop. (`--host URL login` already fails loudly today —
 * citty takes the URL as the first positional and reports an unknown command.)
 */
export function unknownRootArgs(rawArgs: readonly string[], subcommands: readonly string[]): string[] {
  const known = new Set(subcommands);
  const unknown: string[] = [];
  for (const token of rawArgs) {
    if (token === "--") break;
    if (known.has(token)) break;
    if (ROOT_KNOWN_FLAGS.has(token)) continue;
    if (!token.startsWith("-")) {
      // Not a subcommand and not a flag: citty will report the unknown
      // command itself; do not turn that into a duplicate option error.
      continue;
    }
    unknown.push(token.split("=", 1)[0] as string);
  }
  return unknown;
}

/**
 * Fail a root-level invocation that carries unknown flags, before any
 * command runs. Called from bin.ts ahead of runMain: the root run() is only
 * invoked after a subcommand finishes, which would let `pew --code login`
 * start the interactive browser flow before the typo is reported. Returns
 * false (and sets the exit code) when the invocation must not proceed.
 */
export function enforceRootArgs(rawArgs: readonly string[], subcommands: readonly string[]): boolean {
  const unknown = unknownRootArgs(rawArgs, subcommands);
  if (unknown.length === 0) return true;
  log.error(
    `Unknown option for 'pew': ${unknown.join(", ")}. Root-level flags before a command accept only --dev.`,
  );
  process.exitCode = 1;
  return false;
}

/** Levenshtein distance, small strings only. */
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = prev[0] as number;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const saved = prev[j] as number;
      prev[j] = Math.min(
        (prev[j] as number) + 1,
        (prev[j - 1] as number) + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = saved;
    }
  }
  return prev[b.length] as number;
}

function closestMatch(candidate: string, options: string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const option of options) {
    const distance = editDistance(kebab(candidate), option);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = option;
    }
  }
  return bestDistance <= 2 ? best : undefined;
}

/** citty's meta may be a promise/factory; the CLI always passes an object. */
function commandName(meta: unknown): string {
  if (typeof meta === "object" && meta !== null && "name" in meta) {
    const name = (meta as { name?: unknown }).name;
    if (typeof name === "string" && name.length > 0) return name;
  }
  return "command";
}

/** Positional arguments a command declares; citty consumes the leading slots. */
function positionalSlots(command: Pick<CommandDef, "args">): number {
  return Object.values((command.args ?? {}) as Record<string, { type?: string }>).filter(
    (def) => def?.type === "positional",
  ).length;
}

/**
 * Bare tokens the command has no slot for. No pew subcommand declares
 * positional arguments, and citty silently drops the leftovers: `pew reset
 * extra` cleared state, and `pew sync --upload false` reached the run as
 * upload=true with "false" parked here — a boolean flag does not swallow a
 * separate value, so the request was the opposite of what the command did.
 */
export function strayPositionals(
  command: Pick<CommandDef, "args">,
  parsed: Readonly<Record<string, unknown>>,
): string[] {
  const raw = parsed._;
  if (!Array.isArray(raw)) return [];
  const tokens = raw.filter((token): token is string => typeof token === "string");
  return tokens.slice(positionalSlots(command));
}

/**
 * Fails the current command when it received an option it never declared
 * or a bare token it has no positional slot for.
 * Returns false (and sets the exit code) when the invocation must not run.
 */
export function enforceKnownOptions(
  command: Pick<CommandDef, "args" | "meta">,
  parsed: Readonly<Record<string, unknown>>,
): boolean {
  const unknown = unknownOptionKeys(command.args as Record<string, unknown> | undefined, parsed);
  const stray = strayPositionals(command, parsed);
  if (unknown.length === 0 && stray.length === 0) return true;

  const valid = Object.keys(command.args ?? {}).map(kebab);
  const name = commandName(command.meta);
  const sentences: string[] = [];
  if (unknown.length > 0) {
    const named = unknown.map((key) => {
      const suggestion = closestMatch(key, valid);
      return suggestion === undefined ? `--${key}` : `--${key} (did you mean --${suggestion}?)`;
    });
    sentences.push(`Unknown option for '${name}': ${named.join(", ")}.`);
  }
  if (stray.length > 0) {
    const quoted = stray.map((token) => JSON.stringify(token)).join(", ");
    sentences.push(`Unexpected argument for '${name}': ${quoted}. This command takes no positional arguments${booleanValueHint(command, parsed, stray)}.`);
  }
  if (unknown.length > 0) {
    sentences.push(
      valid.length > 0
        ? `Valid options: ${valid.map((option) => `--${option}`).join(", ")}.`
        : "This command takes no options.",
    );
  }
  log.error(sentences.join(" "));
  process.exitCode = 1;
  return false;
}

/**
 * When the stray token reads like the value of a boolean flag (`--upload
 * false`), say where it belongs. Prefers the boolean actually set true in
 * this invocation — the one the user was most likely extending.
 */
function booleanValueHint(
  command: Pick<CommandDef, "args">,
  parsed: Readonly<Record<string, unknown>>,
  stray: readonly string[],
): string {
  if (!stray.some((token) => token === "true" || token === "false")) return "";
  const booleans = Object.entries((command.args ?? {}) as Record<string, { type?: string }>).filter(
    ([, def]) => def?.type === "boolean",
  );
  if (booleans.length === 0) return "";
  const active = booleans.find(([key]) => parsed[key] === true || parsed[kebab(key)] === true);
  const flag = kebab((active ?? booleans[0])[0]);
  return ` — a boolean flag's value goes inline (--${flag}=false) or negated (--no-${flag}), not as a separate token`;
}

/**
 * Wrap a command tree so every run checks its options first. citty calls a
 * parent's run after a subcommand finishes, so the check has to live on each
 * command's own run, not on the root. The root's run is left untouched for
 * the same reason: its context carries the SUBCOMMAND's options, and
 * checking them against the root (which declares none) would reject every
 * valid invocation twice.
 */
export function withStrictOptions(command: CommandDef): CommandDef {
  const wrapSubtree = (cmd: CommandDef): CommandDef => {
    const subCommands = cmd.subCommands
      ? Object.fromEntries(
          Object.entries(cmd.subCommands).map(([key, sub]) => [key, wrapCommand(sub as CommandDef)]),
        )
      : undefined;
    return {
      ...cmd,
      ...(subCommands ? { subCommands } : {}),
    };
  };

  const wrapCommand = (cmd: CommandDef): CommandDef => {
    const run = cmd.run;
    return {
      ...wrapSubtree(cmd),
      ...(run
        ? {
            run: (context: Parameters<NonNullable<typeof run>>[0]) => {
              if (!enforceKnownOptions(cmd, context.args as Record<string, unknown>)) return undefined;
              return run(context);
            },
          }
        : {}),
    };
  };

  return wrapSubtree(command);
}
