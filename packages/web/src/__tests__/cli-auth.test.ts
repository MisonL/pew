import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GET, getPublicOrigin } from "@/app/api/auth/cli/route";
import {
  createMockDbRead,
  createMockDbWrite,
  loadMockedAuthHelpers,
} from "./test-utils";
import * as dbModule from "@/lib/db";
import { AUTH_CLI_RATE_LIMIT, inMemoryRateLimiter } from "@/lib/rate-limit";

// Mock db
vi.mock("@/lib/db", async (importOriginal) => {
  const original = await importOriginal<typeof dbModule>();
  return {
    ...original,
    getDbRead: vi.fn(),
    getDbWrite: vi.fn(),
  };
});

// Mock resolveUser
vi.mock("@/lib/auth-helpers", () => ({
  resolveUser: vi.fn(),
  E2E_TEST_USER_ID: "e2e-test-user-id",
  E2E_TEST_USER_EMAIL: "e2e@test.local",
}));

const { resolveUser } = await loadMockedAuthHelpers();

function makeRequest(callback?: string, state?: string, headers?: Record<string, string>): Request {
  let url = "http://localhost:7020/api/auth/cli";
  const params = new URLSearchParams();
  if (callback) params.set("callback", callback);
  if (state) params.set("state", state);
  const qs = params.toString();
  if (qs) url += `?${qs}`;
  return new Request(url, { method: "GET", ...(headers ? { headers } : {}) });
}

