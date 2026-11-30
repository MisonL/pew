import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMockDbRead, createMockDbWrite } from "./test-utils";

vi.mock("@/lib/db", () => ({
  getDbRead: vi.fn(),
  getDbWrite: vi.fn(),
  resetDb: vi.fn(),
}));

const mockQuery = vi.fn();
vi.mock("@/lib/d1", () => ({
  getD1Client: () => ({ query: mockQuery, execute: vi.fn(), batch: vi.fn() }),
  resetD1Client: vi.fn(),
}));

vi.mock("@/auth", () => ({ shouldUseSecureCookies: () => false }));

import { POST } from "@/app/api/auth/register/route";
import { getDbRead, getDbWrite } from "@/lib/db";
import { MAX_AUTH_BODY_BYTES } from "@pew/core";
import { AUTH_REGISTER_RATE_LIMIT, inMemoryRateLimiter } from "@/lib/rate-limit";

const mockGetDbWrite = getDbWrite as unknown as ReturnType<typeof vi.fn>;
const mockGetDbRead = getDbRead as unknown as ReturnType<typeof vi.fn>;

function post(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  );
}

describe("POST /api/auth/register", () => {
  let dbWrite: ReturnType<typeof createMockDbWrite>;
  let dbRead: ReturnType<typeof createMockDbRead>;

  beforeEach(() => {
    inMemoryRateLimiter.reset();
    mockQuery.mockReset();
    dbWrite = createMockDbWrite();
    dbRead = createMockDbRead();
    mockGetDbWrite.mockResolvedValue(dbWrite);
    mockGetDbRead.mockResolvedValue(dbRead);
    dbRead.getAppSetting.mockResolvedValue("true");
  });

  it("rejects invalid JSON", async () => {
    const res = await post("{not json");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/json/i);
  });

  it("rejects a JSON literal null body with 400", async () => {
    // JSON.parse("null") is valid JSON; the route read `body.email` off it and
    // threw a TypeError, turning an input error into a 500.
    const res = await post("null");
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/json/i);
  });

  it("rejects a malformed email", async () => {
    const res = await post({ email: "not-an-email", password: "password123" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/email/i);
  });

  it("coerces non-string fields instead of crashing", async () => {
    const res = await post({ email: 123, name: null, password: 456, inviteCode: 789 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/email/i);
  });

  it("rejects a short password", async () => {
    const res = await post({ email: "a@b.c", password: "short" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/8 characters/);
  });

  it("rejects an oversized display name", async () => {
    // The route trims first; the bound matches the admin forms so a name
    // cannot bloat every response that carries the user.
    const res = await post({
      email: "big@x.y",
      name: "n".repeat(65),
      password: "password123",
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("64");
  });


  it("bootstraps the first admin when the instance is empty", async () => {
    // Both the route's mode check and bootstrapAdmin's own guard count users.
    mockQuery.mockResolvedValue({ results: [{ n: 0 }] });
    dbWrite.batch.mockResolvedValueOnce([
      { results: [], meta: { changes: 1, duration: 0 } },
      { results: [], meta: { changes: 1, duration: 0 } },
    ]);

    const res = await post({ email: "a@b.c", name: "A", password: "password123" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, admin: true });
    expect(dbWrite.batch).toHaveBeenCalled();
  });

  it("registers via invite when users already exist", async () => {
    mockQuery.mockResolvedValue({ results: [{ n: 1 }] }); // instance has users
    dbWrite.execute
      .mockResolvedValueOnce({ changes: 1, duration: 0 }) // consume invite
      .mockResolvedValueOnce({ changes: 1, duration: 0 }); // insert user

    const res = await post({ email: "n@x.y", name: "N", password: "password123", inviteCode: "ABCD2345" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, admin: false });
  });

  it("stores NULL, not the email address, when the display name is blank", async () => {
    // users.name is rendered on the public profile and the leaderboard
    // (nickname ?? name). Defaulting it to the email put every registrant's
    // address on public pages; display layers already fall back to
    // "Anonymous" for a null name.
    mockQuery.mockResolvedValue({ results: [{ n: 1 }] });
    dbWrite.execute
      .mockResolvedValueOnce({ changes: 1, duration: 0 }) // consume invite
      .mockResolvedValueOnce({ changes: 1, duration: 0 }); // insert user

    const res = await post({
      email: "blank@x.y",
      password: "password123",
      inviteCode: "ABCD2345",
    });
    expect(res.status).toBe(200);
    const insert = dbWrite.execute.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO users"));
    expect(insert).toBeDefined();
    expect((insert![1] as unknown[])[2]).toBeNull();
  });

  it("maps an invite rejection to 400", async () => {
    mockQuery.mockResolvedValueOnce({ results: [{ n: 1 }] });
    dbWrite.execute.mockResolvedValueOnce({ changes: 0, duration: 0 }); // code invalid

    const res = await post({ email: "n@x.y", password: "password123", inviteCode: "ABCD2345" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/invite/i);
  });

  it("maps an unexpected failure to 500 without echoing internals", async () => {
    mockQuery.mockResolvedValueOnce({ results: [{ n: 0 }] });
    dbWrite.batch.mockRejectedValueOnce(new Error("disk I/O error"));

    const res = await post({ email: "a@b.c", password: "password123" });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Registration failed");
  });

  it("maps a concurrent-setup UNIQUE collision to 400 already set up", async () => {
    // Both requests passed the "users is empty" pre-check; this one lost the
    // race and hit the users.email UNIQUE index (or instance_setup's PK)
    // inside the batch. It must read as "already set up" (400), not a 500.
    mockQuery.mockResolvedValue({ results: [{ n: 0 }] });
    dbWrite.batch.mockRejectedValueOnce(new Error("UNIQUE constraint failed: users.email"));

    const res = await post({ email: "a@b.c", password: "password123" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/already set up/i);
  });

  it("does not relabel an invite-path UNIQUE failure as already set up", async () => {
    // On the invite path a UNIQUE failure is a duplicate email, not a setup
    // race; the bootstrap-only mapping must not leak into it. It also is not
    // a server fault: registering an address that exists is a normal outcome
    // (sign in instead), so the answer is 409 with a named cause.
    mockQuery.mockResolvedValueOnce({ results: [{ n: 1 }] });
    dbWrite.execute
      .mockResolvedValueOnce({ changes: 1, duration: 0 }) // consume invite
      .mockRejectedValueOnce(new Error("UNIQUE constraint failed: users.email")) // insert user
      .mockResolvedValueOnce({ changes: 1, duration: 0 }); // release invite (best-effort)

    const res = await post({ email: "n@x.y", password: "password123", inviteCode: "ABCD2345" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/already registered/i);
  });

  it("does not echo internal text that merely contains an allowlisted word", async () => {
    // The old guard was /invite|already/i, so an unmigrated database leaking
    // "no such table: invite_codes" was returned verbatim to an
    // unauthenticated caller. Only the exact client-facing messages echo now.
    mockQuery.mockResolvedValueOnce({ results: [{ n: 1 }] });
    dbWrite.execute.mockRejectedValueOnce(new Error("no such table: invite_codes"));

    const res = await post({ email: "n@x.y", password: "password123", inviteCode: "ABCD2345" });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Registration failed");
  });

  it("returns 429 once the per-IP bucket is exhausted, before any DB or password work", async () => {
    // A public endpoint that runs scrypt synchronously needs an IP cap that
    // trips before the work starts; otherwise it is an anonymous CPU sink.
    mockQuery.mockResolvedValue({ results: [{ n: 1 }] });
    const statuses: number[] = [];
    for (let i = 0; i < AUTH_REGISTER_RATE_LIMIT.maxRequests + 1; i++) {
      const res = await post({ email: "n@x.y", password: "password123" });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, -1).every((s) => s !== 429)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    const limited = await post({ email: "n@x.y", password: "password123" });
    expect(limited.headers.get("Retry-After")).toBeTruthy();
    // The limiter ran before the body was even parsed: a malformed body from
    // the same exhausted bucket is still 429, never 400.
    const malformed = await post("{not json");
    expect(malformed.status).toBe(429);
  });

  it("answers 503 + Retry-After when the derivation slot is exhausted", async () => {
    // The instance is saturated, not the request: 400 would blame the caller's
    // input and 500 would say "server fault, do not retry as-is". 503 is the
    // status a client can actually back off on.
    mockQuery.mockResolvedValue({ results: [{ n: 1 }] });
    const { setScryptSlotForced } = await import("@/lib/credentials");
    setScryptSlotForced(true);
    try {
      const res = await post({ email: "n@x.y", password: "password123", inviteCode: "ABCD2345" });
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBeTruthy();
      // The invite is not consumed and no user row is written.
      expect(dbWrite.execute).not.toHaveBeenCalled();
    } finally {
      setScryptSlotForced(false);
    }
  });
  it("rejects a body larger than the auth cap with413", async () => {
    const res = await post({
      email: "big@test.com",
      password: "12345678",
      name: "x".repeat(MAX_AUTH_BODY_BYTES),
    });
    expect(res.status).toBe(413);
  });
  
});
