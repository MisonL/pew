import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Mocks — must be before imports that trigger the module chain
// ---------------------------------------------------------------------------

vi.mock("@/lib/db", () => ({
  getDbRead: vi.fn(),
  getDbWrite: vi.fn(),
}));

vi.mock("@/lib/admin", () => ({
  resolveAdmin: vi.fn(),
}));

vi.mock("@/lib/season-roster", () => ({
  syncAllRostersForSeason: vi.fn(),
}));

vi.mock("@/lib/auto-register", () => ({
  autoRegisterTeamsForSeason: vi.fn(),
}));

vi.mock("@/auth", () => ({
  shouldUseSecureCookies: vi.fn(() => false),
}));

import { GET, POST } from "@/app/api/admin/seasons/route";
import { DELETE, PATCH } from "@/app/api/admin/seasons/[seasonId]/route";
import { createMockDbRead, createMockDbWrite, makeJsonRequest } from "./test-utils";
import * as dbModule from "@/lib/db";

const { resolveAdmin } = (await import("@/lib/admin")) as unknown as {
  resolveAdmin: ReturnType<typeof vi.fn>;
};

const { syncAllRostersForSeason } = (await import(
  "@/lib/season-roster"
)) as unknown as {
  syncAllRostersForSeason: ReturnType<typeof vi.fn>;
};

const { autoRegisterTeamsForSeason } = (await import(
  "@/lib/auto-register"
)) as unknown as {
  autoRegisterTeamsForSeason: ReturnType<typeof vi.fn>;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ADMIN = { userId: "admin-1", email: "admin@test.com" };

// ---------------------------------------------------------------------------
// GET /api/admin/seasons
// ---------------------------------------------------------------------------

describe("GET /api/admin/seasons", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead = createMockDbRead();
    vi.mocked(dbModule.getDbRead).mockResolvedValue(mockDbRead as never);
  });

  it("should return all seasons with computed status", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    // A season in the future → upcoming
    mockDbRead.listSeasons.mockResolvedValueOnce([
      {
        id: "s1",
        name: "Season 1",
        slug: "s1",
        start_date: "2099-01-01T00:00:00Z",
        end_date: "2099-12-31T23:59:00Z",
        created_at: "2026-01-01T00:00:00Z",
        team_count: 3,
        has_snapshot: 0,
        allow_late_registration: 0,
        allow_roster_changes: 0,
        allow_late_withdrawal: 0,
      },
    ]);

    const res = await GET(makeJsonRequest("GET", "/api/admin/seasons"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const json = await res.json();
    expect(json.seasons).toHaveLength(1);
    expect(json.seasons[0].status).toBe("upcoming");
    expect(json.seasons[0].team_count).toBe(3);
    // The admin page renders the snapshot button state from this flag; losing
    // it made "Generate snapshot" look one-shot beside an INSERT OR REPLACE
    // route that can be re-run.
    expect(json.seasons[0].has_snapshot).toBe(false);
  });

  it("should reject non-admin users", async () => {
    resolveAdmin.mockResolvedValueOnce(null);
    const res = await GET(makeJsonRequest("GET", "/api/admin/seasons"));
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toBe("Forbidden");
  });

  it("should return 500 on generic GET error", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.listSeasons.mockRejectedValueOnce(new Error("Connection refused"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await GET(makeJsonRequest("GET", "/api/admin/seasons"));
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.error).toContain("Failed to list seasons");
    consoleSpy.mockRestore();
  });

  it("should handle no-such-table gracefully", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.listSeasons.mockRejectedValueOnce(new Error("no such table: seasons"));

    const res = await GET(makeJsonRequest("GET", "/api/admin/seasons"));
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.error).toContain("not yet migrated");
  });
  it("treats a non-Error rejection as an unexpected failure", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.listSeasons.mockRejectedValueOnce("storage exploded");
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    
    const res = await GET(makeJsonRequest("GET", "/api/admin/seasons"));
    expect(res.status).toBe(500);
    expect((await res.json()).error).toContain("Failed to list seasons");
    consoleSpy.mockRestore();
  });
  
});

