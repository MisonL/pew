import { describe, it, expect, vi, beforeEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createMockDbRead, createMockDbWrite } from "./test-utils";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("@/lib/db", () => ({
  getDbRead: vi.fn(),
  getDbWrite: vi.fn(),
}));

import { syncSeasonRosters, syncAllRostersForSeason } from "@/lib/season-roster";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("syncSeasonRosters", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;
  let mockDbWrite: ReturnType<typeof createMockDbWrite>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead = createMockDbRead();
    mockDbWrite = createMockDbWrite();
  });

  it("should no-op when team has no registered active seasons", async () => {
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce([]);

    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-1");

    // Only the initial query, no further calls
    expect(mockDbRead.listRosterSyncSeasons).toHaveBeenCalledWith("team-1");
    expect(mockDbWrite.execute).not.toHaveBeenCalled();
  });

  it("should no-op when allow_roster_changes=0 (filtered out by query)", async () => {
    // The query filters for allow_roster_changes = 1, so if the season
    // has it disabled, it won't appear in results
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce([]);

    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-1");

    expect(mockDbRead.listRosterSyncSeasons).toHaveBeenCalledWith("team-1");
    expect(mockDbWrite.execute).not.toHaveBeenCalled();
  });

  it("should add new members when active season allows roster changes", async () => {
    // Active season with roster changes enabled
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce(["season-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1", "user-2", "user-3"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-1"]);

    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });

    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-1");

    // Should have 3 queries: active seasons, team members, season members
    expect(mockDbRead.getRosterUserIds).toHaveBeenCalledWith("season-1", "team-1");

    // Should INSERT user-2 and user-3 (not user-1 since already in roster)
    const insertCalls = mockDbWrite.execute.mock.calls.filter(
      (c: unknown[]) => (c[0] as string).includes("INSERT OR IGNORE"),
    );
    expect(insertCalls).toHaveLength(2);
    expect(insertCalls[0]![1]).toContain("user-2");
    expect(insertCalls[1]![1]).toContain("user-3");
  });

  it("should remove departed members when active season allows roster changes", async () => {
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce(["season-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-1", "user-2"]);

    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });

    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-1");

    // Should DELETE user-2 (departed from team)
    const deleteCalls = mockDbWrite.execute.mock.calls.filter(
      (c: unknown[]) => (c[0] as string).includes("DELETE"),
    );
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]![1]).toContain("user-2");
  });

  it("should handle INSERT OR IGNORE silently for UNIQUE conflicts", async () => {
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce(["season-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1", "user-2"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce([]);

    // INSERT OR IGNORE returns changes=0 when UNIQUE constraint fires
    mockDbWrite.execute.mockResolvedValue({ changes: 0, duration: 0.01 });

    // Should not throw
    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-1");

    const insertCalls = mockDbWrite.execute.mock.calls.filter(
      (c: unknown[]) => (c[0] as string).includes("INSERT OR IGNORE"),
    );
    expect(insertCalls).toHaveLength(2);
  });

  // A user can belong to two teams registered for the same season. The
  // roster UNIQUE(season_id, user_id) lets only one of them hold the user, so
  // joining whichever team loses the race is silently ignored. Nothing
  // revisited that team when the user later left the winning one, so the user
  // ended up on no roster at all and their season usage stopped counting.
  it("adds a user to the roster when they leave the team that held their seat", async () => {
    // team-2 is the team the user just left; team-2's own roster goes down.
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce(["season-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce([]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-1"]);

    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-2");

    // The freed seat must be offered to the other registered teams whose
    // rosters were denied the user by UNIQUE(season_id, user_id).
    const reassign = mockDbWrite.execute.mock.calls.filter(
      (c: unknown[]) => String(c[0]).includes("INSERT OR IGNORE INTO season_team_members") &&
        String(c[0]).includes("NOT EXISTS"),
    );
    expect(reassign.length).toBe(1);
    const [sql, params] = reassign[0] as [string, unknown[]];
    // The re-offer must exclude the team that just released the seat and only
    // apply to rosters that allow changes. It is not scoped to one season (the
    // leave route shares it and cannot know the released seasons), and the row
    // id is generated per row in SQL.
    expect(sql).toContain("st.team_id != ?");
    expect(sql).toContain("allow_roster_changes = 1");
    expect(sql).toContain("hex(randomblob(16))");
    expect(sql).not.toContain("LIMIT 1");
    expect(params).toEqual([
      "user-1", // user scope
      "season-1", // season scope (the sync already knows the season)
      "team-2", // the team that just released the seat
    ]);
  });

  it("the re-offer statement runs on real SQLite and moves the seat", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE seasons (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, allow_roster_changes INTEGER DEFAULT 0);
      CREATE TABLE teams (id TEXT PRIMARY KEY);
      CREATE TABLE season_teams (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT);
      CREATE TABLE team_members (team_id TEXT, user_id TEXT, PRIMARY KEY (team_id, user_id));
      CREATE TABLE season_team_members (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT, user_id TEXT,
        UNIQUE (season_id, user_id));
    `);
    db.exec(`
      INSERT INTO seasons VALUES ('season-1', '2000-01-01T00:00:00Z', '2999-12-31T00:00:00Z', 1);
      INSERT INTO teams VALUES ('team-2'), ('team-3');
      INSERT INTO season_teams VALUES ('st2','season-1','team-2'), ('st3','season-1','team-3');
      INSERT INTO team_members VALUES ('team-2','user-1'), ('team-3','user-1');
      INSERT INTO season_team_members VALUES ('r0','season-1','team-2','user-1');
    `);

    // user-1 leaves team-2: the code deletes their roster row, then re-offers
    // the seat to their other registered team (team-3).
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce(["season-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce([]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-1"]);
    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-2");

    const calls = mockDbWrite.execute.mock.calls as Array<[string, unknown[]]>;
    // The leave has already removed user-1 from team-2's members; the delete
    // now re-checks membership and must still apply (it only spares a user
    // who is a member again).
    db.prepare("DELETE FROM team_members WHERE team_id = 'team-2' AND user_id = 'user-1'").run();
    for (const [sql, params] of calls) {
      db.prepare(sql).run(...(params as Array<string | number | null>));
    }

    expect(db.prepare("SELECT team_id, user_id FROM season_team_members").all())
      .toEqual([{ team_id: "team-3", user_id: "user-1" }]);
  });

  it("does not re-insert a member after the team withdrew between the reads and the writes", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE seasons (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, allow_roster_changes INTEGER DEFAULT 0);
      CREATE TABLE teams (id TEXT PRIMARY KEY);
      CREATE TABLE season_teams (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT);
      CREATE TABLE team_members (team_id TEXT, user_id TEXT, PRIMARY KEY (team_id, user_id));
      CREATE TABLE season_team_members (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT, user_id TEXT,
        UNIQUE (season_id, user_id));
    `);
    db.exec(`
      INSERT INTO seasons VALUES ('season-1', '2000-01-01T00:00:00Z', '2999-12-31T00:00:00Z', 1);
      INSERT INTO teams VALUES ('team-1');
      INSERT INTO season_teams VALUES ('st1','season-1','team-1');
      INSERT INTO team_members VALUES ('team-1','user-1');
    `);
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce(["season-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce([]);
    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-1");
    // The captain's withdrawal deletes the registration after these reads.
    db.exec("DELETE FROM season_teams WHERE team_id = 'team-1'");
    const calls = mockDbWrite.execute.mock.calls as Array<[string, unknown[]]>;
    for (const [sql, params] of calls) {
      db.prepare(sql).run(...(params as Array<string | number | null>));
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM season_team_members").get()).toEqual({ n:0 });
  });

  it("does not delete a member who rejoined between the reads and the writes", async () => {
    // The delete loop trusts a member list read earlier. A kick that lands
    // after that read, followed by a rejoin before this delete, would
    // otherwise remove the rejoiner's season seat for good.
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE seasons (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, allow_roster_changes INTEGER DEFAULT 0);
      CREATE TABLE teams (id TEXT PRIMARY KEY);
      CREATE TABLE season_teams (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT);
      CREATE TABLE team_members (team_id TEXT, user_id TEXT, PRIMARY KEY (team_id, user_id));
      CREATE TABLE season_team_members (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT, user_id TEXT,
        UNIQUE (season_id, user_id));
    `);
    db.exec(`
      INSERT INTO seasons VALUES ('season-1', '2000-01-01T00:00:00Z', '2999-12-31T00:00:00Z', 1);
      INSERT INTO teams VALUES ('team-1');
      INSERT INTO season_teams VALUES ('st1','season-1','team-1');
      INSERT INTO season_team_members VALUES ('r0','season-1','team-1','user-2');
    `);
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce(["season-1"]);
    // Stale snapshot: user-2 is absent (kicked before this read landed).
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce([]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-2"]);
    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-1");
    // user-2 rejoins before the queued delete runs.
    db.exec("INSERT INTO team_members VALUES ('team-1','user-2')");
    const calls = mockDbWrite.execute.mock.calls as Array<[string, unknown[]]>;
    for (const [sql, params] of calls) {
      db.prepare(sql).run(...(params as Array<string | number | null>));
    }
    expect(db.prepare("SELECT team_id, user_id FROM season_team_members").all())
      .toEqual([{ team_id: "team-1", user_id: "user-2" }]);
  });

  it("does not re-insert a member kicked between the reads and the writes", async () => {
    // The kick route deletes team_members and then runs this same sync. A
    // concurrent sync that read the roster before the delete would otherwise
    // re-insert the kicked user from its stale member list — an orphan seat
    // that keeps granting season profile access and blocks re-registration.
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE seasons (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, allow_roster_changes INTEGER DEFAULT 0);
      CREATE TABLE teams (id TEXT PRIMARY KEY);
      CREATE TABLE season_teams (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT);
      CREATE TABLE team_members (team_id TEXT, user_id TEXT, PRIMARY KEY (team_id, user_id));
      CREATE TABLE season_team_members (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT, user_id TEXT,
        UNIQUE (season_id, user_id));
    `);
    db.exec(`
      INSERT INTO seasons VALUES ('season-1', '2000-01-01T00:00:00Z', '2999-12-31T00:00:00Z', 1);
      INSERT INTO teams VALUES ('team-1');
      INSERT INTO season_teams VALUES ('st1','season-1','team-1');
      INSERT INTO team_members VALUES ('team-1','user-1');
    `);
    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce(["season-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce([]);
    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-1");
    // The kick lands after the member list was read but before the insert.
    db.exec("DELETE FROM team_members WHERE team_id = 'team-1' AND user_id = 'user-1'");
    const calls = mockDbWrite.execute.mock.calls as Array<[string, unknown[]]>;
    for (const [sql, params] of calls) {
      db.prepare(sql).run(...(params as Array<string | number | null>));
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM season_team_members").get()).toEqual({ n: 0 });
  });

  it("bulk sync skips a team whose registration disappeared before the write", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE seasons (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, allow_roster_changes INTEGER DEFAULT 0);
      CREATE TABLE teams (id TEXT PRIMARY KEY);
      CREATE TABLE season_teams (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT);
      CREATE TABLE team_members (team_id TEXT, user_id TEXT, PRIMARY KEY (team_id, user_id));
      CREATE TABLE season_team_members (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT, user_id TEXT,
        UNIQUE (season_id, user_id));
    `);
    db.exec(`
      INSERT INTO seasons VALUES ('season-1', '2000-01-01T00:00:00Z', '2999-12-31T00:00:00Z', 1);
      INSERT INTO teams VALUES ('team-1');
      INSERT INTO season_teams VALUES ('st1','season-1','team-1');
      INSERT INTO team_members VALUES ('team-1','user-1');
    `);
    mockDbRead.getRegisteredTeamIds.mockResolvedValueOnce(["team-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce([]);
    await syncAllRostersForSeason(mockDbRead as never, mockDbWrite as never, "season-1");
    db.exec("DELETE FROM season_teams WHERE team_id = 'team-1'");
    const calls = mockDbWrite.execute.mock.calls as Array<[string, unknown[]]>;
    for (const [sql, params] of calls) {
      db.prepare(sql).run(...(params as Array<string | number | null>));
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM season_team_members").get()).toEqual({ n:0 });
  });
  it("should process multiple active seasons", async () => {    mockDbRead.listRosterSyncSeasons.mockResolvedValueOnce(["season-1", "season-2"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce([]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce([]);

    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });

    await syncSeasonRosters(mockDbRead as never, mockDbWrite as never, "team-1");

    // 1 (active seasons) + 1 (team members) + 2 (season rosters)
    expect(mockDbRead.getRosterUserIds).toHaveBeenCalledTimes(2);

    // 2 INSERTs (user-1 into each season)
    const insertCalls = mockDbWrite.execute.mock.calls.filter(
      (c: unknown[]) => (c[0] as string).includes("INSERT OR IGNORE"),
    );
    expect(insertCalls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// syncAllRostersForSeason
// ---------------------------------------------------------------------------

describe("syncAllRostersForSeason", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;
  let mockDbWrite: ReturnType<typeof createMockDbWrite>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead = createMockDbRead();
    mockDbWrite = createMockDbWrite();
  });

  it("should return 0 when no teams are registered", async () => {
    mockDbRead.getRegisteredTeamIds.mockResolvedValueOnce([]);

    const count = await syncAllRostersForSeason(mockDbRead as never, mockDbWrite as never, "season-1");

    expect(count).toBe(0);
    expect(mockDbRead.getRegisteredTeamIds).toHaveBeenCalledWith("season-1");
    expect(mockDbWrite.execute).not.toHaveBeenCalled();
  });

  it("should add missing members for a single team", async () => {
    mockDbRead.getRegisteredTeamIds.mockResolvedValueOnce(["team-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1", "user-2"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-1"]);

    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });

    const count = await syncAllRostersForSeason(mockDbRead as never, mockDbWrite as never, "season-1");

    expect(count).toBe(1);

    // Should INSERT user-2 only
    const insertCalls = mockDbWrite.execute.mock.calls.filter(
      (c: unknown[]) => (c[0] as string).includes("INSERT OR IGNORE"),
    );
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]![1]).toContain("user-2");
  });

  it("should remove departed members", async () => {
    mockDbRead.getRegisteredTeamIds.mockResolvedValueOnce(["team-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-1", "user-2"]);

    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });

    const count = await syncAllRostersForSeason(mockDbRead as never, mockDbWrite as never, "season-1");

    expect(count).toBe(1);

    const deleteCalls = mockDbWrite.execute.mock.calls.filter(
      (c: unknown[]) => (c[0] as string).includes("DELETE"),
    );
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]![1]).toContain("user-2");
  });

  it("bulk sync does not strand a user on the team processed first", async () => {
    // The bulk sync walks every registered team. A user whose stale seat sits
    // on a team they have left gets it deleted when that team is visited; if
    // their other team was visited earlier, that team had already tried and
    // been refused by UNIQUE(season_id, user_id). The result depended on the
    // team order, so run the re-offer after the delete like the event-driven
    // sync does.
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE seasons (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, allow_roster_changes INTEGER DEFAULT 0);
      CREATE TABLE teams (id TEXT PRIMARY KEY);
      CREATE TABLE season_teams (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT);
      CREATE TABLE team_members (team_id TEXT, user_id TEXT, PRIMARY KEY (team_id, user_id));
      CREATE TABLE season_team_members (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT, user_id TEXT,
        UNIQUE (season_id, user_id));
    `);
    db.exec(`
      INSERT INTO seasons VALUES ('season-1', '2000-01-01T00:00:00Z', '2999-12-31T00:00:00Z', 1);
      INSERT INTO teams VALUES ('team-1'), ('team-2');
      INSERT INTO season_teams VALUES ('st1','season-1','team-1'), ('st2','season-1','team-2');
      INSERT INTO team_members VALUES ('team-2','user-1');
      INSERT INTO season_team_members VALUES ('r0','season-1','team-1','user-1');
    `);

    // team-2 is visited first and refused; team-1 then deletes the stale seat.
    mockDbRead.getRegisteredTeamIds.mockResolvedValueOnce(["team-2", "team-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce([]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce([]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-1"]);

    await syncAllRostersForSeason(mockDbRead as never, mockDbWrite as never, "season-1");

    const calls = mockDbWrite.execute.mock.calls as Array<[string, unknown[]]>;
    for (const [sql, params] of calls) {
      db.prepare(sql).run(...(params as Array<string | number | null>));
    }

    expect(db.prepare("SELECT team_id, user_id FROM season_team_members").all())
      .toEqual([{ team_id: "team-2", user_id: "user-1" }]);
  });

  it("bulk sync does not re-insert a member kicked between the reads and the writes", async () => {
    // The admin "Sync Rosters" button and the allow_roster_changes backfill
    // both run this path. A kick that lands after the member list was read
    // must not be undone: the resurrected seat keeps granting season profile
    // access and blocks the user's next registration (UNIQUE season+user).
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE seasons (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, allow_roster_changes INTEGER DEFAULT 0);
      CREATE TABLE teams (id TEXT PRIMARY KEY);
      CREATE TABLE season_teams (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT);
      CREATE TABLE team_members (team_id TEXT, user_id TEXT, PRIMARY KEY (team_id, user_id));
      CREATE TABLE season_team_members (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT, user_id TEXT,
        UNIQUE (season_id, user_id));
    `);
    db.exec(`
      INSERT INTO seasons VALUES ('season-1', '2000-01-01T00:00:00Z', '2999-12-31T00:00:00Z', 1);
      INSERT INTO teams VALUES ('team-1');
      INSERT INTO season_teams VALUES ('st1','season-1','team-1');
      INSERT INTO team_members VALUES ('team-1','user-1');
    `);
    mockDbRead.getRegisteredTeamIds.mockResolvedValueOnce(["team-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce([]);
    await syncAllRostersForSeason(mockDbRead as never, mockDbWrite as never, "season-1");
    db.exec("DELETE FROM team_members WHERE team_id = 'team-1' AND user_id = 'user-1'");
    const calls = mockDbWrite.execute.mock.calls as Array<[string, unknown[]]>;
    for (const [sql, params] of calls) {
      db.prepare(sql).run(...(params as Array<string | number | null>));
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM season_team_members").get()).toEqual({ n: 0 });
  });

  it("bulk sync does not delete a member who rejoined between the reads and the writes", async () => {
    // Mirror of the event-driven guard: the delete loop trusts a member list
    // read earlier. A member who left (recorded as departed) and rejoined
    // before this delete runs still holds a live seat; deleting it makes the
    // snapshot show the user left and drops their season access.
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE seasons (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, allow_roster_changes INTEGER DEFAULT 0);
      CREATE TABLE teams (id TEXT PRIMARY KEY);
      CREATE TABLE season_teams (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT);
      CREATE TABLE team_members (team_id TEXT, user_id TEXT, PRIMARY KEY (team_id, user_id));
      CREATE TABLE season_team_members (id TEXT PRIMARY KEY, season_id TEXT, team_id TEXT, user_id TEXT,
        UNIQUE (season_id, user_id));
    `);
    db.exec(`
      INSERT INTO seasons VALUES ('season-1', '2000-01-01T00:00:00Z', '2999-12-31T00:00:00Z', 1);
      INSERT INTO teams VALUES ('team-1');
      INSERT INTO season_teams VALUES ('st1','season-1','team-1');
      INSERT INTO team_members VALUES ('team-1','user-1');
      INSERT INTO season_team_members VALUES ('r0','season-1','team-1','user-1');
    `);

    // Stale snapshot: user-1 was absent when the member list was read.
    mockDbRead.getRegisteredTeamIds.mockResolvedValueOnce(["team-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce([]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-1"]);

    await syncAllRostersForSeason(mockDbRead as never, mockDbWrite as never, "season-1");

    const calls = mockDbWrite.execute.mock.calls as Array<[string, unknown[]]>;
    for (const [sql, params] of calls) {
      db.prepare(sql).run(...(params as Array<string | number | null>));
    }

    // The rejoin landed in team_members before the delete executed, so the
    // live seat must survive.
    expect(db.prepare("SELECT team_id, user_id FROM season_team_members").all())
      .toEqual([{ team_id: "team-1", user_id: "user-1" }]);
  });

  it("should handle multiple teams", async () => {
    mockDbRead.getRegisteredTeamIds.mockResolvedValueOnce(["team-1", "team-2"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce([]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-3", "user-4"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-3"]);

    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });

    const count = await syncAllRostersForSeason(mockDbRead as never, mockDbWrite as never, "season-1");

    expect(count).toBe(2);

    // 1 (season_teams) + 2 (team members) + 2 (season rosters) = 5
    expect(mockDbRead.getRosterUserIds).toHaveBeenCalledTimes(2);

    // 2 INSERTs: user-1 into team-1, user-4 into team-2
    const insertCalls = mockDbWrite.execute.mock.calls.filter(
      (c: unknown[]) => (c[0] as string).includes("INSERT OR IGNORE"),
    );
    expect(insertCalls).toHaveLength(2);
    expect(insertCalls[0]![1]).toContain("user-1");
    expect(insertCalls[1]![1]).toContain("user-4");
  });

  it("should no-op when rosters are already in sync", async () => {
    mockDbRead.getRegisteredTeamIds.mockResolvedValueOnce(["team-1"]);
    mockDbRead.getTeamMemberUserIds.mockResolvedValueOnce(["user-1"]);
    mockDbRead.getRosterUserIds.mockResolvedValueOnce(["user-1"]);

    const count = await syncAllRostersForSeason(mockDbRead as never, mockDbWrite as never, "season-1");

    expect(count).toBe(1);
    expect(mockDbWrite.execute).not.toHaveBeenCalled();
  });
});
