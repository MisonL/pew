import { describe, it, expect, vi } from "vitest";
import { handleUsageRpc } from "./usage";
import { handleSessionsRpc } from "./sessions";
import type { D1Database } from "@cloudflare/workers-types";

// Window and enum contracts on the shared-secret RPC boundary. The public
// web routes check these too (isInvertedRange, VALID_GRANULARITIES), but the
// RPC is a second entry point and must not depend on every caller getting it
// right: an inverted window used to answer 200 with an empty result — the
// caller's date error was indistinguishable from a real empty account.

const noSqlDb = {
  prepare: () => {
    throw new Error("the guard should reject before any SQL");
  },
} as unknown as D1Database;

type Handler = (req: never, db: D1Database) => Promise<Response>;

const usage = (method: string, extra: Record<string, unknown> = {}) =>
  ({ method, userId: "u1", fromDate: "2026-04-01T00:00:00.000Z", toDate: "2026-04-02T00:00:00.000Z", ...extra }) as never;

describe("RPC window guards", () => {
  const inverted: Array<[string, Handler, Record<string, unknown>]> = [
    ["usage.get", handleUsageRpc, {}],
    ["usage.getTotals", handleUsageRpc, {}],
    ["usage.getDeviceUsageBundle", handleUsageRpc, {}],
    ["sessions.list", handleSessionsRpc, {}],
  ];

  it.each(inverted)("%s rejects an inverted window before any SQL", async (method, handler) => {
    const req = usage(method, { fromDate: "2026-04-02T00:00:00.000Z", toDate: "2026-04-01T00:00:00.000Z" });
    const res = await handler(req, noSqlDb);
    expect(res.status).toBe(400);
  });

  it("binds a bare upper bound as the end of that day", async () => {
    // Binding the bare day's own midnight made `hour_start < ?` exclude the
    // entire day — records at 12:00 could not satisfy it.
    const binds: unknown[][] = [];
    const db = {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn((...args: unknown[]) => { binds.push(args); return db; }),
      all: vi.fn().mockResolvedValue({ results: [] }),
      first: vi.fn(),
    } as unknown as D1Database;
    const res = await handleUsageRpc(usage("usage.get", { fromDate: "2026-04-02", toDate: "2026-04-02" }) as never, db);
    expect(res.status).toBe(200);
    expect(binds[0]).toContain("2026-04-02T00:00:00.000Z");
    expect(binds[0]).toContain("2026-04-03T00:00:00.000Z");
  });
});

describe("RPC granularity guard", () => {
  it("rejects an unknown granularity instead of aggregating by half-hour", async () => {
    for (const method of ["usage.get", "usage.getDeviceUsageBundle"]) {
      const res = await handleUsageRpc(usage(method, { granularity: "bogus" }) as never, noSqlDb);
      expect(res.status, method).toBe(400);
    }
  });

  it("keeps per-method defaults when granularity is absent", async () => {
    // usage.get defaults to half-hour columns, the device bundle to day
    // columns; the guard must not change the default shapes.
    const sqls: string[] = [];
    const db = {
      prepare: vi.fn((sql: string) => { sqls.push(sql); return db; }),
      bind: vi.fn().mockReturnThis(),
      all: vi.fn().mockResolvedValue({ results: [] }),
      first: vi.fn(),
      batch: vi.fn(async () => [{ results: [] }, { results: [] }, { results: [] }]),
    } as unknown as D1Database;
    expect((await handleUsageRpc(usage("usage.get") as never, db)).status).toBe(200);
    expect(sqls[0]).toContain("hour_start, source, model");
    sqls.length = 0;
    expect((await handleUsageRpc(usage("usage.getDeviceUsageBundle") as never, db)).status).toBe(200);
    expect(sqls.some((s) => s.includes("date(ur.hour_start)"))).toBe(true);
  });
});
