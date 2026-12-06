import { describe, it, expect, beforeAll } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// vitest runs ESM here, so __dirname is not defined.
const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/migrations"
);
const MIGRATION = join(MIGRATIONS_DIR, "030-deterministic-leaderboard-revision.sql");

describe("030-deterministic-leaderboard-revision.sql", () => {
  let sql: string;

  beforeAll(async () => {
    sql = await readFile(MIGRATION, "utf8");
  });

  it("adds a monotonic counter table", () => {
    expect(sql).toMatch(/CREATE TABLE[^;]*leaderboard_revision_seq/i);
  });

  it("replaces every upstream trigger that used randomblob", () => {
    const names = [
      "leaderboard_user_insert",
      "leaderboard_user_delete",
      "leaderboard_user_update",
      "leaderboard_team_insert",
      "leaderboard_team_delete",
      "leaderboard_team_update",
      "leaderboard_team_member_insert",
      "leaderboard_team_member_delete",
      "leaderboard_team_member_update",
      "leaderboard_org_member_insert",
      "leaderboard_org_member_delete",
      "leaderboard_org_member_update",
    ];
    for (const name of names) {
      expect(sql, `missing DROP for ${name}`).toMatch(
        new RegExp(`DROP TRIGGER IF EXISTS\\s+${name}\\b`, "i")
      );
      expect(sql, `missing CREATE for ${name}`).toMatch(
        new RegExp(`CREATE TRIGGER\\s+${name}\\b`, "i")
      );
    }
  });

  it("contains no non-deterministic functions in trigger bodies", () => {
    const bodies = sql.split(/CREATE TRIGGER/i).slice(1);
    expect(bodies.length).toBeGreaterThanOrEqual(12);
    for (const body of bodies) {
      expect(body).not.toMatch(/randomblob\s*\(/i);
      expect(body).not.toMatch(/datetime\s*\(\s*'now'/i);
    }
  });

  it("formats the revision as 32 lowercase hex digits", () => {
    expect(sql).toMatch(/printf\(\s*'%032x'/i);
  });
});

// rqlite applies each statement on every replica, so a trigger body that
// calls a non-deterministic function evaluates it independently per replica.
// 030 fixed that for the leaderboard triggers; this scan keeps every other
// migration honest too. Files where the divergence is accepted carry an
// exemption entry with the reason.
const TRIGGER_BODY_EXEMPT = new Map<string, string>([
  [
    "029-leaderboard-revision.sql",
    "upstream's original leaderboard triggers; 030 replaces every one of them with the deterministic counter revision in the same upgrade",
  ],
  [
    "034-device-revocations.sql",
    "device_records/device_revocations timestamps are display-only; no read compares or orders by them, so a ~1s cross-replica drift is accepted",
  ],
]);

describe("migration trigger determinism", () => {
  it("no migration trigger body uses randomblob or datetime('now')", async () => {
    const files = (await readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      if (TRIGGER_BODY_EXEMPT.has(file)) continue;
      const sql = await readFile(join(MIGRATIONS_DIR, file), "utf8");
      const bodies = sql.split(/CREATE TRIGGER/i).slice(1);
      for (const body of bodies) {
        expect(body, `${file}: trigger body uses randomblob`).not.toMatch(/randomblob\s*\(/i);
        expect(body, `${file}: trigger body uses datetime('now')`).not.toMatch(/datetime\s*\(\s*'now'/i);
      }
    }
  });
});
