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
});
