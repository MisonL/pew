import { describe, expect, it } from "vitest";
import { MISSING_TABLE_MARKER } from "@pew/core";
import { isMissingTableError, isMissingTableMessage } from "../missing-table";

describe("isMissingTableMessage", () => {
  it("matches the raw SQLite text", () => {
    expect(isMissingTableMessage("no such table: seasons")).toBe(true);
    expect(isMissingTableMessage("NO SUCH TABLE: seasons")).toBe(true);
  });

  it("matches the marker the read Worker substitutes for SQL errors", () => {
    // worker-read masks details; without this the branch was unreachable on
    // the DbRead path and a pre-migration database answered 500.
    expect(isMissingTableMessage(MISSING_TABLE_MARKER)).toBe(true);
    expect(isMissingTableMessage(`Error: ${MISSING_TABLE_MARKER}`)).toBe(true);
  });

  it("rejects unrelated messages", () => {
    expect(isMissingTableMessage("Internal server error")).toBe(false);
    expect(isMissingTableMessage("UNIQUE constraint failed: teams.name")).toBe(false);
    expect(isMissingTableMessage("")).toBe(false);
  });
});

describe("isMissingTableError", () => {
  it("reads Error, string and unknown shapes", () => {
    expect(isMissingTableError(new Error("no such table: users"))).toBe(true);
    expect(isMissingTableError(new Error(MISSING_TABLE_MARKER))).toBe(true);
    expect(isMissingTableError(MISSING_TABLE_MARKER)).toBe(true);
    expect(isMissingTableError(undefined)).toBe(false);
    expect(isMissingTableError({ code: "X" })).toBe(false);
  });
});
