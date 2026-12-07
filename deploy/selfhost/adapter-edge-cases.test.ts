import { describe, expect, it, vi } from "vitest";
import { createD1Adapter } from "./d1-adapter";
import { createD1HttpServer } from "./d1-http";

/**
 * Error-path branches shared by the D1 adapter and the d1-http envelope:
 * non-JSON responses, missing result arrays and a body that is not JSON.
 */

const BASE = "http://rqlite:4001";
const TOKEN = "t";

describe("d1-adapter error-path branches", () => {
  it("surfaces the HTTP status when the body is not JSON", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: () => Promise.reject(new SyntaxError("Unexpected token <")),
    } as unknown as Response);
    const db = createD1Adapter({ baseUrl: BASE, token: TOKEN, fetchImpl });
    await expect(db.prepare("SELECT 1").all()).rejects.toThrow("rqlite HTTP 502");
  });

  it("surfaces the HTTP status when an OK response still has no parseable body", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.reject(new SyntaxError("empty")),
    } as unknown as Response);
    const db = createD1Adapter({ baseUrl: BASE, token: TOKEN, fetchImpl });
    await expect(db.prepare("SELECT 1").all()).rejects.toThrow("rqlite HTTP 200");
  });

  it("returns no rows when the body carries no results array", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    } as unknown as Response);
    const db = createD1Adapter({ baseUrl: BASE, token: TOKEN, fetchImpl });
    const res = await db.prepare("SELECT 1").all();
    expect(res.results).toEqual([]);
  });

  it("throws the body-level error on an OK response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ error: "rqlite node is shutting down" }),
    } as unknown as Response);
    const db = createD1Adapter({ baseUrl: BASE, token: TOKEN, fetchImpl });
    await expect(db.prepare("SELECT 1").all()).rejects.toThrow("rqlite node is shutting down");
  });
});

describe("d1-http request validation", () => {
  it("answers 400 with the D1 error envelope for a body that is not JSON", async () => {
    const server = createD1HttpServer({ baseUrl: BASE, token: TOKEN, fetchImpl: vi.fn() as never });
    const res = await server.handle(
      new Request("http://d1-http:8788/query", {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: "not json{",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, result: [], errors: [{ message: "Invalid JSON" }] });
  });
});
