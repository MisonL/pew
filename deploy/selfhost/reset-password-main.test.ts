import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Covers main()'s argument/env handling and its exit paths. The DB adapter is
 * mocked; hashing/parsing/reset semantics are pinned by reset-password.test.ts.
 */

vi.mock("./d1-adapter", () => ({ createD1Adapter: vi.fn() }));
vi.mock("./basic-auth", () => ({ resolveEnvBasicAuth: () => undefined }));

const { main } = await import("./reset-password");

class ExitSignal extends Error {
  constructor(readonly code: number | undefined) {
    super(`exit ${code}`);
  }
}

describe("reset-password main", () => {
  const savedArgv = process.argv;
  const savedEnv = process.env.RQLITE_RESET_PW;
  afterEach(() => {
    process.argv = savedArgv;
    if (savedEnv === undefined) delete process.env.RQLITE_RESET_PW;
    else process.env.RQLITE_RESET_PW = savedEnv;
    vi.restoreAllMocks();
  });

  async function run(argv: string[]) {
    process.argv = ["bun", "reset-password.ts", ...argv];
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitSignal(code);
    }) as never);
    // A second run() in the same test reuses these spies; without clearing,
    // the first run's calls leak into the second run's assertions.
    errors.mockClear();
    logs.mockClear();
    exit.mockClear();
    let thrown: unknown;
    try {
      await main();
    } catch (error) {
      thrown = error;
    }
    return {
      thrown,
      exitCalls: exit.mock.calls.map((c) => c[0]),
      errText: errors.mock.calls.flat().map(String).join("\n"),
      logText: logs.mock.calls.flat().map(String).join("\n"),
    };
  }

  /** Records every statement main sends through the adapter. */
  function recordingDb(user: { id: string } | null) {
    const seen: Array<{ sql: string; values: unknown[] }> = [];
    const db = {
      prepare(sql: string) {
        return {
          bind(...values: unknown[]) {
            seen.push({ sql, values });
            return {
              first: async () => (sql.includes("SELECT id FROM users") ? user : null),
              run: async () => ({ meta: { changes: 1 } }),
            };
          },
        };
      },
    };
    return { db, seen };
  }

  async function useDb(user: { id: string } | null) {
    const recording = recordingDb(user);
    vi.mocked((await import("./d1-adapter")).createD1Adapter).mockReturnValue(recording.db as never);
    return recording.seen;
  }

  it("prints usage and exits 1 when the email is missing", async () => {
    const r = await run([]);
    expect(r.thrown).toBeInstanceOf(ExitSignal);
    expect(r.exitCalls).toEqual([1]);
    expect(r.errText).toContain("usage: reset-password.ts --email <email>");
  });

  it("prints usage and exits 1 when no password channel is provided", async () => {
    delete process.env.RQLITE_RESET_PW;
    const r = await run(["--email", "a@b.c"]);
    expect(r.exitCalls).toEqual([1]);
    expect(r.errText).toContain("usage: reset-password.ts");
  });

  it("rejects a password shorter than 8 characters", async () => {
    await useDb({ id: "u1" });
    process.env.RQLITE_RESET_PW = "1234567"; // exactly one short of the bound
    const rejected = await run(["--email", "a@b.c"]);
    expect(rejected.exitCalls).toEqual([1]);
    expect(rejected.errText).toContain("password must be at least 8 characters");

    process.env.RQLITE_RESET_PW = "12345678"; // exactly at the bound
    const accepted = await run(["--email", "a@b.c"]);
    expect(accepted.exitCalls).toEqual([]);
    expect(accepted.thrown).toBeUndefined();
  });

  it("exits 1 when the email matches no user", async () => {
    process.env.RQLITE_RESET_PW = "long-enough-password";
    await useDb(null);
    const r = await run(["--email", "Admin@Corp.Local"]);
    expect(r.exitCalls).toEqual([1]);
    expect(r.errText).toContain("no user with email Admin@Corp.Local");
  });

  it("reports a direct-run failure through console.error and exit 1", async () => {
    // The module-level .catch turns a thrown failure into the operator's exit
    // code; the import.meta.main guard only fires for a real direct run, so
    // the handler itself is exported and tested here.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const { reportFailure } = await import("./reset-password");
    const error = new Error("rqlite down");
    reportFailure(error);
    expect(errors).toHaveBeenCalledWith("reset-password failed:", error);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("resets the password for a trimmed, lowercased email match", async () => {
    process.env.RQLITE_RESET_PW = "long-enough-password";
    const seen = await useDb({ id: "u1" });
    const r = await run(["--email", "  Admin@Corp.Local "]);
    expect(r.thrown).toBeUndefined();
    const lookup = seen.find((entry) => entry.sql.includes("SELECT id FROM users"));
    expect(lookup?.values).toEqual(["admin@corp.local"]);
    // The reset burns codes and tokens, then rewrites the credential.
    expect(seen.some((entry) => entry.sql.includes("UPDATE auth_codes"))).toBe(true);
    expect(seen.some((entry) => entry.sql.includes("UPDATE password_resets"))).toBe(true);
    expect(seen.some((entry) => entry.sql.includes("UPDATE users"))).toBe(true);
    expect(r.logText).toContain("password updated for");
    expect(r.logText).toContain("run `pew login` again");
  });
});
