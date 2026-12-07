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

/**
 * Fail the current command when it received an option it never declared.
 * Returns false (and sets the exit code) when the invocation must not run.
 */
export function enforceKnownOptions(
  command: Pick<CommandDef, "args" | "meta">,
  parsed: Readonly<Record<string, unknown>>,
): boolean {
  const unknown = unknownOptionKeys(command.args as Record<string, unknown> | undefined, parsed);
  if (unknown.length === 0) return true;

  const valid = Object.keys(command.args ?? {}).map(kebab);
  const name = commandName(command.meta);
  const named = unknown.map((key) => {
    const suggestion = closestMatch(key, valid);
    return suggestion === undefined ? `--${key}` : `--${key} (did you mean --${suggestion}?)`;
  });
  log.error(
    `Unknown option for '${name}': ${named.join(", ")}. ` +
      (valid.length > 0
        ? `Valid options: ${valid.map((option) => `--${option}`).join(", ")}.`
        : "This command takes no options."),
  );
  process.exitCode = 1;
  return false;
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
