import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock("@/lib/db", () => ({
  getDbRead: vi.fn(),
  getDbWrite: vi.fn(),
  resetDb: vi.fn(),
}));

vi.mock("@/auth", () => ({
  shouldUseSecureCookies: vi.fn(() => false),
}));

import { POST } from "@/app/api/auth/verify-invite/route";
import * as dbModule from "@/lib/db";
import { inMemoryRateLimiter } from "@/lib/rate-limit";
import { createMockDbRead } from "./test-utils";

const { shouldUseSecureCookies } = (await import("@/auth")) as unknown as {
  shouldUseSecureCookies: ReturnType<typeof vi.fn>;
};

function makeRequest(body?: unknown): Request {
  if (body === undefined) {
    return new Request("http://localhost:7020/api/auth/verify-invite", {
      method: "POST",
    });
  }
  return new Request("http://localhost:7020/api/auth/verify-invite", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("POST /api/auth/verify-invite", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;

  beforeEach(() => {
    vi.clearAllMocks();
    // The route is rate limited per IP; without a reset the earlier assertions
    // in this file would consume the window and 429 a later one.
    inMemoryRateLimiter.reset();
    mockDbRead = createMockDbRead();
    vi.mocked(dbModule.getDbRead).mockResolvedValue(
      mockDbRead as any
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rate limits repeated checks by IP without consuming the code", async () => {
    mockDbRead.checkInviteCodeExists.mockResolvedValue({ id: 42, used_by: null });
    for (let i = 0; i < 5; i++) {
      expect((await POST(makeRequest({ code: "A3K9X2M4" }))).status).toBe(200);
    }
    const limited = await POST(makeRequest({ code: "A3K9X2M4" }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();
    // The check itself is read-only, so a throttled caller never changes state.
    expect(mockDbRead.checkInviteCodeExists).toHaveBeenCalledTimes(5);
  });

  it("should return valid=true for unused code", async () => {
    mockDbRead.checkInviteCodeExists.mockResolvedValueOnce({ id: 42, used_by: null });

    const res = await POST(makeRequest({ code: "A3K9X2M4" }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.valid).toBe(true);
  });

  it("should set pew-invite-code cookie in response", async () => {
    mockDbRead.checkInviteCodeExists.mockResolvedValueOnce({ id: 42, used_by: null });

    const res = await POST(makeRequest({ code: "A3K9X2M4" }));
    expect(res.status).toBe(200);

    // The response sets a credential cookie; a shared cache must not store it.
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const setCookie = res.headers.get("set-cookie");
    expect(setCookie).toBeDefined();
    expect(setCookie).toContain("pew-invite-code=A3K9X2M4");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Max-Age=600");
    expect(setCookie).toContain("SameSite=lax");
  });

  it("should set Secure flag when shouldUseSecureCookies returns true", async () => {
    shouldUseSecureCookies.mockReturnValueOnce(true);
    mockDbRead.checkInviteCodeExists.mockResolvedValueOnce({ id: 42, used_by: null });

    const res = await POST(makeRequest({ code: "A3K9X2M4" }));
    expect(res.status).toBe(200);

    const setCookie = res.headers.get("set-cookie");
    expect(setCookie).toContain("Secure");
  });

  it("should return valid=false for used code", async () => {
    // Code exists but already used
    mockDbRead.checkInviteCodeExists.mockResolvedValueOnce({ id: 42, used_by: "some-user-id" });

    const res = await POST(makeRequest({ code: "A3K9X2M4" }));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.valid).toBe(false);
    expect(json.error).toBe("Invalid or already used invite code");
  });

  it("should return valid=false for nonexistent code", async () => {
    mockDbRead.checkInviteCodeExists.mockResolvedValueOnce(null);

    const res = await POST(makeRequest({ code: "ZZZZZZZZ" }));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.valid).toBe(false);
  });

  it("should return 400 for missing body", async () => {
    // Send request with no body — will fail JSON parse
    const req = new Request("http://localhost:7020/api/auth/verify-invite", {
      method: "POST",
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.valid).toBe(false);
  });

  it("should return 400 for invalid code format", async () => {
    const res = await POST(makeRequest({ code: "bad" }));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.valid).toBe(false);
    expect(json.error).toBe("Invalid invite code format");
  });

  it("should return 500 when DB throws", async () => {
    mockDbRead.checkInviteCodeExists.mockRejectedValueOnce(new Error("D1 connection failed"));

    const res = await POST(makeRequest({ code: "A3K9X2M4" }));
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.valid).toBe(false);
    expect(json.error).toBe("Failed to verify invite code");
  });

  it("should not set Secure flag when shouldUseSecureCookies returns false", async () => {
    shouldUseSecureCookies.mockReturnValueOnce(false);
    mockDbRead.checkInviteCodeExists.mockResolvedValueOnce({ id: 42, used_by: null });

    const res = await POST(makeRequest({ code: "A3K9X2M4" }));
    expect(res.status).toBe(200);

    const setCookie = res.headers.get("set-cookie");
    expect(setCookie).not.toContain("Secure");
  });

  it("should return 400 for missing code field", async () => {
    const res = await POST(makeRequest({}));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.valid).toBe(false);
    expect(json.error).toBe("Invalid invite code format");
  });

  it("should return 400 for non-string code", async () => {
    const res = await POST(makeRequest({ code: 12345 }));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.valid).toBe(false);
    expect(json.error).toBe("Invalid invite code format");
  });

  it("returns 400 for a JSON literal null body", async () => {
    // JSON.parse("null") is valid JSON and readBoundedJson returns null; the
    // route destructured it without a guard, so the input error surfaced as a
    // 500 with a stack trace.
    const res = await POST(makeRequest(null));
    expect(res.status).toBe(400);
    expect((await res.json()).valid).toBe(false);
  });
});
