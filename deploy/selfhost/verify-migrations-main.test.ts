import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Covers main()'s orchestration: the double-run idempotency check, the schema
 * census assertions, the kv_cache presence guard and the revision shape
 * guard. The collaborators are mocked, so this needs no live rqlite; the
 * real-node run stays `verify-migrations.ts`'s documented job.
 */

const applyMigrations = vi.fn();
vi.mock("./migrate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./migrate")>()),
  applyMigrations: (...args: unknown[]) => applyMigrations(...args),
}));
vi.mock("./d1-adapter", () => ({ createD1Adapter: vi.fn() }));
vi.mock("./rqlite-client", () => ({ createRqliteDdlExecutor: vi.fn() }));
vi.mock("./basic-auth", () => ({ resolveEnvBasicAuth: () => undefined }));

const { main } = await import("./verify-migrations");

/** Rows the fake sqlite_master census answers, keyed by query shape. */
interface SchemaRows {
  tables: string[];
  counts: Record<string, number>;
  revision: string | null;
}

function fakeDb(rows: SchemaRows) {
  return {
    prepare(sql: string) {
      const stmt = {
        bind: (value?: unknown) => ({
          all: async () => {
            if (sql.includes("type = ?")) return { results: [{ n: rows.counts[String(value)] ?? 0 }] };
            return { results: [] };
          },
        }),
        all: async () => {
          if (sql.includes("FROM sqlite_master WHERE type = 'table'")) {
            return { results: rows.tables.map((name) => ({ name })) };
          }
          return { results: rows.revision === null ? [] : [{ revision: rows.revision }] };
        },
      };
      return stmt;
    },
  };
}

const HAPPY: SchemaRows = {
  tables: [...Array.from({ length: 24 }, (_, i) => `upstream_${i}`), "_migrations", "kv_cache", "leaderboard_revision_seq", "instance_setup", "password_resets", "rate_limit_hits"],
  counts: { index: 73, trigger: 21, view: 2 },
  revision: "a".repeat(32),
};

describe("verify-migrations main", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    applyMigrations.mockReset();
  });

  async function run(rows: SchemaRows, applied = [[{ name: "001" }], []]) {
    const { createD1Adapter } = await import("./d1-adapter");
    const { createRqliteDdlExecutor } = await import("./rqlite-client");
    vi.mocked(createD1Adapter).mockReturnValue(fakeDb(rows) as never);
    vi.mocked(createRqliteDdlExecutor).mockReturnValue({} as never);
    applyMigrations
      .mockResolvedValueOnce({ applied: applied[0], skipped: [] })
      .mockResolvedValueOnce({ applied: applied[1], skipped: Array.from({ length: 39 }, (_, i) => `0${i}`) });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await main();
    return log.mock.calls.flat().map(String).join("\n");
  }

  it("passes on the expected shape and reports the second run fully skipped", async () => {
    const logged = await run(HAPPY);
    expect(logged).toContain("idempotency ok: skipped 39");
    expect(logged).toContain("migration verification PASSED");
    // Two passes over the same directory: the second must apply nothing.
    expect(applyMigrations).toHaveBeenCalledTimes(2);
  });

  it("fails when the ledger reapplies a migration on the second pass", async () => {
    await expect(run(HAPPY, [[{ name: "001" }], [{ name: "001" }]])).rejects.toThrow(/ledger not idempotent/);
  });

  it("fails on a schema count mismatch and names each one", async () => {
    await expect(run({ ...HAPPY, counts: { index: 70, trigger: 21, view: 2 } })).rejects.toThrow(/indexes: got 70, expected 73/);
  });

  it("fails when the kv_cache table is missing and the census shifts with it", async () => {
    const rows = { ...HAPPY, tables: HAPPY.tables.filter((name) => name !== "kv_cache") };
    await expect(run(rows)).rejects.toThrow(/schema mismatch: .*planTables/);
  });

  it("still fails when a duplicate plan-table name hides the missing kv_cache", async () => {
    // The census can add up while kv_cache is gone (a plan table counted
    // twice keeps planTables at 6). The dedicated guard must catch that, or
    // worker-read's cache fails at runtime on a "verified" database.
    const rows = {
      ...HAPPY,
      tables: [...HAPPY.tables.filter((name) => name !== "kv_cache"), "rate_limit_hits"],
    };
    await expect(run(rows)).rejects.toThrow(/kv_cache table missing/);
  });

  it("fails when the leaderboard revision has the wrong shape", async () => {
    await expect(run({ ...HAPPY, revision: "XYZ" })).rejects.toThrow(/leaderboard revision malformed: XYZ/);
  });

  it("fails when the revision row is absent", async () => {
    await expect(run({ ...HAPPY, revision: null })).rejects.toThrow(/leaderboard revision malformed/);
  });

  it("reports a direct-run failure through console.error and exit 1", async () => {
    // The module-level .catch is what turns a thrown verification error into
    // the exit code the upgrade script checks; the import.meta.main guard
    // itself only fires for a real `bun verify-migrations.ts` invocation,
    // which vitest cannot simulate (import.meta.main is a real `false` for
    // imported modules on Node 26). The handler is exported for this test.
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { reportFailure } = await import("./verify-migrations");
    const error = new Error("no rqlite here");
    reportFailure(error);
    expect(errors).toHaveBeenCalledWith("migration verification FAILED:", error);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
