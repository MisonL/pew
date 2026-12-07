/**
 * Strict argv validation for operator scripts.
 *
 * These scripts used to ignore tokens they did not understand:
 * `verify-migrations.ts --base-urll http://prod:4001` fell back to the
 * built-in default URL and silently verified the wrong instance, and a
 * positional URL (`verify-migrations.ts http://prod:4001`) was dropped the
 * same way. Only real invocations are checked — the guards in each script
 * run this ahead of main(), so `main()` stays importable by tests.
 */
export interface ArgvSpec {
  /** Flags that consume the following token as their value. */
  valueFlags: readonly string[];
  /** Flags that stand alone (a `=value` form is rejected). */
  booleanFlags?: readonly string[];
}

/**
 * Tokens the script does not understand: unknown flags, value flags with no
 * value, boolean flags given one, and stray positionals (a missing flag is
 * the likely cause). Empty result means the invocation is acceptable.
 */
export function unknownArgs(argv: readonly string[], spec: ArgvSpec): string[] {
  const value = new Set(spec.valueFlags);
  const boolean = new Set(spec.booleanFlags ?? []);
  const unknown: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (!token.startsWith("-")) {
      unknown.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq === -1 ? token : token.slice(0, eq);
    if (value.has(name)) {
      if (eq === -1) {
        if (i + 1 >= argv.length) unknown.push(name);
        else i += 1;
      }
      continue;
    }
    if (boolean.has(name) && eq === -1) continue;
    unknown.push(name);
  }
  return unknown;
}

/**
 * Direct-run guard for an operator script: returns false (and sets the exit
 * code) when argv carries tokens the script does not understand. Kept out of
 * the module-level `import.meta.main` guard so the rejection path stays
 * unit-testable — that guard only ever fires for a real direct run.
 */
export function rejectUnknownDirectArgs(
  script: string,
  argv: readonly string[],
  spec: ArgvSpec,
  usage: string,
): boolean {
  const unknown = unknownArgs(argv, spec);
  if (unknown.length === 0) return true;
  console.error(`${script}: unexpected argument(s): ${unknown.join(", ")}. ${usage}`);
  process.exitCode = 1;
  return false;
}
