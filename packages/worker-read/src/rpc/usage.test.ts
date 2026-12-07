import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  handleUsageRpc,
  type GetUsageRequest,
  type GetDeviceUsageBundleRequest,
  type GetHourlyProfileRequest,
  type GetSessionUsageProfileRequest,
} from "./usage";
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
    batch: vi.fn(),
  } as unknown as D1Database & {
    prepare: ReturnType<typeof vi.fn>;
    bind: ReturnType<typeof vi.fn>;
    first: ReturnType<typeof vi.fn>;
    all: ReturnType<typeof vi.fn>;
    batch: ReturnType<typeof vi.fn>;
  };
}

describe("usage RPC handlers", () => {
  let db: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    db = createMockDb();
  });

  // -------------------------------------------------------------------------
  // usage.get
  // -------------------------------------------------------------------------

  describe("usage.get", () => {
    it("should return usage records", async () => {
      const mockRecords = [
        {
          source: "claude-code",
          model: "claude-sonnet-4",
          hour_start: "2026-04-01T10:00:00.000Z",
          input_tokens: 1000,
          cached_input_tokens: 100,
          output_tokens: 500,
          reasoning_output_tokens: 0,
          total_tokens: 1500,
        },
      ];
      db.all.mockResolvedValue({ results: mockRecords });

      const request: GetUsageRequest = {
        method: "usage.get",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
      };
      const response = await handleUsageRpc(request, db);
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ result: mockRecords });
    });

    it("binds bare day bounds with the upper bound at the next midnight", async () => {
      db.all.mockResolvedValue({ results: [] });
      const request: GetUsageRequest = {
        method: "usage.get",
        userId: "u1",
        fromDate: "2026-04-01",
        toDate: "2026-04-02",
      };

      await handleUsageRpc(request, db);

      // The lower bound is the bare day's own midnight; the upper bound is
      // the NEXT midnight so the last day stays included in `hour_start < ?`.
      expect(db.bind).toHaveBeenCalledWith(
        "u1", "2026-04-01T00:00:00.000Z", "2026-04-03T00:00:00.000Z",
      );
    });

    it("rejects a non-string date bound instead of binding it to SQL", async () => {
      const res = await handleUsageRpc({
        method: "usage.get",
        userId: "u1",
        fromDate: 42,
        toDate: "2026-04-02T00:00:00Z",
      } as unknown as GetUsageRequest, db);
      expect(res.status).toBe(400);
      expect(db.prepare).not.toHaveBeenCalled();
    });

    it.each([
      { source: 123 },
      { source: {} },
      { deviceId: 42 },
      { deviceId: [] },
      { userId: 123 },
      { userId: {} },
      { userId: [1] },
    ])("rejects a non-string filter instead of binding it: $source$deviceId$userId", async (extra) => {
      // A number or object binds against a TEXT column and matches nothing —
      // a silently empty result for a filter the caller believes it applied.
      const res = await handleUsageRpc({
        method: "usage.get",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
        ...extra,
      } as unknown as GetUsageRequest, db);
      expect(res.status).toBe(400);
      expect(db.prepare).not.toHaveBeenCalled();
    });

    it("should support day granularity", async () => {
      db.all.mockResolvedValue({ results: [] });

      const request: GetUsageRequest = {
        method: "usage.get",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
        granularity: "day",
      };
      const response = await handleUsageRpc(request, db);

      expect(response.status).toBe(200);
    });

    it("day granularity + non-zero tzOffset inlines offset literal into GROUP BY", async () => {
      db.all.mockResolvedValue({ results: [] });
      const request: GetUsageRequest = {
        method: "usage.get",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
        granularity: "day",
        tzOffset: -480,
      };
      await handleUsageRpc(request, db);
      const sqlCall = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(sqlCall).toContain("480 minutes");
      const bindArgs = db.bind.mock.calls.at(-1) as unknown[];
      expect(bindArgs[0]).toBe("480");
    });

    it("filters by source when provided", async () => {
      db.all.mockResolvedValue({ results: [] });
      const request: GetUsageRequest = {
        method: "usage.get",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
        source: "claude-code",
      };
      await handleUsageRpc(request, db);
      const sqlCall = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(sqlCall).toContain("source = ?");
      const bindArgs = db.bind.mock.calls.at(-1) as unknown[];
      expect(bindArgs).toContain("claude-code");
    });

    it("filters by deviceId when provided", async () => {
      db.all.mockResolvedValue({ results: [] });
      const request: GetUsageRequest = {
        method: "usage.get",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
        deviceId: "dev-1",
      };
      await handleUsageRpc(request, db);
      const sqlCall = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(sqlCall).toContain("device_id = ?");
      const bindArgs = db.bind.mock.calls.at(-1) as unknown[];
      expect(bindArgs).toContain("dev-1");
    });

    it("returns the display projection without the annotations when includeAccounting is false", async () => {
      const basis = { input_tokens: 300, cached_input_tokens: 600, output_tokens: 90, reasoning_output_tokens: 10, total_tokens: 1000 };
      const group = { basis, counts: { input_total_tokens: 900, cache_read_input_tokens: 500, cache_write_input_tokens: 100,
          cache_write_5m_input_tokens: null, cache_write_1h_input_tokens: null, output_total_tokens: 100, reasoning_output_tokens: 10 },
        origin: "codex", model: "m", provider: "openai", route: null, service_tier: null,
        context_tokens_min: null, context_tokens_max: null, request_count: 1, quality: "reported",
        reported_costs: [], diagnostics: [] };
      db.all.mockResolvedValue({ results: [{
        source: "codex", model: "m", hour_start: "2026-04-01T10:00:00.000Z", ...basis, accounting_count: 1,
        accounting_json: JSON.stringify([{ status: "matched", basis, groups: [group] }]),
      }] });
      const request: GetUsageRequest = {
        method: "usage.get",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
        includeAccounting: false,
      };
      const response = await handleUsageRpc(request, db);
      const body = await response.json() as { result: Array<Record<string, unknown>> };
      expect(body.result[0]!.accounting).toBeUndefined();
      expect(body.result[0]!.display).toEqual({ input_tokens: 400, cached_input_tokens: 500,
        output_tokens: 90, reasoning_output_tokens: 10, total_tokens: 1000 });
      // The details join is always read: the display projection is defined
      // over the annotations, so the opt-out only changes what leaves here.
      const sqlCall = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(sqlCall).toContain("accounting_json");
      expect(sqlCall).toContain("usage_details");
      const bindArgs = db.bind.mock.calls.at(-1) as unknown[];
      expect(bindArgs).toEqual(["u1", "2026-04-01T00:00:00.000Z", "2026-04-02T00:00:00.000Z"]);
    });

    it("keeps the annotations and the split by default", async () => {
      db.all.mockResolvedValue({ results: [] });
      await handleUsageRpc({
        method: "usage.get",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
      }, db);
      const sqlCall = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(sqlCall).toContain("accounting_json, COUNT(*) AS accounting_count");
      expect(sqlCall).toContain("GROUP BY hour_start, source, model, accounting_json");
      expect(sqlCall).toContain(
        "ORDER BY hour_start ASC, source, model, accounting_json",
      );
    });

    it("projects the counters and drops the annotations when projectAccounting is set", async () => {
      const basis = { input_tokens: 300, cached_input_tokens: 600, output_tokens: 90, reasoning_output_tokens: 10, total_tokens: 1000 };
      const group = { basis, counts: { input_total_tokens: 900, cache_read_input_tokens: 500, cache_write_input_tokens: 100,
          cache_write_5m_input_tokens: null, cache_write_1h_input_tokens: null, output_total_tokens: 100, reasoning_output_tokens: 10 },
        origin: "codex", model: "m", provider: "openai", route: null, service_tier: null,
        context_tokens_min: null, context_tokens_max: null, request_count: 1, quality: "reported",
        reported_costs: [], diagnostics: [] };
      db.all.mockResolvedValue({ results: [{
        source: "codex", model: "m", hour_start: "2026-04-01T10:00:00.000Z", ...basis, accounting_count: 1,
        accounting_json: JSON.stringify([{ status: "matched", basis, groups: [group] }]),
      }] });

      const response = await handleUsageRpc({
        method: "usage.get", userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z", toDate: "2026-04-02T00:00:00.000Z",
        projectAccounting: true,
      }, db);
      expect(await response.json()).toEqual({ result: [{
        source: "codex", model: "m", hour_start: "2026-04-01T10:00:00.000Z",
        input_tokens: 400, cached_input_tokens: 500, output_tokens: 90, reasoning_output_tokens: 10, total_tokens: 1000,
      }] });
    });

    it("should return 400 when params missing", async () => {
      const request = {
        method: "usage.get",
        userId: "",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
      } as GetUsageRequest;
      const response = await handleUsageRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // usage.getTotals
  // -------------------------------------------------------------------------

  describe("usage.getTotals", () => {
    it("returns the aggregate counters in one row", async () => {
      const totals = { input_tokens: 100, cached_input_tokens: 20, output_tokens: 30,
        reasoning_output_tokens: 5, total_tokens: 155, evidence_tokens: 0, approximate_tokens: 0 };
      db.first.mockResolvedValue(totals);
      const response = await handleUsageRpc({
        method: "usage.getTotals", userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z", toDate: "2026-04-02T00:00:00.000Z",
      }, db);
      expect(await response.json()).toEqual({ result: totals });
      const sql = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(sql).toContain("SUM(input_tokens)");
      expect(sql).not.toContain("usage_details");
      expect(sql).not.toContain("accounting_json");
      expect(db.bind.mock.calls.at(-1)).toEqual(["u1", "2026-04-01T00:00:00.000Z", "2026-04-02T00:00:00.000Z"]);
    });

    it("falls back to zeroed counters when the window is empty", async () => {
      db.first.mockResolvedValue(null);
      const response = await handleUsageRpc({
        method: "usage.getTotals", userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z", toDate: "2026-04-02T00:00:00.000Z",
      }, db);
      expect(await response.json()).toEqual({ result: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0,
        reasoning_output_tokens: 0, total_tokens: 0, evidence_tokens: 0, approximate_tokens: 0 } });
    });

    it.each([{ source: 123 }, { deviceId: {} }])(
      "rejects a non-string filter through the totals handler too: $source$deviceId",
      async (extra) => {
        const response = await handleUsageRpc({
          method: "usage.getTotals", userId: "u1",
          fromDate: "2026-04-01T00:00:00.000Z", toDate: "2026-04-02T00:00:00.000Z",
          ...extra,
        } as unknown as GetUsageRequest, db);
        expect(response.status).toBe(400);
        expect(db.prepare).not.toHaveBeenCalled();
      },
    );

    it("narrows the aggregate by source and device", async () => {
      db.first.mockResolvedValue(null);
      await handleUsageRpc({
        method: "usage.getTotals", userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z", toDate: "2026-04-02T00:00:00.000Z",
        source: "codex", deviceId: "d1",
      }, db);
      const sql = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(sql).toContain("source = ?");
      expect(sql).toContain("device_id = ?");
      expect(db.bind.mock.calls.at(-1)).toEqual([
        "u1", "2026-04-01T00:00:00.000Z", "2026-04-02T00:00:00.000Z", "codex", "d1",
      ]);
    });

    it("rejects a missing user or window", async () => {
      for (const req of [
        { method: "usage.getTotals" as const, userId: "", fromDate: "a", toDate: "b" },
        { method: "usage.getTotals" as const, userId: "u1", fromDate: "", toDate: "b" },
        { method: "usage.getTotals" as const, userId: "u1", fromDate: "a", toDate: "" },
      ]) {
        expect((await handleUsageRpc(req, db)).status).toBe(400);
      }
      expect(db.prepare).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // usage.getDeviceUsageBundle
  // -------------------------------------------------------------------------

  describe("usage.getDeviceUsageBundle", () => {
    it("should return bundled device summary, costDetails, and timeline in one batch", async () => {
      const mockSummary = [
        {
          device_id: "d2",
          alias: null,
          first_seen: "2026-04-01T10:00:00.000Z",
          last_seen: "2026-04-01T12:00:00.000Z",
          total_tokens: 2000,
          input_tokens: 1200,
          output_tokens: 800,
          cached_input_tokens: 0,
          reasoning_output_tokens: 0,
          sources: "codex",
          models: "gpt-4o",
        },
        {
          device_id: "d1",
          alias: "MacBook Pro",
          first_seen: "2026-04-01T10:00:00.000Z",
          last_seen: "2026-04-01T18:00:00.000Z",
          total_tokens: 10000,
          input_tokens: 6000,
          output_tokens: 4000,
          cached_input_tokens: 1000,
          reasoning_output_tokens: 0,
          sources: "claude-code,codex",
          models: "claude-sonnet-4,gpt-4o",
        },
      ];
      const mockDetails = [
        {
          device_id: "d1",
          source: "claude-code",
          model: "claude-sonnet-4",
          input_tokens: 6000,
          output_tokens: 4000,
          cached_input_tokens: 1000,
          reasoning_output_tokens: 50,
        },
      ];
      const mockTimeline = [
        {
          date: "2026-04-02",
          device_id: "d1",
          total_tokens: 3000,
          input_tokens: 2000,
          output_tokens: 1000,
          cached_input_tokens: 200,
        },
        {
          date: "2026-04-01",
          device_id: "d2",
          total_tokens: 1000,
          input_tokens: 600,
          output_tokens: 400,
          cached_input_tokens: 0,
        },
        {
          date: "2026-04-01",
          device_id: "d1",
          total_tokens: 5000,
          input_tokens: 3000,
          output_tokens: 2000,
          cached_input_tokens: 500,
        },
      ];
      db.batch.mockResolvedValue([
        { results: mockSummary },
        { results: mockDetails },
        { results: mockTimeline },
      ]);

      const request: GetDeviceUsageBundleRequest = {
        method: "usage.getDeviceUsageBundle",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-03T00:00:00.000Z",
      };
      const response = await handleUsageRpc(request, db);
      const body = (await response.json()) as {
        result: {
          summary: Array<{ device_id: string }>;
          costDetails: Array<{ reasoning_output_tokens: number }>;
          timeline: Array<{ date: string; device_id: string }>;
        };
      };

      expect(response.status).toBe(200);
      expect(db.batch).toHaveBeenCalledTimes(1);
      expect(db.batch.mock.calls[0]?.[0]).toHaveLength(3);
      // Summary sorted by total_tokens desc, timeline sorted by date asc then device_id asc
      expect(body.result.summary.map((r) => r.device_id)).toEqual(["d1", "d2"]);
      expect(body.result.costDetails[0]?.reasoning_output_tokens).toBe(50);
      expect(body.result.timeline.map((r) => `${r.date}:${r.device_id}`)).toEqual([
        "2026-04-01:d1",
        "2026-04-01:d2",
        "2026-04-02:d1",
      ]);
      // Cost detail SQL must SUM reasoning so pin-test fails if the column is dropped
      const costSql = String(db.prepare.mock.calls[1]?.[0] ?? "");
      expect(costSql).toContain("reasoning_output_tokens");
    });

    it("should return 400 when params missing", async () => {
      const request = {
        method: "usage.getDeviceUsageBundle",
        userId: "",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
      } as GetDeviceUsageBundleRequest;
      const response = await handleUsageRpc(request, db);

      expect(response.status).toBe(400);
    });

    it("applies a non-zero tzOffset to daily timeline aggregation (inlines offset into GROUP BY)", async () => {
      db.batch.mockResolvedValue([{ results: [] }, { results: [] }, { results: [] }]);
      const request: GetDeviceUsageBundleRequest = {
        method: "usage.getDeviceUsageBundle",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
        tzOffset: -480, // UTC-8
      };
      const response = await handleUsageRpc(request, db);
      expect(response.status).toBe(200);
      const timelineSql = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(timelineSql).toContain("480 minutes");
      const bindArgs = db.bind.mock.calls.at(-1) as unknown[];
      expect(bindArgs[0]).toBe("480");
      expect(bindArgs[1]).toBe("u1");
    });

    it("clamps invalid tzOffset (NaN) and out-of-range tzOffset (|tz| > 840) to 0", async () => {
      for (const tzOffset of [Number.NaN, 9999]) {
        db.prepare.mockClear();
        db.batch.mockResolvedValue([{ results: [] }, { results: [] }, { results: [] }]);
        const response = await handleUsageRpc(
          {
            method: "usage.getDeviceUsageBundle",
            userId: "u1",
            fromDate: "2026-04-01T00:00:00.000Z",
            toDate: "2026-04-02T00:00:00.000Z",
            tzOffset,
          },
          db,
        );
        expect(response.status).toBe(200);
        const timelineSql = db.prepare.mock.calls.at(-1)?.[0] as string;
        expect(timelineSql).not.toContain("minutes");
      }
    });

    it("supports half-hour granularity (no date() wrapping)", async () => {
      db.batch.mockResolvedValue([{ results: [] }, { results: [] }, { results: [] }]);
      const request: GetDeviceUsageBundleRequest = {
        method: "usage.getDeviceUsageBundle",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
        granularity: "half-hour",
      };
      const response = await handleUsageRpc(request, db);
      expect(response.status).toBe(200);
      const timelineSql = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(timelineSql).toMatch(/ur\.hour_start\s+AS date/);
      expect(timelineSql).not.toContain("date(ur.hour_start)");
    });
    it("computes first/last seen by epoch so legacy offset rows cannot invert them", async () => {
      db.batch.mockResolvedValue([{ results: [] }, { results: [] }, { results: [] }]);
      await handleUsageRpc({
        method: "usage.getDeviceUsageBundle", userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z", toDate: "2026-04-02T00:00:00.000Z",
      }, db);

      const summarySql = String(db.prepare.mock.calls[0]?.[0]);
      expect(summarySql).toContain("MIN(julianday(ur.hour_start))");
      expect(summarySql).toContain("MAX(julianday(ur.hour_start))");
    });

    it("projects the device counters when projectAccounting is set", async () => {
      const basis = { input_tokens: 300, cached_input_tokens: 600, output_tokens: 90, reasoning_output_tokens: 10, total_tokens: 1000 };
      const group = { basis, counts: { input_total_tokens: 900, cache_read_input_tokens: 500, cache_write_input_tokens: 100,
          cache_write_5m_input_tokens: null, cache_write_1h_input_tokens: null, output_total_tokens: 100, reasoning_output_tokens: 10 },
        origin: "codex", model: "m", provider: "openai", route: null, service_tier: null,
        context_tokens_min: null, context_tokens_max: null, request_count: 1, quality: "reported",
        reported_costs: [], diagnostics: [] };
      db.batch.mockResolvedValue([
        { results: [{
          device_id: "d1", alias: null, first_seen: "2026-04-01T10:00:00.000Z", last_seen: "2026-04-01T10:00:00.000Z",
          ...basis, sources: "codex", models: "m", accounting_count: 1,
          accounting_json: JSON.stringify([{ status: "matched", basis, groups: [group] }]),
        }] },
        { results: [] },
        { results: [] },
      ]);

      const body = await (await handleUsageRpc({
        method: "usage.getDeviceUsageBundle", userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z", toDate: "2026-04-02T00:00:00.000Z",
        projectAccounting: true,
      }, db)).json() as { result: { summary: Array<Record<string, unknown>> } };

      expect(body.result.summary[0]).toMatchObject({
        device_id: "d1", input_tokens: 400, cached_input_tokens: 500, output_tokens: 90,
        reasoning_output_tokens: 10, total_tokens: 1000,
      });
      expect(body.result.summary[0]!.accounting).toBeUndefined();
    });

    it("rejects a missing or unparseable window bound", async () => {
      for (const req of [
        { method: "usage.getDeviceUsageBundle" as const, userId: "u1", fromDate: "", toDate: "2026-04-02T00:00:00.000Z" },
        { method: "usage.getDeviceUsageBundle" as const, userId: "u1", fromDate: "2026-04-01T00:00:00.000Z", toDate: "" },
      ]) {
        expect((await handleUsageRpc(req, db)).status).toBe(400);
      }
      expect(db.prepare).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // usage.getHourlyProfile
  // -------------------------------------------------------------------------

  describe("usage.getHourlyProfile", () => {
    it("should return hourly weekday/weekend buckets", async () => {
      const mockBuckets = [{ hour: 9, is_weekend: 0, total_tokens: 1500 }];
      db.all.mockResolvedValue({ results: mockBuckets });

      const request: GetHourlyProfileRequest = {
        method: "usage.getHourlyProfile",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
      };
      const response = await handleUsageRpc(request, db);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: mockBuckets });
    });

    it("applies validated tzOffset and optional source/deviceId filters", async () => {
      db.all.mockResolvedValue({ results: [] });

      const request: GetHourlyProfileRequest = {
        method: "usage.getHourlyProfile",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-02T00:00:00.000Z",
        tzOffset: -480,
        source: "codex",
        deviceId: "dev-1",
      };
      const response = await handleUsageRpc(request, db);
      expect(response.status).toBe(200);
      const sqlCall = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(sqlCall).toContain("480 minutes");
      expect(sqlCall).toContain("source = ?");
      expect(sqlCall).toContain("device_id = ?");
      const bindArgs = db.bind.mock.calls.at(-1) as unknown[];
      expect(bindArgs).toEqual([
        "u1",
        "2026-04-01T00:00:00.000Z",
        "2026-04-02T00:00:00.000Z",
        "codex",
        "dev-1",
      ]);
    });

    it("clamps invalid/out-of-range tzOffset to 0", async () => {
      db.all.mockResolvedValue({ results: [] });
      for (const tzOffset of [Number.NaN, 9999]) {
        const response = await handleUsageRpc(
          {
            method: "usage.getHourlyProfile",
            userId: "u1",
            fromDate: "2026-04-01T00:00:00.000Z",
            toDate: "2026-04-02T00:00:00.000Z",
            tzOffset,
          },
          db,
        );
        expect(response.status).toBe(200);
        const sqlCall = db.prepare.mock.calls.at(-1)?.[0] as string;
        expect(sqlCall).not.toContain("minutes");
      }
    });

    it("should return 400 when required params are missing", async () => {
      const response = await handleUsageRpc(
        {
          method: "usage.getHourlyProfile",
          userId: "",
          fromDate: "2026-04-01T00:00:00.000Z",
          toDate: "2026-04-02T00:00:00.000Z",
        },
        db,
      );
      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // usage.get (includeAccounting: false)
  // -------------------------------------------------------------------------

  describe("usage.get includeAccounting: false", () => {
    it("omits per-row accounting when includeAccounting is false", async () => {
      db.all.mockResolvedValue({
        results: [
          {
            source: "claude-code",
            model: "claude-sonnet-4",
            hour_start: "2026-04-01",
            input_tokens: 100,
            cached_input_tokens: 0,
            output_tokens: 50,
            reasoning_output_tokens: 0,
            total_tokens: 150,
            accounting_json: JSON.stringify({
              status: "pending",
              basis: {
                input_tokens: 100,
                cached_input_tokens: 0,
                output_tokens: 50,
                reasoning_output_tokens: 0,
                total_tokens: 150,
              },
              groups: [],
            }),
            accounting_count: 1,
          },
        ],
      });
      const response = await handleUsageRpc(
        {
          method: "usage.get",
          userId: "u1",
          fromDate: "2026-04-01T00:00:00.000Z",
          toDate: "2026-04-02T00:00:00.000Z",
          granularity: "day",
          includeAccounting: false,
        },
        db,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result: Array<Record<string, unknown>> };
      expect(body.result[0]).not.toHaveProperty("accounting");
    });
  });

  // -------------------------------------------------------------------------
  // usage.getSessionUsageProfile
  // -------------------------------------------------------------------------

  describe("usage.getSessionUsageProfile", () => {
    it("returns batched summary and local half-hour slots", async () => {
      const summaryRow = {
        input_tokens: 1000,
        cached_input_tokens: 200,
        output_tokens: 500,
        reasoning_output_tokens: 100,
        total_tokens: 1800,
      };
      const slotRows = [
        {
          day_of_week: 1,
          hour: 14,
          is_half: 1,
          hour_start: "2026-04-06T06:30:00.000Z",
          total_tokens: 1800,
        },
      ];
      db.batch.mockResolvedValue([{ results: [summaryRow] }, { results: slotRows }]);

      const request: GetSessionUsageProfileRequest = {
        method: "usage.getSessionUsageProfile",
        userId: "u1",
        fromDate: "2026-04-01T00:00:00.000Z",
        toDate: "2026-04-08T00:00:00.000Z",
        tzOffset: -480,
      };
      const response = await handleUsageRpc(request, db);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        result: { summary: summaryRow, slots: slotRows },
      });
      const slotsSql = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(slotsSql).toContain("480 minutes");
    });

    it("falls back to zero summary and clamps invalid tzOffset", async () => {
      db.batch.mockResolvedValue([{ results: [] }, { results: [] }]);
      const response = await handleUsageRpc(
        {
          method: "usage.getSessionUsageProfile",
          userId: "u1",
          fromDate: "2026-04-01T00:00:00.000Z",
          toDate: "2026-04-08T00:00:00.000Z",
          tzOffset: 9999,
        },
        db,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        result: {
          summary: {
            input_tokens: 0,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            total_tokens: 0,
          },
          slots: [],
        },
      });
      const slotsSql = db.prepare.mock.calls.at(-1)?.[0] as string;
      expect(slotsSql).not.toContain("minutes");
    });

    it("returns 400 when required params are missing", async () => {
      const response = await handleUsageRpc(
        {
          method: "usage.getSessionUsageProfile",
          userId: "",
          fromDate: "2026-04-01T00:00:00.000Z",
          toDate: "2026-04-08T00:00:00.000Z",
        },
        db,
      );
      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // Unknown method
  // -------------------------------------------------------------------------

  describe("unknown method", () => {
    it("should return 400 for unknown method", async () => {
      const request = { method: "usage.unknown" } as unknown as GetUsageRequest;
      const response = await handleUsageRpc(request, db);

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain("Unknown usage method");
    });
  });
});