describe("GET /api/auth/cli", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;
  let mockDbWrite: ReturnType<typeof createMockDbWrite>;

  beforeEach(() => {
    vi.clearAllMocks();
    inMemoryRateLimiter.reset();
    delete process.env.E2E_SKIP_AUTH;
    delete process.env.RESOURCE_ENV;
    delete process.env.PEW_TEST_RUN_ID;
    mockDbRead = createMockDbRead();
    mockDbWrite = createMockDbWrite();
    vi.mocked(dbModule.getDbRead).mockResolvedValue(
      mockDbRead as unknown as dbModule.DbRead
    );
    vi.mocked(dbModule.getDbWrite).mockResolvedValue(
      mockDbWrite as unknown as dbModule.DbWrite
    );
  });

  describe("cross-site navigation guard", () => {
    // A third-party page navigating the signed-in user here would otherwise
    // mint (or re-serve) an api_key with the victim's session.
    it("rejects a cross-site navigation before any work is done", async () => {
      vi.mocked(resolveUser).mockResolvedValue({ userId: "u1", email: "u1@test.local" });
      const res = await GET(makeRequest(undefined, undefined, { "sec-fetch-site": "cross-site" }));

      expect(res.status).toBe(403);
      expect(resolveUser).not.toHaveBeenCalled();
      expect(dbModule.getDbRead).not.toHaveBeenCalled();
    });

    it("allows a direct navigation from the address bar", async () => {
      vi.mocked(resolveUser).mockResolvedValue({ userId: "u1", email: "u1@test.local" });
      const res = await GET(makeRequest(undefined, undefined, { "sec-fetch-site": "none" }));

      // No callback: the next validation rejects it, which proves the guard let
      // the request through.
      expect(res.status).toBe(400);
    });
  });

  describe("e2e warmup probe", () => {
    // The L2 runner's route warmup (scripts/e2e-utils.ts) appends
    // ?pew-warmup=1 so its compile probe does not burn one of the ten
    // auth-cli slots before the real tests run. The marker is only honored
    // inside the isolated E2E environment — never in production.
    function makeWarmupRequest(): Request {
      return new Request("http://localhost:7020/api/auth/cli?pew-warmup=1");
    }

    afterEach(() => {
      delete process.env.E2E_SKIP_AUTH;
      delete process.env.RESOURCE_ENV;
      delete process.env.PEW_TEST_RUN_ID;
    });

    it("skips rate-limit accounting inside the isolated e2e environment", async () => {
      process.env.E2E_SKIP_AUTH = "true";
      process.env.RESOURCE_ENV = "test";
      process.env.PEW_TEST_RUN_ID = "owned-run";
      vi.mocked(resolveUser).mockResolvedValue({ userId: "warmup", email: "w@test.local" });

      for (let i = 0; i < AUTH_CLI_RATE_LIMIT.maxRequests + 5; i++) {
        const res = await GET(makeWarmupRequest());
        expect(res.status).not.toBe(429);
      }
      expect(inMemoryRateLimiter.size()).toBe(0);
    });

    it("ignores the warmup marker outside the e2e environment", async () => {
      // No RESOURCE_ENV/E2E_SKIP_AUTH: production-like process must treat the
      // marker as an ordinary request and keep counting.
      vi.mocked(resolveUser).mockResolvedValue({ userId: "u-warm", email: "w@x.test" });

      for (let i = 0; i < AUTH_CLI_RATE_LIMIT.maxRequests; i++) {
        await GET(makeWarmupRequest());
      }
      const res = await GET(makeWarmupRequest());
      expect(res.status).toBe(429);
      expect(inMemoryRateLimiter.size()).toBe(1);
    });
  });

  describe("rate limit ordering", () => {
    // The bucket used to be keyed by client IP and spent before the request
    // was authenticated: ten session-less GETs from one NAT exhausted it, and
    // every user behind that IP then got 429 from `pew login` for an hour. The
    // endpoint's own answer to an anonymous request is a redirect to /login,
    // so an anonymous flood must not cost anyone anything.
    it("does not spend the bucket on unauthenticated requests", async () => {
      vi.mocked(resolveUser).mockResolvedValue(null);

      for (let i = 0; i < AUTH_CLI_RATE_LIMIT.maxRequests + 10; i++) {
        const res = await GET(makeRequest("http://localhost:9999/callback"));
        expect(res.status).not.toBe(429);
      }
      expect(inMemoryRateLimiter.size()).toBe(0);
    });

    it("limits authenticated requests per user instead of per IP", async () => {
      vi.mocked(resolveUser).mockResolvedValue({ userId: "u-a", email: "a@x.test" });
      // Walking past the limiter without a callback keeps the DB out of these
      // assertions: the response is a 400, but the slot is spent.
      for (let i = 0; i < AUTH_CLI_RATE_LIMIT.maxRequests; i++) {
        expect((await GET(makeRequest())).status).toBe(400);
      }
      expect((await GET(makeRequest())).status).toBe(429);

      // A different user behind the same IP is unaffected.
      vi.mocked(resolveUser).mockResolvedValue({ userId: "u-b", email: "b@x.test" });
      expect((await GET(makeRequest())).status).toBe(400);
    });
  });

  describe("getPublicOrigin", () => {
    it("should use NEXTAUTH_URL when set", () => {
      const orig = process.env.NEXTAUTH_URL;
      process.env.NEXTAUTH_URL = "https://pew.md";
      try {
        const req = new Request("http://0.0.0.0:8080/api/auth/cli", {
          headers: {
            "x-forwarded-host": "pew.md",
            "x-forwarded-proto": "https",
          },
        });
        // Uses NEXTAUTH_URL, ignores forwarded headers
        expect(getPublicOrigin(req)).toBe("https://pew.md");
      } finally {
        if (orig === undefined) {
          delete process.env.NEXTAUTH_URL;
        } else {
          process.env.NEXTAUTH_URL = orig;
        }
      }
    });

    it("should strip trailing slash from NEXTAUTH_URL", () => {
      const orig = process.env.NEXTAUTH_URL;
      process.env.NEXTAUTH_URL = "https://pew.md/";
      try {
        const req = new Request("http://0.0.0.0:8080/api/auth/cli");
        expect(getPublicOrigin(req)).toBe("https://pew.md");
      } finally {
        if (orig === undefined) {
          delete process.env.NEXTAUTH_URL;
        } else {
          process.env.NEXTAUTH_URL = orig;
        }
      }
    });

    it("should ignore x-forwarded-host (security: no header trust)", () => {
      const orig = process.env.NEXTAUTH_URL;
      delete process.env.NEXTAUTH_URL;
      try {
        const req = new Request("http://0.0.0.0:8080/api/auth/cli", {
          headers: {
            "x-forwarded-host": "evil.com",
            "x-forwarded-proto": "https",
          },
        });
        // Falls back to request URL, ignoring forwarded headers
        expect(getPublicOrigin(req)).toBe("http://0.0.0.0:8080");
      } finally {
        if (orig === undefined) {
          delete process.env.NEXTAUTH_URL;
        } else {
          process.env.NEXTAUTH_URL = orig;
        }
      }
    });

    it("should fall back to request URL origin when NEXTAUTH_URL is not set", () => {
      const orig = process.env.NEXTAUTH_URL;
      delete process.env.NEXTAUTH_URL;
      try {
        const req = new Request("http://localhost:7020/api/auth/cli");
        expect(getPublicOrigin(req)).toBe("http://localhost:7020");
      } finally {
        if (orig === undefined) {
          delete process.env.NEXTAUTH_URL;
        } else {
          process.env.NEXTAUTH_URL = orig;
        }
      }
    });
  });

  describe("authentication", () => {
    it("should redirect unauthenticated requests to login", async () => {
      vi.mocked(resolveUser).mockResolvedValueOnce(null);

      const res = await GET(makeRequest("http://localhost:9999/callback"));

      // Should redirect to login page with return URL
      expect(res.status).toBe(307);
      const location = res.headers.get("Location");
      expect(location).toContain("/login");
    });

    it("should use public origin for unauthenticated redirect", async () => {
      const orig = process.env.NEXTAUTH_URL;
      process.env.NEXTAUTH_URL = "https://pew.md";
      try {
        vi.mocked(resolveUser).mockResolvedValueOnce(null);

        const req = new Request(
          "http://0.0.0.0:8080/api/auth/cli?callback=" +
            encodeURIComponent("http://localhost:9999/callback"),
        );
        const res = await GET(req);

        expect(res.status).toBe(307);
        const location = res.headers.get("Location")!;
        // Should use NEXTAUTH_URL origin, not forwarded headers
        expect(location.startsWith("https://pew.md/login")).toBe(true);
        expect(location).not.toContain("0.0.0.0");
      } finally {
        if (orig === undefined) {
          delete process.env.NEXTAUTH_URL;
        } else {
          process.env.NEXTAUTH_URL = orig;
        }
      }
    });
  });

  describe("validation", () => {
    beforeEach(() => {
      vi.mocked(resolveUser).mockResolvedValue({
        userId: "u1",
        email: "test@example.com",
      });
    });

    it("should reject requests without callback parameter", async () => {
      const res = await GET(makeRequest());

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("callback");
    });

    it("should reject unparseable callback URLs", async () => {
      const res = await GET(makeRequest("not-a-valid-url"));

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("Invalid callback URL");
    });

    it("should reject non-localhost callback URLs", async () => {
      const res = await GET(makeRequest("https://evil.com/steal"));

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("localhost");
    });

    it("should accept localhost callback URLs", async () => {
      mockDbRead.getUserApiKey.mockResolvedValueOnce("existing-key-123");

      const res = await GET(
        makeRequest("http://localhost:9999/callback")
      );

      expect(res.status).toBe(307);
      const location = res.headers.get("Location")!;
      expect(location).toContain("localhost:9999");
      expect(location).toContain("api_key=existing-key-123");
      // The Location carries the key: the redirect must be marked like every
      // other credential response.
      expect(res.headers.get("Cache-Control")).toContain("no-store");
      expect(res.headers.get("Cache-Control")).toContain("private");
    });

    it("should accept 127.0.0.1 callback URLs", async () => {
      mockDbRead.getUserApiKey.mockResolvedValueOnce("existing-key-456");

      const res = await GET(
        makeRequest("http://127.0.0.1:8888/callback")
      );

      expect(res.status).toBe(307);
      const location = res.headers.get("Location")!;
      expect(location).toContain("127.0.0.1:8888");
    });
  });

  describe("api key generation", () => {
    beforeEach(() => {
      vi.mocked(resolveUser).mockResolvedValue({
        userId: "u1",
        email: "test@example.com",
      });
    });

    it("should reuse existing api_key if user already has one", async () => {
      mockDbRead.getUserApiKey.mockResolvedValueOnce("existing-key-abc");

      const res = await GET(
        makeRequest("http://localhost:9999/callback")
      );

      expect(res.status).toBe(307);
      const location = res.headers.get("Location")!;
      expect(location).toContain("api_key=existing-key-abc");
      // Should NOT have called execute to generate a new key
      expect(mockDbWrite.execute).not.toHaveBeenCalled();
    });

    it("should generate new api_key if user has none", async () => {
      mockDbRead.getUserApiKey.mockResolvedValueOnce(null);
      mockDbWrite.execute.mockResolvedValueOnce({ changes: 1 });

      const res = await GET(
        makeRequest("http://localhost:9999/callback")
      );

      expect(res.status).toBe(307);
      const location = res.headers.get("Location")!;
      expect(location).toContain("api_key=");
      // Should have called execute to save new key
      expect(mockDbWrite.execute).toHaveBeenCalledOnce();
      expect(mockDbWrite.execute.mock.calls[0]![0]).toContain(
        "UPDATE users SET api_key"
      );
    });

    it("hands out the key a concurrent login wrote instead of its own overwritten one", async () => {
      // Two `pew login` redirects racing on the same account: the unconditional
      // UPDATE let the loser overwrite the winner's key, and the loser still
      // redirected to the CLI with a key that no longer exists in the database
      // — every later API call 401s with nothing to point at.
      mockDbRead.getUserApiKey
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("pk_written_by_the_other_request");
      mockDbWrite.execute.mockResolvedValueOnce({ changes: 0 });

      const res = await GET(makeRequest("http://localhost:9999/callback"));

      expect(res.status).toBe(307);
      const location = res.headers.get("Location")!;
      expect(location).toContain("api_key=pk_written_by_the_other_request");
      expect(mockDbWrite.execute.mock.calls[0]![0]).toContain("AND api_key IS NULL");
    });

    it("fails instead of redirecting without a key when the re-read finds none", async () => {
      // Losing the race and then reading null is a protocol violation (the
      // winner's key must be visible) — redirecting here would hand the CLI an
      // empty or stale credential.
      mockDbRead.getUserApiKey.mockResolvedValue(null);
      mockDbWrite.execute.mockResolvedValueOnce({ changes: 0 });

      const res = await GET(makeRequest("http://localhost:9999/callback"));

      expect(res.status).toBe(500);
      expect(res.headers.get("Location")).toBeNull();
    });

    it("should include email in callback redirect", async () => {
      vi.mocked(resolveUser).mockResolvedValue({
        userId: "u1",
        email: "test@example.com",
      });
      mockDbRead.getUserApiKey.mockResolvedValueOnce("key-xyz");

      const res = await GET(
        makeRequest("http://localhost:9999/callback")
      );

      const location = res.headers.get("Location")!;
      expect(location).toContain("email=test%40example.com");
    });

    it("should forward state parameter in callback redirect", async () => {
      mockDbRead.getUserApiKey.mockResolvedValueOnce("key-xyz");

      const res = await GET(
        makeRequest("http://localhost:9999/callback", "my-nonce-123")
      );

      expect(res.status).toBe(307);
      const location = res.headers.get("Location")!;
      expect(location).toContain("state=my-nonce-123");
      expect(location).toContain("api_key=key-xyz");
    });

    it("should omit state from redirect when not provided", async () => {
      mockDbRead.getUserApiKey.mockResolvedValueOnce("key-xyz");

      const res = await GET(
        makeRequest("http://localhost:9999/callback")
      );

      expect(res.status).toBe(307);
      const location = res.headers.get("Location")!;
      expect(location).not.toContain("state=");
    });

    it("should return 500 on D1 failure", async () => {
      mockDbRead.getUserApiKey.mockRejectedValueOnce(new Error("D1 down"));

      const res = await GET(
        makeRequest("http://localhost:9999/callback")
      );

      expect(res.status).toBe(500);
    });
  });
});
