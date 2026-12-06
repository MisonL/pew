import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  handleSessionsRpc,
  type ListSessionsRequest,
  type GetSessionStatsRequest,
  type CountSessionsRequest,
  type GetSessionRecordsRequest,
} from "./sessions";
import type { D1Database } from "@cloudflare/workers-types";

// ---------------------------------------------------------------------------
// Mock D1Database
// ---------------------------------------------------------------------------

function createMockDb() {
  return {
    prepare: vi.fn().mockReturnThis(),
    bind: vi.fn().mockReturnThis(),
    first: vi.fn(),
    all: vi.fn(),
  } as unknown as D1Database & {
    prepare: ReturnType<typeof vi.fn>;
    bind: ReturnType<typeof vi.fn>;
    first: ReturnType<typeof vi.fn>;
    all: ReturnType<typeof vi.fn>;
  };
}

describe("sessions RPC handlers", () => {
  let db: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    db = createMockDb();
  });

  // -------------------------------------------------------------------------
  // sessions.list
  // -------------------------------------------------------------------------

  describe("sessions.list", () => {
    it("should return list of sessions", async () => {
      const mockSessions = [
        {
          id: "s1",
          user_id: "u1",
          source: "claude-code",
          session_key: "sk1",
          started_at: "2026-01-01T00:00:00Z",
          last_message_at: "2026-01-01T01:00:00Z",
          duration_seconds: 3600,
          total_messages: 10,
          kind: null,
        },
        {
          id: "s2",
          user_id: "u1",
          source: "copilot",
          session_key: "sk2",
          started_at: "2026-01-02T00:00:00Z",
          last_message_at: "2026-01-02T00:30:00Z",
          duration_seconds: 1800,
          total_messages: 5,
          kind: "chat",
        },
      ];
      db.all.mockResolvedValue({ results: mockSessions });

      const request: ListSessionsRequest = {
        method: "sessions.list",
        userId: "u1",
      };
      const response = await handleSessionsRpc(request, db);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ result: mockSessions });
    });

    it("should filter by source", async () => {
      db.all.mockResolvedValue({ results: [] });

      const request: ListSessionsRequest = {
        method: "sessions.list",
        userId: "u1",
        source: "claude-code",
      };
      await handleSessionsRpc(request, db);

      expect(db.prepare).toHaveBeenCalled();
    });

    it("should filter by date range", async () => {
      db.all.mockResolvedValue({ results: [] });

      const request: ListSessionsRequest = {
        method: "sessions.list",
        userId: "u1",
        fromDate: "2026-01-01T00:00:00Z",
        toDate: "2026-01-31T00:00:00Z",
      };
      await handleSessionsRpc(request, db);

      expect(db.prepare).toHaveBeenCalled();
    });

    it("binds a bare upper bound as the end of that day", async () => {
      // A bare `to` bound as its own midnight compares before every
      // timestamp on that day and silently drops the whole last day; the
      // upper bound is the NEXT midnight so the day stays included.
      db.all.mockResolvedValue({ results: [] });
      const request: ListSessionsRequest = {
        method: "sessions.list",
        userId: "u1",
        fromDate: "2026-01-01",
        toDate: "2026-01-31",
      };

      await handleSessionsRpc(request, db);

      expect(db.bind).toHaveBeenCalledWith(
        "u1", "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z", 50, 0,
      );
    });

    it("should support pagination", async () => {
      db.all.mockResolvedValue({ results: [] });

      const request: ListSessionsRequest = {
        method: "sessions.list",
        userId: "u1",
        limit: 10,
        offset: 20,
      };
      await handleSessionsRpc(request, db);

      expect(db.prepare).toHaveBeenCalled();
    });

    it("paginates on a stable key so pages cannot repeat or skip rows", async () => {
      // started_at has second precision and is not unique; without the id
      // tiebreaker the order of tied rows is unspecified across OFFSET pages.
      db.all.mockResolvedValue({ results: [] });
      await handleSessionsRpc({ method: "sessions.list", userId: "u1" }, db);

      const sql = db.prepare.mock.calls[0]![0] as string;
      expect(sql).toContain("ORDER BY started_at DESC, id DESC");
    });

    it("clamps a negative limit instead of returning everything", async () => {
      // SQLite reads LIMIT -1 as "no limit".
      db.all.mockResolvedValue({ results: [] });
      await handleSessionsRpc({ method: "sessions.list", userId: "u1", limit: -1 }, db);

      // userId, limit, offset
      expect(db.bind.mock.calls[0]![1]).toBe(0);
    });


    it("truncates a fractional limit and offset instead of binding them to SQL", async () => {
      // SQLite rejects a fractional LIMIT/OFFSET with "datatype mismatch",
      // which surfaced as a 500 for a body the caller could send as plain JSON.
      db.all.mockResolvedValue({ results: [] });
      await handleSessionsRpc({ method: "sessions.list", userId: "u1", limit: 1.9, offset: 2.7 }, db);

      // userId, limit, offset
      expect(db.bind.mock.calls[0]![1]).toBe(1);
      expect(db.bind.mock.calls[0]![2]).toBe(2);
    });

    it("should return 400 when userId missing", async () => {
      const request = {
        method: "sessions.list",
        userId: "",
      } as ListSessionsRequest;
      const response = await handleSessionsRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // sessions.getStats
  // -------------------------------------------------------------------------

  describe("sessions.getStats", () => {
    it("should return session stats", async () => {
      const mockStats = {
        total_sessions: 100,
        total_duration_seconds: 360000,
        avg_duration_seconds: 3600,
        avg_messages: 15,
      };
      db.first.mockResolvedValue(mockStats);

      const request: GetSessionStatsRequest = {
        method: "sessions.getStats",
        userId: "u1",
      };
      const response = await handleSessionsRpc(request, db);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ result: mockStats });
    });

    it("should filter by date range", async () => {
      db.first.mockResolvedValue({
        total_sessions: 10,
        total_duration_seconds: 36000,
        avg_duration_seconds: 3600,
        avg_messages: 12,
      });

      const request: GetSessionStatsRequest = {
        method: "sessions.getStats",
        userId: "u1",
        fromDate: "2026-01-01T00:00:00Z",
        toDate: "2026-01-31T00:00:00Z",
      };
      await handleSessionsRpc(request, db);

      expect(db.prepare).toHaveBeenCalled();
    });

    it("should return 400 when userId missing", async () => {
      const request = {
        method: "sessions.getStats",
        userId: "",
      } as GetSessionStatsRequest;
      const response = await handleSessionsRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // sessions.count
  // -------------------------------------------------------------------------

  describe("sessions.count", () => {
    it("should return session count", async () => {
      db.first.mockResolvedValue({ count: 42 });

      const request: CountSessionsRequest = {
        method: "sessions.count",
        userId: "u1",
      };
      const response = await handleSessionsRpc(request, db);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ result: 42 });
    });

    it("should filter by source", async () => {
      db.first.mockResolvedValue({ count: 15 });

      const request: CountSessionsRequest = {
        method: "sessions.count",
        userId: "u1",
        source: "claude-code",
      };
      await handleSessionsRpc(request, db);

      expect(db.prepare).toHaveBeenCalled();
    });

    it("should filter by date range", async () => {
      db.first.mockResolvedValue({ count: 20 });

      const request: CountSessionsRequest = {
        method: "sessions.count",
        userId: "u1",
        fromDate: "2026-01-01T00:00:00Z",
        toDate: "2026-01-31T00:00:00Z",
      };
      await handleSessionsRpc(request, db);

      expect(db.prepare).toHaveBeenCalled();
    });

    it("should return 0 when no sessions found", async () => {
      db.first.mockResolvedValue(null);

      const request: CountSessionsRequest = {
        method: "sessions.count",
        userId: "u1",
      };
      const response = await handleSessionsRpc(request, db);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ result: 0 });
    });

    it("should return 400 when userId missing", async () => {
      const request = {
        method: "sessions.count",
        userId: "",
      } as CountSessionsRequest;
      const response = await handleSessionsRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // sessions.getRecords
  // -------------------------------------------------------------------------

  describe("sessions.getRecords", () => {
    it("should return session records", async () => {
      const mockRecords = [
        {
          session_key: "sk1",
          source: "claude-code",
          kind: "human",
          started_at: "2026-01-01T00:00:00Z",
          last_message_at: "2026-01-01T01:00:00Z",
          duration_seconds: 3600,
          user_messages: 10,
          assistant_messages: 8,
          total_messages: 20,
          project_ref: "abc",
          model: "claude-sonnet-4-20250514",
        },
      ];
      db.all.mockResolvedValue({ results: mockRecords });

      const request: GetSessionRecordsRequest = {
        method: "sessions.getRecords",
        userId: "u1",
        fromDate: "2026-01-01T00:00:00Z",
        toDate: "2026-02-01T00:00:00Z",
      };
      const response = await handleSessionsRpc(request, db);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ result: mockRecords });
    });

    it("should filter by source and kind", async () => {
      db.all.mockResolvedValue({ results: [] });

      const request: GetSessionRecordsRequest = {
        method: "sessions.getRecords",
        userId: "u1",
        fromDate: "2026-01-01T00:00:00Z",
        toDate: "2026-02-01T00:00:00Z",
        source: "claude-code",
        kind: "human",
      };
      await handleSessionsRpc(request, db);

      expect(db.prepare).toHaveBeenCalled();
    });

    it("applies an explicit limit and caps it", async () => {
      db.all.mockResolvedValue({ results: [] });
      const base = {
        method: "sessions.getRecords" as const,
        userId: "u1",
        fromDate: "2026-01-01T00:00:00Z",
        toDate: "2026-02-01T00:00:00Z",
      };
      // Bounds are canonicalized to the stored form before binding.
      const fromDate = "2026-01-01T00:00:00.000Z";
      const toDate = "2026-02-01T00:00:00.000Z";

      await handleSessionsRpc({ ...base, limit: 1000 }, db);
      expect(String(db.prepare.mock.calls[0]?.[0])).toContain("LIMIT ?");
      // A LIMIT over a non-unique sort key truncates nondeterministically:
      // sessions that start in the same second straddle the boundary and each
      // request can cut a different one. The id tie-break makes the cut stable.
      expect(String(db.prepare.mock.calls[0]?.[0])).toContain("ORDER BY sr.started_at DESC, sr.id DESC");
      expect(db.bind).toHaveBeenCalledWith("u1", fromDate, toDate, 1000);

      db.prepare.mockClear();
      db.bind.mockClear();
      await handleSessionsRpc({ ...base, limit: 10_000_000 }, db);
      expect(db.bind).toHaveBeenCalledWith("u1", fromDate, toDate, 5000);
    });

    it("omits LIMIT when no limit is asked for, so a window summary stays complete", async () => {
      db.all.mockResolvedValue({ results: [] });
      await handleSessionsRpc({
        method: "sessions.getRecords", userId: "u1",
        fromDate: "2026-01-01T00:00:00Z", toDate: "2026-02-01T00:00:00Z",
      }, db);

      expect(String(db.prepare.mock.calls[0]?.[0])).not.toContain("LIMIT");
      expect(db.bind).toHaveBeenCalledWith("u1", "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z");
    });

    it("clamps a non-positive or fractional limit instead of dropping to no limit", async () => {
      db.all.mockResolvedValue({ results: [] });
      const base = {
        method: "sessions.getRecords" as const,
        userId: "u1",
        fromDate: "2026-01-01T00:00:00Z",
        toDate: "2026-02-01T00:00:00Z",
      };
      // Bounds are canonicalized to the stored form before binding.
      const fromDate = "2026-01-01T00:00:00.000Z";
      const toDate = "2026-02-01T00:00:00.000Z";

      // SQLite reads LIMIT -1 as "no limit". The old `> 0` guard sent every
      // negative value down the unbounded branch — a caller asking for fewer
      // rows received the whole history, past the 5000 cap.
      await handleSessionsRpc({ ...base, limit: -1 }, db);
      expect(String(db.prepare.mock.calls[0]?.[0])).toContain("LIMIT ?");
      expect(db.bind).toHaveBeenCalledWith("u1", fromDate, toDate, 0);

      db.prepare.mockClear();
      db.bind.mockClear();
      await handleSessionsRpc({ ...base, limit: 2.5 }, db);
      expect(db.bind).toHaveBeenCalledWith("u1", fromDate, toDate, 2);
    });

    it("should return 400 when required params missing", async () => {
      const request = {
        method: "sessions.getRecords",
        userId: "u1",
        // missing fromDate and toDate
      } as GetSessionRecordsRequest;
      const response = await handleSessionsRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // Filter parameter types
  // -------------------------------------------------------------------------

  describe("filter parameter types", () => {
    // Truthiness (`if (req.source)`) let a number or object through to the
    // SQL bind: D1 throws on the object (500) and compares a number against
    // a text column as "never equal", silently emptying the filter.
    it("list rejects a non-string source with 400", async () => {
      const request = {
        method: "sessions.list",
        userId: "u1",
        source: 123,
      } as unknown as ListSessionsRequest;
      const response = await handleSessionsRpc(request, db);
      expect(response.status).toBe(400);
    });

    it("list rejects a non-string date with 400", async () => {
      const request = {
        method: "sessions.list",
        userId: "u1",
        fromDate: { evil: true },
      } as unknown as ListSessionsRequest;
      const response = await handleSessionsRpc(request, db);
      expect(response.status).toBe(400);
      // The message must name the real problem; "userId is required" sent
      // callers chasing an auth bug for a malformed date.
      expect(((await response.json()) as { error: string }).error).toContain("valid dates");
    });

    it("getStats rejects a non-string date with 400", async () => {
      const request = {
        method: "sessions.getStats",
        userId: "u1",
        toDate: 123,
      } as unknown as GetSessionStatsRequest;
      const response = await handleSessionsRpc(request, db);
      expect(response.status).toBe(400);
    });

    it("count rejects a non-string source with 400", async () => {
      const request = {
        method: "sessions.count",
        userId: "u1",
        source: ["claude-code"],
      } as unknown as CountSessionsRequest;
      const response = await handleSessionsRpc(request, db);
      expect(response.status).toBe(400);
    });

    it("getRecords rejects a non-string window with 400", async () => {
      const request = {
        method: "sessions.getRecords",
        userId: "u1",
        fromDate: 1700000000000,
        toDate: "2026-04-01T00:00:00.000Z",
      } as unknown as GetSessionRecordsRequest;
      const response = await handleSessionsRpc(request, db);
      expect(response.status).toBe(400);
    });

    it("getRecords rejects an unparseable window date with 400", async () => {
      const request = {
        method: "sessions.getRecords",
        userId: "u1",
        fromDate: "yesterday",
        toDate: "2026-04-01T00:00:00.000Z",
      } as unknown as GetSessionRecordsRequest;
      const response = await handleSessionsRpc(request, db);
      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // Unknown method
  // -------------------------------------------------------------------------

  describe("unknown method", () => {
    it("should return 400 for unknown method", async () => {
      const request = { method: "sessions.unknown" } as unknown as ListSessionsRequest;
      const response = await handleSessionsRpc(request, db);

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain("Unknown sessions method");
    });
  });
});
