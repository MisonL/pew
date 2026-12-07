import { afterEach, describe, expect, it, vi } from "vitest";
import { createD1Adapter } from "./d1-adapter";
import { createD1HttpServer } from "./d1-http";
import { createKvAdapter } from "./kv-adapter";
import { createRqliteDdlExecutor } from "./rqlite-client";

/** Branch-level edge cases: defaults, null headers and non-Error throws. */

const BASE = "http://rqlite:4001";
const TOKEN = "t";

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status < 400,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

describe("adapter defaults and null branches", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("falls back to the global fetch when no fetchImpl is injected", async () => {
    const stub = vi.fn().mockResolvedValue(jsonResponse({ results: [{ rows: [{ a: 1 }] }] }));
    vi.stubGlobal("fetch", stub);
    const db = createD1Adapter({ baseUrl: BASE, token: TOKEN });
    await db.prepare("SELECT 1").all();
    expect(stub).toHaveBeenCalled();
  });

  it("treats an empty results array as no rows in all()", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ results: [] }));
    const db = createD1Adapter({ baseUrl: BASE, token: TOKEN, fetchImpl });
    const res = await db.prepare("SELECT 1").all();
    expect(res.results).toEqual([]);
    expect(res.success).toBe(true);
  });

  it("returns null from first() when the body has no results", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({}));
    const db = createD1Adapter({ baseUrl: BASE, token: TOKEN, fetchImpl });
    expect(await db.prepare("SELECT 1").first()).toBeNull();
  });

  it("d1-http isAuthorized answers false for a missing header and true for the expected one", () => {
    const server = createD1HttpServer({ baseUrl: BASE, token: TOKEN, fetchImpl: vi.fn() as never });
    expect(server.isAuthorized(null)).toBe(false);
    expect(server.isAuthorized(`Bearer ${TOKEN}`)).toBe(true);
  });

  it("d1-http pads the envelope and surfaces the message when the batch throws a non-Error", async () => {
    const fetchImpl = vi.fn();
    const server = createD1HttpServer({ baseUrl: BASE, token: TOKEN, fetchImpl });
    // An invalid body makes db.prepare throw before any fetch happens.
    const res = await server.handle(
      new Request("http://d1-http:8788/query", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ batch: [{ sql: 12345, params: [] }] }),
      }),
    );
    const body = (await res.json()) as { success: boolean; result: unknown[]; errors: Array<{ message: string }> };
    expect(body.success).toBe(false);
    expect(body.result).toHaveLength(1);
    expect(body.errors[0]?.message).toBeTruthy();
  });

  it("tolerates an empty results array in strong() and run()", async () => {
    // rqlite answers some statements (e.g. a seed INSERT without RETURNING)
    // with an empty results array. The ?? {} fallback must absorb that rather
    // than assertNoError(undefined).
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ results: [] }));
    const db = createD1Adapter({ baseUrl: BASE, token: TOKEN, fetchImpl });
    const strong = await db.prepare("SELECT 1").strong();
    expect(strong.results).toEqual([]);
    const run = await db.prepare("INSERT INTO t VALUES (1)").run();
    expect(run.success).toBe(true);
  });

  it("kv list() with no options lists everything with the default page size", async () => {
    const rows = new Map([["a", { value: "1", expires_at: null }], ["b", { value: "2", expires_at: null }]]);
    const db = {
      prepare: () => ({
        bind: () => ({
          all: async () => ({ results: [...rows.keys()].map((key) => ({ key })), meta: {} }),
        }),
      }),
    };
    const kv = createKvAdapter({ db: db as never });
    const page = await kv.list();
    expect(page.keys.map((k) => k.name)).toEqual(["a", "b"]);
    expect(page.list_complete).toBe(true);
  });

  it("reports zero swept rows when the driver omits the changes meta", async () => {
    const db = {
      prepare: () => ({
        bind: () => ({ run: async () => ({ meta: {} }) }),
      }),
    };
    const kv = createKvAdapter({ db: db as never });
    await expect(kv.sweepExpired()).resolves.toBe(0);
  });

  it("rqlite DDL falls back to the global fetch when no fetchImpl is injected", async () => {
    const stub = vi.fn().mockResolvedValue(jsonResponse({ results: [{}] }));
    vi.stubGlobal("fetch", stub);
    const exec = createRqliteDdlExecutor({ baseUrl: BASE });
    await exec(["CREATE TABLE t (a TEXT)"]);
    expect(stub).toHaveBeenCalled();
  });
});

describe("d1-http batch happy path", () => {
  it("wraps a multi-statement batch in one envelope", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({
      results: [
        { rows: [{ a: 1 }] },
        { rows_affected: 2, last_insert_id: 3 },
      ],
    }));
    const server = createD1HttpServer({ baseUrl: BASE, token: TOKEN, fetchImpl });
    const res = await server.handle(
      new Request("http://d1-http:8788/query", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ batch: [{ sql: "SELECT a FROM t", params: [] }, { sql: "UPDATE t SET a = 1" }] }),
      }),
    );
    const body = (await res.json()) as { success: boolean; result: unknown[]; errors: unknown[] };
    expect(body.success).toBe(true);
    expect(body.result).toHaveLength(2);
    expect(body.errors).toEqual([]);
  });
});

describe("d1-http single-statement shape", () => {
  const post = (server: ReturnType<typeof createD1HttpServer>, payload: unknown) =>
    server.handle(
      new Request("http://d1-http:8788/query", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    );

  it("wraps {sql, params} into a one-element batch", async () => {
    // lib/d1.ts posts a single statement without a batch array; the adapter
    // must see it through the same /db/request path as a real batch.
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ results: [{ rows: [{ ok: 1 }] }] }));
    const server = createD1HttpServer({ baseUrl: BASE, token: TOKEN, fetchImpl });
    const res = await post(server, { sql: "SELECT 1", params: [7] });
    const body = (await res.json()) as { success: boolean; result: unknown[] };
    expect(body.success).toBe(true);
    expect(body.result).toHaveLength(1);
    const firstCall = fetchImpl.mock.calls[0];
    if (firstCall === undefined) throw new Error("adapter never called the transport");
    const sent = JSON.parse((firstCall[1] as { body: string }).body) as unknown[][];
    expect(sent).toEqual([["SELECT 1", 7]]);
  });

  it("defaults a request with neither sql nor params to an empty statement", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ results: [{ rows: [] }] }));
    const server = createD1HttpServer({ baseUrl: BASE, token: TOKEN, fetchImpl });
    const res = await post(server, {});
    expect(((await res.json()) as { success: boolean }).success).toBe(true);
    const firstCall = fetchImpl.mock.calls[0];
    if (firstCall === undefined) throw new Error("adapter never called the transport");
    const sent = JSON.parse((firstCall[1] as { body: string }).body) as unknown[][];
    expect(sent).toEqual([[""]]);
  });

  it("surfaces a non-Error throw from the transport as the message", async () => {
    const fetchImpl = vi.fn().mockImplementation(() => {
      throw "rqlite down";
    });
    const server = createD1HttpServer({ baseUrl: BASE, token: TOKEN, fetchImpl: fetchImpl as never });
    const res = await post(server, { sql: "SELECT 1" });
    const body = (await res.json()) as { success: boolean; errors: Array<{ message: string }> };
    expect(body.success).toBe(false);
    expect(body.errors[0]?.message).toBe("rqlite down");
  });
});
