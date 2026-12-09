import { describe, it, expect, vi, beforeEach } from "vitest";
import { SOURCES } from "@pew/core";
import { GET } from "@/app/api/usage/route";
import * as dbModule from "@/lib/db";
import { createMockDbRead, loadMockedAuthHelpers, makeGetRequest } from "./test-utils";
import { accountingFixture } from "../../../core/src/__test-helpers__/accounting";
import { displayCounters } from "@/lib/accounting";

// Mock DB
vi.mock("@/lib/db", async (importOriginal) => {
  const original = await importOriginal<typeof dbModule>();
  return {
    ...original,
    getDbRead: vi.fn(),
    getDbWrite: vi.fn(),
    resetDb: vi.fn(),
  };
});

// Mock resolveUser
vi.mock("@/lib/auth-helpers", () => ({
  resolveUser: vi.fn(),
}));

const { resolveUser } = await loadMockedAuthHelpers();

describe("GET /api/usage", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead = createMockDbRead();
    vi.mocked(dbModule.getDbRead).mockResolvedValue(mockDbRead as any);
  });

  describe("authentication", () => {
    it("should reject unauthenticated requests", async () => {
      vi.mocked(resolveUser).mockResolvedValueOnce(null);

      const res = await GET(makeGetRequest("/api/usage"));

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe("Unauthorized");
    });
  });

  describe("query params", () => {
    beforeEach(() => {
      vi.mocked(resolveUser).mockResolvedValue({
        userId: "u1",
        email: "test@example.com",
      });
    });

    it("returns 429 for an authenticated bulk-read loop before querying", async () => {
      vi.mocked(resolveUser).mockResolvedValue({ userId: "u-rate", email: "test@example.com" });
      const { inMemoryRateLimiter, AUTHENTICATED_READ_RATE_LIMIT } = await import("@/lib/rate-limit");
      for (let i = 0; i < AUTHENTICATED_READ_RATE_LIMIT.maxRequests; i++) {
        inMemoryRateLimiter.check("read:user:u-rate", AUTHENTICATED_READ_RATE_LIMIT);
      }
      const res = await GET(makeGetRequest("/api/usage"));
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBeTruthy();
      expect(mockDbRead.getUsageRecords).not.toHaveBeenCalled();
    });

    it("should query with default date range (last 30 days)", async () => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([]);

      const res = await GET(makeGetRequest("/api/usage"));

      expect(res.status).toBe(200);
      expect(mockDbRead.getUsageRecords).toHaveBeenCalledOnce();
      const [userId] = mockDbRead.getUsageRecords.mock.calls[0]!;
      expect(userId).toBe("u1");
    });

    it("should accept custom from/to date range", async () => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([]);

      const res = await GET(
        makeGetRequest("/api/usage", {
          from: "2026-03-01",
          to: "2026-03-07",
        })
      );

      expect(res.status).toBe(200);
      const [, fromDate, toDate] = mockDbRead.getUsageRecords.mock.calls[0]!;
      expect(fromDate).toBe("2026-03-01T00:00:00.000Z");
      // Bare-date `to` is treated as inclusive: bumped +1 day for `< toDate`
      expect(toDate).toBe("2026-03-08T00:00:00.000Z");
    });

    it("should filter by source", async () => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([]);

      const res = await GET(makeGetRequest("/api/usage", { source: "claude-code" }));

      expect(res.status).toBe(200);
      const [, , , options] = mockDbRead.getUsageRecords.mock.calls[0]!;
      expect(options.source).toBe("claude-code");
    });

    it("accepts the Antigravity source filter", async () => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([]);
      const res = await GET(makeGetRequest("/api/usage", { source: "antigravity" }));
      expect(res.status).toBe(200);
      expect(mockDbRead.getUsageRecords.mock.calls[0]?.[3].source).toBe("antigravity");
    });

    it("should reject invalid source filter", async () => {
      const res = await GET(makeGetRequest("/api/usage", { source: "invalid-tool" }));

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("source");
    });

    it.each([...SOURCES])("should accept source filter %s", async (source) => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([]);

      const res = await GET(makeGetRequest("/api/usage", { source }));

      expect(res.status).toBe(200);
      expect(mockDbRead.getUsageRecords.mock.calls[0]![3].source).toBe(source);
    });

    it("should reject invalid date format for from", async () => {
      const res = await GET(makeGetRequest("/api/usage", { from: "not-a-date" }));

      expect(res.status).toBe(400);
    });

    it("rejects a range that ends before it starts", async () => {
      // An inverted pair queried as `hour_start >= from AND hour_start < to`
      // returns nothing, which the client renders as "no usage" — the same
      // shape a data-loss incident has. The public profile route already
      // answers 400 here; the authenticated routes did not.
      const res = await GET(makeGetRequest("/api/usage", { from: "2026-03-10", to: "2026-03-01" }));

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("from/to range is inverted");
      expect(mockDbRead.getUsageRecords).not.toHaveBeenCalled();
    });
  });

  describe("response format", () => {
    beforeEach(() => {
      vi.mocked(resolveUser).mockResolvedValue({
        userId: "u1",
        email: "test@example.com",
      });
    });

    it("should return aggregated records", async () => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([
        {
          source: "claude-code",
          model: "claude-sonnet-4-20250514",
          hour_start: "2026-03-07T10:00:00.000Z",
          input_tokens: 5000,
          cached_input_tokens: 1000,
          output_tokens: 2000,
          reasoning_output_tokens: 0,
          total_tokens: 7000,
        },
        {
          source: "opencode",
          model: "o3",
          hour_start: "2026-03-07T10:00:00.000Z",
          input_tokens: 3000,
          cached_input_tokens: 500,
          output_tokens: 1000,
          reasoning_output_tokens: 200,
          total_tokens: 4200,
        },
      ]);

      const res = await GET(makeGetRequest("/api/usage"));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.records).toHaveLength(2);
      expect(body.records[0].source).toBe("claude-code");
      expect(body.records[1].source).toBe("opencode");
    });

    it("should include summary totals", async () => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([
        {
          source: "claude-code",
          model: "claude-sonnet-4-20250514",
          hour_start: "2026-03-07T10:00:00.000Z",
          input_tokens: 5000,
          cached_input_tokens: 1000,
          output_tokens: 2000,
          reasoning_output_tokens: 0,
          total_tokens: 7000,
        },
        {
          source: "opencode",
          model: "o3",
          hour_start: "2026-03-07T10:30:00.000Z",
          input_tokens: 3000,
          cached_input_tokens: 500,
          output_tokens: 1000,
          reasoning_output_tokens: 200,
          total_tokens: 4200,
        },
      ]);

      const res = await GET(makeGetRequest("/api/usage"));

      const body = await res.json();
      expect(body.summary).toBeDefined();
      expect(body.summary.total_tokens).toBe(11200);
      expect(body.summary.input_tokens).toBe(8000);
      expect(body.summary.output_tokens).toBe(3000);
    });

    it("should return empty records when no data", async () => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([]);

      const res = await GET(makeGetRequest("/api/usage"));

      const body = await res.json();
      expect(body.records).toEqual([]);
      expect(body.summary.total_tokens).toBe(0);
    });

    it("should pass granularity option", async () => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([]);

      const res = await GET(makeGetRequest("/api/usage", { granularity: "day" }));

      expect(res.status).toBe(200);
      const [, , , options] = mockDbRead.getUsageRecords.mock.calls[0]!;
      expect(options.granularity).toBe("day");
    });

    it("omits annotations when includeAccounting=0 and leaves the counters untouched", async () => {
      // The annotations are ~98% of a large response; page-level callers that
      // only rank or sum totals skip them. Records keep their raw counters, so
      // a consumer that ranked raw totals before ranks identically now.
      const r = accountingFixture();
      const accounting = [{ status: "matched" as const, basis: r.basis, groups: [r.groups[0]!] }];
      const row = { ...r.basis, source: r.source, model: r.model, hour_start: r.hour_start, accounting };
      mockDbRead.getUsageRecords.mockResolvedValue([row]);

      const full = await (await GET(makeGetRequest("/api/usage"))).json();
      const lean = await (await GET(makeGetRequest("/api/usage", { includeAccounting: "0" }))).json();

      expect(full.records[0].accounting).toBeDefined();
      expect(lean.records[0].accounting).toBeUndefined();
      const counters = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"] as const;
      for (const field of counters) expect(lean.records[0][field]).toBe(full.records[0][field]);
      // The modes go through the read Worker: plain opt-out drops the
      // annotations (the display split still comes back precomputed).
      expect(mockDbRead.getUsageRecords.mock.calls[1]?.[3]).toMatchObject({ includeAccounting: false });
      expect(mockDbRead.getUsageRecords.mock.calls[0]?.[3]).not.toHaveProperty("includeAccounting");
      // The summary stays the raw legacy reconciliation basis in both modes.
      expect(lean.summary).toEqual(full.summary);
    });

    it("passes through records the read Worker already stripped", async () => {
      mockDbRead.getUsageRecords.mockResolvedValueOnce([{
        source: "claude-code", model: "m", hour_start: "2026-03-07T10:00:00.000Z",
        input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: 150,
      }]);
      const body = await (await GET(makeGetRequest("/api/usage", { includeAccounting: "0" }))).json();
      expect(body.records).toEqual([{
        source: "claude-code", model: "m", hour_start: "2026-03-07T10:00:00.000Z",
        input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: 150,
      }]);
    });

    it("returns displayCounters-projected counters when includeAccounting=project", async () => {
      // The devices page's trend and model-mix charts rank by accountedTotal(),
      // i.e. displayCounters().total_tokens. The read Worker projects, so the
      // annotations never cross the Worker boundary; the summary is still the
      // raw basis, so it comes from its own one-row aggregate.
      const r = accountingFixture();
      const accounting = [{ status: "matched" as const, basis: r.basis, groups: [r.groups[0]!] }];
      const row = { ...r.basis, source: r.source, model: r.model, hour_start: r.hour_start, accounting };
      mockDbRead.getUsageRecords.mockResolvedValue([row]);
      mockDbRead.getUsageTotals.mockResolvedValue({ ...r.basis, evidence_tokens: 0, approximate_tokens: 0 });

      const full = await (await GET(makeGetRequest("/api/usage"))).json();
      const projected = await (await GET(makeGetRequest("/api/usage", { includeAccounting: "project" }))).json();

      expect(projected.records[0].accounting).toBeUndefined();
      const counters = ["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"] as const;
      const expected = displayCounters(full.records[0] as Parameters<typeof displayCounters>[0]);
      for (const field of counters) expect(projected.records[0][field]).toBe(expected[field]);
      expect(projected.summary).toEqual(full.summary);
      // The Worker is told to project, and the raw summary is fetched separately.
      expect(mockDbRead.getUsageRecords.mock.calls[1]?.[3]).toMatchObject({ projectAccounting: true });
      expect(mockDbRead.getUsageTotals).toHaveBeenCalledOnce();
    });

    it("returns the summary without records when summaryOnly=1", async () => {
      mockDbRead.getUsageTotals.mockResolvedValueOnce({
        input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0,
        total_tokens: 150, evidence_tokens: 0, approximate_tokens: 0,
      });

      const res = await GET(makeGetRequest("/api/usage", { summaryOnly: "1" }));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.records).toEqual([]);
      expect(body.summary.total_tokens).toBe(150);
      // One aggregate RPC, not the whole record set.
      expect(mockDbRead.getUsageRecords).not.toHaveBeenCalled();
      expect(mockDbRead.getUsageTotals).toHaveBeenCalledWith("u1", expect.any(String), expect.any(String), {});
    });

    it("passes summary filters through and keeps the evidence fields when present", async () => {
      // With evidence checkpoints in range the summary is the aggregate row
      // itself (it carries evidence_tokens / approximate_tokens); the zeroed
      // fallback only exists for the plain-counter case above.
      mockDbRead.getUsageTotals.mockResolvedValueOnce({
        input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0,
        total_tokens: 150, evidence_tokens: 7, approximate_tokens: 3,
      });

      const res = await GET(makeGetRequest("/api/usage", { summaryOnly: "1", source: "codex", deviceId: "d1" }));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.summary).toEqual({
        input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0,
        total_tokens: 150, evidence_tokens: 7, approximate_tokens: 3,
      });
      expect(mockDbRead.getUsageTotals).toHaveBeenCalledWith("u1", expect.any(String), expect.any(String), { source: "codex", deviceId: "d1" });
    });

    it("keeps a full-ISO upper bound as-is and a lone from as a derived window", async () => {
      mockDbRead.getUsageRecords.mockResolvedValue([]);

      const iso = await GET(makeGetRequest("/api/usage", { from: "2026-03-01", to: "2026-03-10T23:59:59Z" }));
      expect(iso.status).toBe(200);
      const [, isoFrom, isoTo] = mockDbRead.getUsageRecords.mock.calls.at(-1)!;
      expect(isoTo).toBe("2026-03-10T23:59:59.000Z");
      expect(isoFrom).toBe("2026-03-01T00:00:00.000Z");

      // Only `to` inverted against the default from is a derived window, not
      // a contradiction: no 400.
      const lone = await GET(makeGetRequest("/api/usage", { to: "2026-03-10" }));
      expect(lone.status).toBe(200);
    });

    it("should return 500 on D1 error", async () => {
      mockDbRead.getUsageRecords.mockRejectedValueOnce(new Error("D1 down"));

      const res = await GET(makeGetRequest("/api/usage"));

      expect(res.status).toBe(500);
    });

    it("should return 401 when worker reports UserNotFoundError", async () => {
      vi.mocked(resolveUser).mockResolvedValueOnce({
        userId: "u1",
        email: "test@example.com",
        deferredVerification: true,
      });
      mockDbRead.getUsageRecords.mockRejectedValueOnce(new dbModule.UserNotFoundError());

      const res = await GET(makeGetRequest("/api/usage"));

      expect(res.status).toBe(401);
      expect(mockDbRead.getUsageRecords).toHaveBeenCalledWith(
        "u1",
        expect.any(String),
        expect.any(String),
        expect.objectContaining({ verifyUserId: "u1" }),
      );
    });
  });
});