// ---------------------------------------------------------------------------
// POST /api/admin/seasons
// ---------------------------------------------------------------------------

describe("POST /api/admin/seasons", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;
  let mockDbWrite: ReturnType<typeof createMockDbWrite>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead = createMockDbRead();
    mockDbWrite = createMockDbWrite();
    vi.mocked(dbModule.getDbRead).mockResolvedValue(mockDbRead as never);
    vi.mocked(dbModule.getDbWrite).mockResolvedValue(mockDbWrite as never);
  });

  it("should create season with valid data", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockResolvedValueOnce(null); // no slug collision
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });
    autoRegisterTeamsForSeason.mockResolvedValueOnce({ registered: 0, skipped: 0, failed: 0, seasonEligible: true });

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 1",
        slug: "s1",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.name).toBe("Season 1");
    expect(json.slug).toBe("s1");
    expect(json.status).toBe("upcoming");
    expect(json.auto_registered_teams).toBe(0);
    expect(autoRegisterTeamsForSeason).toHaveBeenCalledTimes(1);
  });

  it("stores a trimmed name", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockResolvedValueOnce(null);
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });
    autoRegisterTeamsForSeason.mockResolvedValueOnce({ registered: 0, skipped: 0, failed: 0, seasonEligible: true });

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: " Season1 ",
        slug: "s1",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );

    expect(res.status).toBe(201);
    expect((await res.json()).name).toBe("Season1");
  });

  it("rejects a non-boolean toggle instead of coercing it", async () => {
    // `"false"` is truthy, so `!!body.allow_late_withdrawal` created the season
    // with late withdrawal enabled — the same coercion PATCH already rejects.
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 1",
        slug: "s1",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
        allow_late_withdrawal: "false",
      })
    );
    expect(res.status).toBe(400);
    expect(mockDbWrite.execute).not.toHaveBeenCalled();
  });

  it("should auto-register teams and return count", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockResolvedValueOnce(null); // no slug collision
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });
    autoRegisterTeamsForSeason.mockResolvedValueOnce({ registered: 3, skipped: 1, failed: 0, seasonEligible: true });

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 2",
        slug: "s2",
        start_date: "2099-05-01T00:00:00Z",
        end_date: "2099-05-31T23:59:00Z",
      })
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.auto_registered_teams).toBe(3);
  });

  it("reports per-team auto-registration failures on the 201 body", async () => {
    // A team whose batch or read failed is counted `failed`, not `skipped`
    // (which also covers legitimate member conflicts); a bare 201 would read
    // as "all opted-in teams registered".
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockResolvedValueOnce(null);
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });
    autoRegisterTeamsForSeason.mockResolvedValueOnce({ registered: 1, skipped: 0, failed: 2, seasonEligible: true });

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 4",
        slug: "s4",
        start_date: "2099-07-01T00:00:00Z",
        end_date: "2099-07-31T23:59:00Z",
      })
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.auto_registered_teams).toBe(1);
    expect(json.warning).toContain("2 team(s) could not be auto-registered");
  });

  it("should still succeed if auto-registration fails (non-fatal)", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockResolvedValueOnce(null);
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });
    autoRegisterTeamsForSeason.mockRejectedValueOnce(new Error("auto-reg boom"));

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 3",
        slug: "s3",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
      })
    );
    // Should still succeed — auto-registration is best-effort — but the
    // admin must learn that the roster was not filled; "created" alone reads
    // as "teams were auto-registered".
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.auto_registered_teams).toBe(0);
    expect(json.warning).toMatch(/automatic team registration failed/i);
  });

  it("still returns the created season when the cache invalidation fails", async () => {
    // The INSERT is committed; a failed invalidate only means the list shows
    // stale data for its TTL. Returning 500 made the admin retry into the slug
    // collision below and never learn the new season's id.
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockResolvedValueOnce(null);
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });
    autoRegisterTeamsForSeason.mockResolvedValueOnce({ registered: 0, skipped: 0, failed: 0, seasonEligible: true });
    mockDbRead.invalidateCacheKey.mockRejectedValueOnce(new Error("read worker down"));

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 4",
        slug: "s4",
        start_date: "2099-07-01T00:00:00Z",
        end_date: "2099-07-31T23:59:00Z",
      })
    );
    expect(res.status).toBe(201);
  });

  it("should reject duplicate slug", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockResolvedValueOnce({ id: "existing-id" }); // slug exists

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 2",
        slug: "s1",
        start_date: "2099-05-01T00:00:00Z",
        end_date: "2099-05-31T23:59:00Z",
      })
    );
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toContain("slug already exists");
  });

  it("should reject end_date < start_date", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Bad Season",
        slug: "bad",
        start_date: "2099-05-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("end_date must be >= start_date");
  });

  it("should reject invalid date format", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Bad Date",
        slug: "bad-date",
        start_date: "not-a-date",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("start_date must be ISO 8601 UTC format");
  });

  it("should reject a start_date on a calendar day that does not exist", async () => {
    // Date.parse rolls "2099-02-30" to March 2 and SQLite's datetime() keeps
    // it literal, so storing it would make the JS status derivation and the
    // roster-sync SQL disagree about when the season starts.
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Bad Day",
        slug: "bad-day",
        start_date: "2099-02-30T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("start_date must be ISO 8601 UTC format");
  });

  it("should reject an end_date on a calendar day that does not exist", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Bad End",
        slug: "bad-end",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-31T23:59:00Z",
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("end_date must be ISO 8601 UTC format");
  });

  it("should reject non-admin users", async () => {
    resolveAdmin.mockResolvedValueOnce(null);
    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 1",
        slug: "s1",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(403);
  });

  it("should return 400 for invalid JSON body", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const req = new Request("http://localhost/api/admin/seasons", {
      method: "POST",
      body: "not-json",
      headers: { "Content-Type": "application/json" },
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("Invalid JSON");
  });

  it("should return 400 for missing name", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        slug: "s1",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("name must be 1-64 characters");
  });

  it("should return 400 for missing slug", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 1",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("slug must be");
  });

  it("should return 400 for missing end_date", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 1",
        slug: "s1",
        start_date: "2099-04-01T00:00:00Z",
      })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("end_date must be ISO 8601");
  });

  it("should return 503 on no-such-table error in POST", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockRejectedValueOnce(new Error("no such table: seasons"));

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 1",
        slug: "s1",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.error).toContain("not yet migrated");
  });

  it("should return 500 on generic POST error", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockRejectedValueOnce(new Error("Connection timeout"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 1",
        slug: "s1",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.error).toContain("Failed to create season");
    consoleSpy.mockRestore();
  });

  it("should return 409 (not 500) when a concurrent create wins the slug race", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockResolvedValueOnce(null); // read says free
    mockDbWrite.execute.mockRejectedValueOnce(
      new Error("UNIQUE constraint failed: seasons.slug"),
    );
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season 1",
        slug: "s1",
        start_date: "2099-04-01T00:00:00Z",
        end_date: "2099-04-30T23:59:00Z",
      })
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("already exists");
    consoleSpy.mockRestore();
  });
  it("persists explicit boolean toggle flags", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockResolvedValueOnce(null);
    mockDbWrite.execute.mockResolvedValueOnce({ changes:1, duration:0.01 });
    autoRegisterTeamsForSeason.mockResolvedValueOnce({ registered:0, skipped:0, seasonEligible: true });
    
    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season9",
        slug: "s9",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
        allow_late_registration: true,
        allow_roster_changes: true,
        allow_late_withdrawal: true,
      })
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.allow_late_registration).toBe(true);
    expect(json.allow_roster_changes).toBe(true);
    expect(json.allow_late_withdrawal).toBe(true);
    const params = mockDbWrite.execute.mock.calls[0]?.[1] as unknown[];
    expect(params.slice(6)).toEqual([1,1,1]);
  });
  
  it("treats a non-Error rejection as an unexpected failure", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonBySlug.mockRejectedValueOnce("storage exploded");
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    
    const res = await POST(
      makeJsonRequest("POST", "/api/admin/seasons", {
        name: "Season10",
        slug: "s10",
        start_date: "2099-07-01T00:00:00Z",
        end_date: "2099-07-31T23:59:00Z",
      })
    );
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to create season");
    consoleSpy.mockRestore();
  });
  
});

