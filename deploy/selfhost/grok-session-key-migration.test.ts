import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/migrations/035-grok-session-key-prefix.sql",
);

/** Minimal shape of session_records that the migration depends on. */
function fixture(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE session_records (
      user_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      source TEXT NOT NULL,
      snapshot_at TEXT,
      UNIQUE(user_id, session_key)
    );
  `);
  return db;
}

function run(db: DatabaseSync): void {
  db.exec(readFileSync(MIGRATION, "utf8"));
}

/** Statements in file order, comment lines removed. */
function statements(): string[] {
  return readFileSync(MIGRATION, "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

describe("035-grok-session-key-prefix", () => {
  it("renames a bare grok key when no prefixed row exists", () => {
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-03-01')");

    run(db);

    expect(db.prepare("SELECT session_key FROM session_records").all()).toEqual([
      { session_key: "grok:sid-1" },
    ]);
  });

  it("drops the bare row when its prefixed counterpart already exists", () => {
    // After the upgrade the prefixed row carries the later snapshot; keeping
    // both would list (and count) the same session twice.
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-03-01')");
    db.exec("INSERT INTO session_records VALUES ('u1', 'grok:sid-1', 'grok', '2026-04-01')");

    run(db);

    expect(
      db.prepare("SELECT session_key, snapshot_at FROM session_records").all(),
    ).toEqual([{ session_key: "grok:sid-1", snapshot_at: "2026-04-01" }]);
  });

  it("keeps the newer snapshot when a bare row is newer than its prefixed counterpart", () => {
    // Mixed-version rollout: an old CLI keeps writing bare keys after the
    // upgrade, so its bare row can be NEWER than the prefixed row an upgraded
    // CLI wrote moments earlier. Deleting it unconditionally lost that newer
    // snapshot for any session that never changes again.
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'grok:sid-1', 'grok', '2026-03-01')");
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-04-01')");

    run(db);

    expect(
      db.prepare("SELECT session_key, snapshot_at FROM session_records").all(),
    ).toEqual([{ session_key: "grok:sid-1", snapshot_at: "2026-04-01" }]);
  });

  it("leaves other sources' keys untouched", () => {
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'claude-code', '2026-03-01')");

    run(db);

    expect(db.prepare("SELECT session_key FROM session_records").all()).toEqual([
      { session_key: "sid-1" },
    ]);
  });

  it("is idempotent across repeated runs", () => {
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-03-01')");

    run(db);
    run(db);

    expect(db.prepare("SELECT session_key FROM session_records").all()).toEqual([
      { session_key: "grok:sid-1" },
    ]);
  });

  it("keeps another source's row that occupies the prefixed key", () => {
    // The prefixed key is UNIQUE(user_id, session_key) across sources. A row
    // from another source that happens to spell `grok:<sid>` must not be
    // deleted to make room — sources are isolated, and the Worker refuses to
    // mix them anyway.
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'grok:sid-1', 'claude-code', '2026-05-01')");
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-04-01')");

    run(db);

    expect(
      db.prepare("SELECT session_key, source, snapshot_at FROM session_records ORDER BY source").all(),
    ).toEqual([
      { session_key: "grok:sid-1", source: "claude-code", snapshot_at: "2026-05-01" },
      { session_key: "sid-1", source: "grok", snapshot_at: "2026-04-01" },
    ]);
  });

  it("keeps the newest snapshot when an old client writes during the migration", () => {
    // An old CLI can insert a bare row between the migration's statements.
    // The fold must not REPLACE the newer prefixed snapshot with that row.
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'grok:sid-1', 'grok', '2026-04-01')");
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-03-01')");
    const stmts = statements();
    // 1: drop a stale prefixed row; 2: drop bare rows already covered.
    db.exec(stmts[0]!);
    db.exec(stmts[1]!);
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-03-15')");
    for (const stmt of stmts.slice(2)) db.exec(stmt);

    expect(
      db.prepare("SELECT session_key, snapshot_at FROM session_records WHERE source = 'grok'").all(),
    ).toContainEqual({ session_key: "grok:sid-1", snapshot_at: "2026-04-01" });
  });
});

const REFOLD = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/migrations/038-grok-session-key-refold.sql",
);

function runRefold(db: DatabaseSync): void {
  db.exec(readFileSync(REFOLD, "utf8"));
}

describe("038-grok-session-key-refold", () => {
  it("folds the pair 035 strands when an old client writes during the upgrade", () => {
    // The exact end state of the 035 test above: the prefixed row is stale
    // and the newer bare row can no longer be renamed (035 already ran).
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'grok:sid-1', 'grok', '2026-04-01')");
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-05-01')");

    runRefold(db);

    expect(
      db.prepare("SELECT session_key, snapshot_at FROM session_records WHERE source = 'grok'").all(),
    ).toEqual([{ session_key: "grok:sid-1", snapshot_at: "2026-05-01" }]);
  });

  it("drops a stale bare row that an old client wrote after the upgrade", () => {
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'grok:sid-1', 'grok', '2026-05-01')");
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-04-01')");

    runRefold(db);

    expect(
      db.prepare("SELECT session_key, snapshot_at FROM session_records WHERE source = 'grok'").all(),
    ).toEqual([{ session_key: "grok:sid-1", snapshot_at: "2026-05-01" }]);
  });

  it("renames a bare row left behind when the prefixed key was briefly occupied", () => {
    // 035's statement 3 skipped the rename because another source sat on
    // the prefixed key; once that row moved on, the bare row must fold.
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-03-01')");

    runRefold(db);

    expect(
      db.prepare("SELECT session_key FROM session_records").all(),
    ).toEqual([{ session_key: "grok:sid-1" }]);
  });

  it("keeps another source's row that occupies the prefixed key", () => {
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'sid-1', 'grok', '2026-03-01')");
    db.exec("INSERT INTO session_records VALUES ('u1', 'grok:sid-1', 'claude-code', '2026-04-01')");

    runRefold(db);

    expect(
      db.prepare("SELECT session_key, source FROM session_records ORDER BY session_key").all(),
    ).toEqual([
      { session_key: "grok:sid-1", source: "claude-code" },
      { session_key: "sid-1", source: "grok" },
    ]);
  });

  it("is idempotent and a no-op on a folded database", () => {
    const db = fixture();
    db.exec("INSERT INTO session_records VALUES ('u1', 'grok:sid-1', 'grok', '2026-04-01')");

    runRefold(db);
    runRefold(db);

    expect(
      db.prepare("SELECT session_key, snapshot_at FROM session_records").all(),
    ).toEqual([{ session_key: "grok:sid-1", snapshot_at: "2026-04-01" }]);
  });
});
