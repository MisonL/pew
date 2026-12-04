import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/migrations/036-canonicalize-session-timestamps.sql",
);
const RENORMALIZE = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/migrations/037-canonicalize-session-timestamps-millis.sql",
);

function fixture(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE session_records (
      user_id TEXT NOT NULL,
      session_key TEXT NOT NULL,
      started_at TEXT NOT NULL,
      last_message_at TEXT NOT NULL,
      UNIQUE(user_id, session_key)
    );
  `);
  return db;
}

function run(db: DatabaseSync): void {
  db.exec(readFileSync(MIGRATION, "utf8"));
}

function runRenormalize(db: DatabaseSync): void {
  db.exec(readFileSync(RENORMALIZE, "utf8"));
}

describe("036-canonicalize-session-timestamps", () => {
  it("rewrites an offset timestamp to the same instant in canonical UTC", () => {
    // 2026-03-15T07:30+08:00 is 2026-03-14T23:30Z — the previous day.
    const db = fixture();
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k1', '2026-03-15T07:30:00+08:00', '2026-03-15T08:00:00+08:00')`);

    run(db);

    // The app's canonical form is Date#toISOString (milliseconds); the
    // migration must emit the same shape, or same-second rows sort
    // inconsistently against newly ingested ones ("...00Z" > "...00.500Z"
    // lexically, while 00Z is the earlier instant).
    expect(db.prepare("SELECT started_at, last_message_at FROM session_records").all()).toEqual([
      { started_at: "2026-03-14T23:30:00.000Z", last_message_at: "2026-03-15T00:00:00.000Z" },
    ]);
  });

  it("preserves a fractional second carried by the offset value", () => {
    const db = fixture();
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k1', '2026-03-15T07:30:00.500+08:00', '2026-03-15T08:00:00.250+08:00')`);

    run(db);

    expect(db.prepare("SELECT started_at, last_message_at FROM session_records").all()).toEqual([
      { started_at: "2026-03-14T23:30:00.500Z", last_message_at: "2026-03-15T00:00:00.250Z" },
    ]);
  });

  it("leaves canonical and date-only values untouched", () => {
    const db = fixture();
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k1', '2026-03-15T07:30:00Z', '2026-03-15T08:00:00.000Z')`);
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k2', '2026-03-15', '2026-03-16')`);

    run(db);

    expect(db.prepare("SELECT started_at FROM session_records ORDER BY session_key").all()).toEqual([
      { started_at: "2026-03-15T07:30:00Z" },
      { started_at: "2026-03-15" },
    ]);
  });

  it("keeps a malformed value that only matches the shape", () => {
    // julianday() cannot parse it; overwriting with NULL would violate the
    // NOT NULL column and abort the whole migration.
    const db = fixture();
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k1', 'not-a-date+01:00', 'also bad-05:00')`);

    run(db);

    expect(db.prepare("SELECT started_at, last_message_at FROM session_records").all()).toEqual([
      { started_at: "not-a-date+01:00", last_message_at: "also bad-05:00" },
    ]);
  });

  it("is idempotent across repeated runs", () => {
    const db = fixture();
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k1', '2026-03-15T07:30:00+08:00', '2026-03-15T08:00:00+08:00')`);

    run(db);
    run(db);

    expect(db.prepare("SELECT started_at FROM session_records").all()).toEqual([
      { started_at: "2026-03-14T23:30:00.000Z" },
    ]);
  });
});

describe("037-canonicalize-session-timestamps-millis", () => {
  it("rewrites a milliseconds-less canonical row to the app's canonical form", () => {
    // The first production run of 036 emitted "...SSZ"; new rows are
    // Date#toISOString ("...SS.sssZ"). Same-instant ordering between the two
    // shapes is wrong ("...00Z" sorts after "...00.500Z"), so the rewritten
    // rows are normalized once more.
    const db = fixture();
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k1', '2026-03-14T23:30:00Z', '2026-03-15T00:00:00Z')`);

    runRenormalize(db);

    expect(db.prepare("SELECT started_at, last_message_at FROM session_records").all()).toEqual([
      { started_at: "2026-03-14T23:30:00.000Z", last_message_at: "2026-03-15T00:00:00.000Z" },
    ]);
  });

  it("leaves canonical, date-only and offset values to their own migrations", () => {
    const db = fixture();
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k1', '2026-03-15T07:30:00.250Z', '2026-03-15T08:00:00.000Z')`);
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k2', '2026-03-15', '2026-03-16')`);
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k3', '2026-03-15T07:30:00+08:00', '2026-03-15T08:00:00+08:00')`);

    runRenormalize(db);

    expect(db.prepare("SELECT session_key, started_at FROM session_records ORDER BY session_key").all()).toEqual([
      { session_key: "k1", started_at: "2026-03-15T07:30:00.250Z" },
      { session_key: "k2", started_at: "2026-03-15" },
      { session_key: "k3", started_at: "2026-03-15T07:30:00+08:00" },
    ]);
  });

  it("is idempotent", () => {
    const db = fixture();
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k1', '2026-03-14T23:30:00Z', '2026-03-15T00:00:00Z')`);

    runRenormalize(db);
    runRenormalize(db);

    expect(db.prepare("SELECT started_at FROM session_records").all()).toEqual([
      { started_at: "2026-03-14T23:30:00.000Z" },
    ]);
  });

  it("folds an offset row through the full 036 + 037 sequence", () => {
    const db = fixture();
    db.exec(`INSERT INTO session_records VALUES ('u1', 'k1', '2026-03-15T07:30:00+08:00', '2026-03-15T08:00:00.750+08:00')`);

    run(db);
    runRenormalize(db);

    expect(db.prepare("SELECT started_at, last_message_at FROM session_records").all()).toEqual([
      { started_at: "2026-03-14T23:30:00.000Z", last_message_at: "2026-03-15T00:00:00.750Z" },
    ]);
  });
});