// ---------------------------------------------------------------------------
// PATCH /api/admin/seasons/[seasonId]
// ---------------------------------------------------------------------------

describe("PATCH /api/admin/seasons/[seasonId]", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;
  let mockDbWrite: ReturnType<typeof createMockDbWrite>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead = createMockDbRead();
    mockDbWrite = createMockDbWrite();
    vi.mocked(dbModule.getDbRead).mockResolvedValue(mockDbRead as never);
    vi.mocked(dbModule.getDbWrite).mockResolvedValue(mockDbWrite as never);
  });

  const patchParams = Promise.resolve({ seasonId: "season-1" });

  it("rejects a non-boolean toggle instead of coercing it", async () => {
    // `"false"` is truthy in JS, so the coercion wrote 1 — turning on late
    // withdrawal (which unfreezes withdrawal from a locked season) for a caller
    // that asked to turn it off.
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce({
      id: "season-1",
      name: "Old Name",
      slug: "s1",
      start_date: "2020-01-01T00:00:00Z",
      end_date: "2099-12-31T23:59:00Z",
    });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { allow_late_withdrawal: "false" }),
      { params: patchParams }
    );
    expect(res.status).toBe(400);
    expect(mockDbWrite.execute).not.toHaveBeenCalled();
  });

  it("should allow name change on active season", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const today = new Date().toISOString().slice(0, 10);
    mockDbRead.getSeasonById
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Old Name",
        slug: "s1",
        start_date: "2020-01-01T00:00:00Z",
        end_date: "2099-12-31T23:59:00Z",
      })
      .mockResolvedValueOnce({
        id: "season-1",
        name: "New Name",
        slug: "s1",
        start_date: "2020-01-01T00:00:00Z",
        end_date: "2099-12-31T23:59:00Z",
        created_at: "2020-01-01T00:00:00Z",
        updated_at: today,
      });
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { name: "New Name" }),
      { params: patchParams }
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.name).toBe("New Name");
    expect(json.status).toBe("active");
  });

  it("should reject a date change to a calendar day that does not exist", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    mockDbRead.getSeasonById.mockResolvedValueOnce({
      id: "season-1",
      name: "Future Season",
      slug: "s-future",
      start_date: "2099-06-01T00:00:00Z",
      end_date: "2099-06-30T23:59:00Z",
    });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { start_date: "2099-02-30T00:00:00Z" }),
      { params: patchParams }
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("start_date must be ISO 8601 UTC format");
  });

  it("should allow date change on upcoming season", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    mockDbRead.getSeasonById
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Future Season",
        slug: "s-future",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
      })
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Future Season",
        slug: "s-future",
        start_date: "2099-07-01T00:00:00Z",
        end_date: "2099-07-31T23:59:00Z",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-03-11T00:00:00Z",
      });
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", {
        start_date: "2099-07-01T00:00:00Z",
        end_date: "2099-07-31T23:59:00Z",
      }),
      { params: patchParams }
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.start_date).toBe("2099-07-01T00:00:00Z");
    expect(json.status).toBe("upcoming");
  });

  it("should reject date change on active season", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    mockDbRead.getSeasonById.mockResolvedValueOnce({
      id: "season-1",
      name: "Active Season",
      slug: "s-active",
      start_date: "2020-01-01T00:00:00Z",
      end_date: "2099-12-31T23:59:00Z",
    });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { start_date: "2020-02-01T00:00:00Z" }),
      { params: patchParams }
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("Cannot modify dates");
  });

  it("should reject date change on ended season", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    mockDbRead.getSeasonById.mockResolvedValueOnce({
      id: "season-1",
      name: "Ended Season",
      slug: "s-ended",
      start_date: "2020-01-01T00:00:00Z",
      end_date: "2020-12-31T23:59:00Z",
    });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { end_date: "2021-01-31T23:59:00Z" }),
      { params: patchParams }
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("Cannot modify dates");
  });

  it("should return 404 for non-existent season", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce(null);

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { name: "Ghost" }),
      { params: patchParams }
    );
    expect(res.status).toBe(404);
    const json = await res.json();
    expect(json.error).toBe("Season not found");
  });

  it("should trigger roster backfill when allow_roster_changes flips 0→1 on active season", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    mockDbRead.getSeasonById
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Active Season",
        slug: "s-active",
        start_date: "2020-01-01T00:00:00Z",
        end_date: "2099-12-31T23:59:00Z",
        allow_roster_changes: 0,
      })
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Active Season",
        slug: "s-active",
        start_date: "2020-01-01T00:00:00Z",
        end_date: "2099-12-31T23:59:00Z",
        created_at: "2020-01-01T00:00:00Z",
        updated_at: "2026-03-16T00:00:00Z",
        allow_late_registration: 0,
        allow_roster_changes: 1,
        allow_late_withdrawal: 0,
      });
    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });
    syncAllRostersForSeason.mockResolvedValueOnce(2);

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { allow_roster_changes: true }),
      { params: patchParams }
    );
    expect(res.status).toBe(200);
    expect(syncAllRostersForSeason).toHaveBeenCalledWith(mockDbRead, mockDbWrite, "season-1");
  });

  it("keeps the committed toggle and warns when the roster backfill fails", async () => {
    // The UPDATE is committed before the backfill runs. A 500 would tell the
    // admin the change failed, and their retry would find the flag already 1
    // so the backfill would never fire again.
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    const activeSeason = {
      id: "season-1", name: "Active Season", slug: "s-active",
      start_date: "2020-01-01T00:00:00Z", end_date: "2099-12-31T23:59:00Z",
      created_at: "2020-01-01T00:00:00Z", updated_at: "2026-03-16T00:00:00Z",
      allow_late_registration: 0, allow_roster_changes: 0, allow_late_withdrawal: 0,
    };
    mockDbRead.getSeasonById
      .mockResolvedValueOnce(activeSeason)
      .mockResolvedValueOnce({ ...activeSeason, allow_roster_changes: 1 });
    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });
    syncAllRostersForSeason.mockRejectedValueOnce(new Error("read replica unavailable"));

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { allow_roster_changes: true }),
      { params: patchParams }
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.allow_roster_changes).toBe(true);
    expect(json.warning).toMatch(/Sync Rosters/);
  });

  it("should NOT trigger roster backfill when toggle stays on (1→1)", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    mockDbRead.getSeasonById
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Active Season",
        slug: "s-active",
        start_date: "2020-01-01T00:00:00Z",
        end_date: "2099-12-31T23:59:00Z",
        allow_roster_changes: 1,
      })
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Active Season",
        slug: "s-active",
        start_date: "2020-01-01T00:00:00Z",
        end_date: "2099-12-31T23:59:00Z",
        created_at: "2020-01-01T00:00:00Z",
        updated_at: "2026-03-16T00:00:00Z",
        allow_late_registration: 0,
        allow_roster_changes: 1,
        allow_late_withdrawal: 0,
      });
    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { allow_roster_changes: true }),
      { params: patchParams }
    );
    expect(res.status).toBe(200);
    expect(syncAllRostersForSeason).not.toHaveBeenCalled();
  });

  it("should NOT trigger roster backfill on upcoming season even with 0→1 toggle", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    mockDbRead.getSeasonById
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Future Season",
        slug: "s-future",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
        allow_roster_changes: 0,
      })
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Future Season",
        slug: "s-future",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-03-16T00:00:00Z",
        allow_late_registration: 0,
        allow_roster_changes: 1,
        allow_late_withdrawal: 0,
      });
    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { allow_roster_changes: true }),
      { params: patchParams }
    );
    expect(res.status).toBe(200);
    expect(syncAllRostersForSeason).not.toHaveBeenCalled();
  });

  it("should trigger roster backfill when dates change upcoming→active AND roster_changes flips 0→1", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    // Season is upcoming before the PATCH (dates in the future)
    mockDbRead.getSeasonById
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Transition Season",
        slug: "s-trans",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
        allow_roster_changes: 0,
      })
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Transition Season",
        slug: "s-trans",
        start_date: "2020-01-01T00:00:00Z",
        end_date: "2099-12-31T23:59:00Z",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-03-16T00:00:00Z",
        allow_late_registration: 0,
        allow_roster_changes: 1,
        allow_late_withdrawal: 0,
      });
    mockDbWrite.execute.mockResolvedValue({ changes: 1, duration: 0.01 });
    syncAllRostersForSeason.mockResolvedValueOnce(1);

    // PATCH changes dates to make it active AND enables roster changes
    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", {
        start_date: "2020-01-01T00:00:00Z",
        end_date: "2099-12-31T23:59:00Z",
        allow_roster_changes: true,
      }),
      { params: patchParams }
    );
    expect(res.status).toBe(200);
    expect(syncAllRostersForSeason).toHaveBeenCalledWith(mockDbRead, mockDbWrite, "season-1");
  });

  it("should return 403 if not admin", async () => {
    resolveAdmin.mockResolvedValueOnce(null);

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { name: "New Name" }),
      { params: patchParams }
    );
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toBe("Forbidden");
  });

  it("should return 400 for invalid JSON body", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);

    const req = new Request("http://localhost/api/admin/seasons/season-1", {
      method: "PATCH",
      body: "not-json",
      headers: { "Content-Type": "application/json" },
    });

    const res = await PATCH(req, { params: patchParams });
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("Invalid JSON");
  });

  it("should return 400 for invalid name length", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce({
      id: "season-1",
      name: "Old Name",
      slug: "s1",
      start_date: "2099-06-01T00:00:00Z",
      end_date: "2099-06-30T23:59:00Z",
    });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { name: "" }),
      { params: patchParams }
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("name must be 1-64 characters");
  });

  it("should return 400 for invalid start_date format", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce({
      id: "season-1",
      name: "Season",
      slug: "s1",
      start_date: "2099-06-01T00:00:00Z",
      end_date: "2099-06-30T23:59:00Z",
    });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { start_date: "2099/06/15" }),
      { params: patchParams }
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("start_date must be ISO 8601");
  });

  it("should return 400 for invalid end_date format", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce({
      id: "season-1",
      name: "Season",
      slug: "s1",
      start_date: "2099-06-01T00:00:00Z",
      end_date: "2099-06-30T23:59:00Z",
    });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { end_date: "invalid" }),
      { params: patchParams }
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("end_date must be ISO 8601");
  });

  it("should return 400 if end_date < start_date", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce({
      id: "season-1",
      name: "Season",
      slug: "s1",
      start_date: "2099-06-01T00:00:00Z",
      end_date: "2099-06-30T23:59:00Z",
    });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", {
        start_date: "2099-07-01T00:00:00Z",
        end_date: "2099-06-01T00:00:00Z",
      }),
      { params: patchParams }
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("end_date must be >= start_date");
  });

  it("should return 400 if no valid fields to update", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce({
      id: "season-1",
      name: "Season",
      slug: "s1",
      start_date: "2099-06-01T00:00:00Z",
      end_date: "2099-06-30T23:59:00Z",
    });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { unknownField: "value" }),
      { params: patchParams }
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("No valid fields to update");
  });

  it("should return 404 if season disappears after update", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Season",
        slug: "s1",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
      })
      .mockResolvedValueOnce(null); // disappeared after update
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { name: "New Name" }),
      { params: patchParams }
    );
    expect(res.status).toBe(404);
    const json = await res.json();
    expect(json.error).toBe("Season not found after update");
  });

  it("should return 503 when season tables not migrated", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockRejectedValueOnce(new Error("no such table: seasons"));

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { name: "New Name" }),
      { params: patchParams }
    );
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.error).toBe("Season tables not yet migrated");
  });

  it("should return 500 on unexpected error", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockRejectedValueOnce(new Error("Connection timeout"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { name: "New Name" }),
      { params: patchParams }
    );
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.error).toBe("Failed to update season");
    consoleSpy.mockRestore();
  });

  it("should return 500 when a non-Error throwable is rejected", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockRejectedValueOnce("opaque");
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", { name: "New Name" }),
      { params: patchParams }
    );
    expect(res.status).toBe(500);
    consoleSpy.mockRestore();
  });

  it("persists allow_late_registration / allow_late_withdrawal flags (true and false)", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Season",
        slug: "s1",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
        allow_late_registration: 0,
        allow_roster_changes: 0,
        allow_late_withdrawal: 0,
      })
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Season",
        slug: "s1",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
        allow_late_registration: 1,
        allow_roster_changes: 0,
        allow_late_withdrawal: 0,
      });
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", {
        allow_late_registration: true,
        allow_late_withdrawal: false,
      }),
      { params: patchParams }
    );
    expect(res.status).toBe(200);
    // Verify both flag updates were applied
    expect(mockDbWrite.execute).toHaveBeenCalledTimes(1);
    const sqlCall = mockDbWrite.execute.mock.calls[0]!;
    const sql = sqlCall[0] as string;
    const values = sqlCall[1] as unknown[];
    expect(sql).toContain("allow_late_registration = ?");
    expect(sql).toContain("allow_late_withdrawal = ?");
    // true → 1, false → 0
    expect(values).toContain(1);
    expect(values).toContain(0);
  });

  it("persists allow_roster_changes=false (does not flip 0\u21921 backfill)", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Season",
        slug: "s1",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
        allow_late_registration: 0,
        allow_roster_changes: 1, // currently on
        allow_late_withdrawal: 0,
      })
      .mockResolvedValueOnce({
        id: "season-1",
        name: "Season",
        slug: "s1",
        start_date: "2099-06-01T00:00:00Z",
        end_date: "2099-06-30T23:59:00Z",
        allow_late_registration: 0,
        allow_roster_changes: 0,
        allow_late_withdrawal: 0,
      });
    mockDbWrite.execute.mockResolvedValueOnce({ changes: 1, duration: 0.01 });

    const res = await PATCH(
      makeJsonRequest("PATCH", "/api/admin/seasons", {
        allow_roster_changes: false,
      }),
      { params: patchParams }
    );
    expect(res.status).toBe(200);
    const values = mockDbWrite.execute.mock.calls[0]![1] as unknown[];
    expect(values).toContain(0);
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/admin/seasons/[seasonId]
// ---------------------------------------------------------------------------
//
// A season owner's NOT NULL `created_by` is the last thing that keeps the owner
// from deleting their own account, and nothing in the user-facing API deletes a
// season. The admin route is that exit, so its contract is load-bearing.

