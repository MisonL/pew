import { describe, expect, it, vi } from "vitest";
import { applyMigrations } from "./migrate";

/**
 * The ledger INSERT race: two migrate processes run concurrently, the loser's
 * INSERT collides on _migrations' PRIMARY KEY. That must converge to
 * "already recorded" instead of aborting a run whose migration is applied.
 */

function fakeDb(ledgerError: unknown) {
  const executed: string[] = [];
  const db = {
    prepare(sql: string) {
      return {
        // The ledger read at the top of a run: nothing recorded yet.
        strong: async () => ({ results: [] }),
        bind() {
          return {
            run: async () => {
              executed.push(sql);
              if (sql.startsWith("INSERT INTO _migrations")) throw ledgerError;
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };
  return { db: db as never, executed };
}

const options = {
  dir: "/migrations",
  readDir: async () => ["001-init.sql"],
  readFile: async () => "CREATE TABLE IF NOT EXISTS t (a TEXT);",
};

describe("migrate ledger race", () => {
  it("treats a UNIQUE collision on the ledger row as already applied", async () => {
    const { db } = fakeDb(new Error("UNIQUE constraint failed: _migrations.id"));
    const ddl = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();
    const result = await applyMigrations({ db, ddlExecutor: ddl, log, ...options });
    expect(result.applied).toContain("001-init.sql");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("recorded concurrently by another migrate process: 001-init.sql"));
  });

  it("treats a non-Error UNIQUE throw the same way", async () => {
    const { db } = fakeDb("UNIQUE constraint failed: _migrations.id");
    const ddl = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();
    const result = await applyMigrations({ db, ddlExecutor: ddl, log, ...options });
    expect(result.applied).toContain("001-init.sql");
  });

  it("still aborts when the ledger write fails for another reason", async () => {
    const { db } = fakeDb(new Error("disk I/O error"));
    const ddl = vi.fn().mockResolvedValue(undefined);
    await expect(applyMigrations({ db, ddlExecutor: ddl, log: vi.fn(), ...options })).rejects.toThrow("disk I/O error");
  });

  it("tolerates a replayed seed INSERT that fails with a non-Error", async () => {
    // rqlite drivers can surface a UNIQUE hit as a plain string; the benign
    // replay check must read it through String() instead of assuming Error.
    const log = vi.fn();
    const db = {
      prepare(sql: string) {
        const run = async () => {
          if (/^INSERT INTO seed/i.test(sql)) throw "UNIQUE constraint failed: seed.id";
          return { meta: { changes: 1 } };
        };
        return {
          strong: async () => ({ results: [] }),
          run,
          bind: () => ({ run }),
        };
      },
    };
    const result = await applyMigrations({
      db: db as never,
      ddlExecutor: vi.fn().mockResolvedValue(undefined),
      log,
      dir: "/migrations",
      readDir: async () => ["001-seed.sql"],
      readFile: async () => "INSERT INTO seed VALUES (1);\nUPDATE other SET a = 1;",
    });
    expect(result.applied).toContain("001-seed.sql");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("tolerated replay"));
  });
});