describe("DELETE /api/admin/seasons/[seasonId]", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;
  let mockDbWrite: ReturnType<typeof createMockDbWrite>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead = createMockDbRead();
    mockDbWrite = createMockDbWrite();
    vi.mocked(dbModule.getDbRead).mockResolvedValue(mockDbRead as never);
    vi.mocked(dbModule.getDbWrite).mockResolvedValue(mockDbWrite as never);
  });

  const deleteParams = Promise.resolve({ seasonId: "season-1" });
  const EXISTING = {
    id: "season-1",
    name: "Season 1",
    slug: "s1",
    start_date: "2099-01-01T00:00:00Z",
    end_date: "2099-12-31T23:59:00Z",
  };

  /** The tables that carry a season_id FK and must be emptied before `seasons`. */
  const seasonChildren = [
    "season_team_members",
    "season_member_snapshots",
    "season_snapshots",
    "season_teams",
  ];

  it("should return 403 when not an admin", async () => {
    resolveAdmin.mockResolvedValueOnce(null);

    const res = await DELETE(
      makeJsonRequest("DELETE", "/api/admin/seasons/season-1"),
      { params: deleteParams }
    );

    expect(res.status).toBe(403);
    expect(mockDbWrite.batch).not.toHaveBeenCalled();
    expect(mockDbWrite.execute).not.toHaveBeenCalled();
  });

  it("should return 404 when the season does not exist", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce(null);

    const res = await DELETE(
      makeJsonRequest("DELETE", "/api/admin/seasons/missing"),
      { params: deleteParams }
    );

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("Season not found");
    expect(mockDbWrite.batch).not.toHaveBeenCalled();
  });

  it("should delete every season-owned row and then the season in one batch", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce(EXISTING);
    mockDbWrite.batch.mockResolvedValueOnce([]);

    const res = await DELETE(
      makeJsonRequest("DELETE", "/api/admin/seasons/season-1"),
      { params: deleteParams }
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true });
    expect(mockDbWrite.batch).toHaveBeenCalledTimes(1);
    const statements = mockDbWrite.batch.mock.calls[0]![0] as {
      sql: string;
      params: unknown[];
    }[];
    // Every statement targets this season, so a stray id cannot widen the delete.
    for (const { sql, params } of statements) {
      expect(params).toEqual(["season-1"]);
      expect(sql).not.toContain("LIKE");
    }
    const deletes = statements.map(({ sql }) => sql.trim());
    for (const table of seasonChildren) {
      expect(deletes).toContain(`DELETE FROM ${table} WHERE season_id = ?`);
    }
    expect(deletes[deletes.length - 1]).toBe("DELETE FROM seasons WHERE id = ?");
    // Children before the parent: no statement's target may outrank a row
    // that still references it when the batch runs.
    expect(new Set(deletes).size).toBe(deletes.length);
    expect(mockDbRead.invalidateCacheKey).toHaveBeenCalledWith("seasons:list");
  });

  it("should return 503 when the season tables are not migrated", async () => {
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockRejectedValueOnce(new Error("no such table: seasons"));

    const res = await DELETE(
      makeJsonRequest("DELETE", "/api/admin/seasons/season-1"),
      { params: deleteParams }
    );

    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("Season tables not yet migrated");
  });

  it("should return 500 when the delete fails for another reason", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    resolveAdmin.mockResolvedValueOnce(ADMIN);
    mockDbRead.getSeasonById.mockResolvedValueOnce(EXISTING);
    mockDbWrite.batch.mockRejectedValueOnce(new Error("disk I/O error"));

    const res = await DELETE(
      makeJsonRequest("DELETE", "/api/admin/seasons/season-1"),
      { params: deleteParams }
    );

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Failed to delete season");
    // The raw SQLite message is server-side detail, not a client hint.
    expect(body.error).not.toContain("disk I/O");
    consoleSpy.mockRestore();
  });
});
