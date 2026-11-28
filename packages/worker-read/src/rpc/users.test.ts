import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  handleUsersRpc,
  type GetUserByIdRequest,
  type GetUserBySlugRequest,
  type GetUserByEmailRequest,
  type GetUserByApiKeyRequest,
  type GetUserByOAuthAccountRequest,
  type CheckSlugExistsRequest,
  type GetUserSettingsRequest,
  type GetUserApiKeyRequest,
  type GetUserEmailRequest,
  type SearchUsersRequest,
  type GetUserSlugOnlyRequest,
  type GetUserNicknameSlugRequest,
  type CheckSharedTeamRequest,
  type CheckSharedSeasonRequest,
  type GetUserFirstSeenRequest,
  type GetPublicUserBySlugOrIdRequest,
} from "./users";

// ---------------------------------------------------------------------------
// Mock D1Database
// ---------------------------------------------------------------------------

function createMockDB() {
  const first = vi.fn();
  const all = vi.fn();
  const bind = vi.fn().mockReturnValue({ first, all });
  const prepare = vi.fn().mockReturnValue({ bind, first, all });
  return { prepare, bind, first, all } as unknown as D1Database & {
    prepare: ReturnType<typeof vi.fn>;
    bind: ReturnType<typeof vi.fn>;
    first: ReturnType<typeof vi.fn>;
    all: ReturnType<typeof vi.fn>;
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Users RPC handlers", () => {
  let db: ReturnType<typeof createMockDB>;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMockDB();
  });

  // -------------------------------------------------------------------------
  // users.getById
  // -------------------------------------------------------------------------

  describe("users.getById", () => {
    it("should return user when found", async () => {
      const mockUser = {
        id: "usr_123",
        email: "test@example.com",
        name: "Test User",
        image: "https://example.com/avatar.jpg",
        email_verified: "2026-01-01T00:00:00Z",
      };
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(mockUser) });

      const request: GetUserByIdRequest = { method: "users.getById", id: "usr_123" };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: mockUser });
      expect(db.prepare).toHaveBeenCalledWith(
        "SELECT id, email, name, image, email_verified, cli_upgrade_notice_seen_at FROM users WHERE id = ?",
      );
    });

    it("should return null when user not found", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });

      const request: GetUserByIdRequest = { method: "users.getById", id: "nonexistent" };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: null });
    });

    it("should return 400 when id is missing", async () => {
      const request = { method: "users.getById", id: "" } as GetUserByIdRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain("id");
    });
  });

  // -------------------------------------------------------------------------
  // users.getBySlug
  // -------------------------------------------------------------------------

  describe("users.getBySlug", () => {
    it("should return user profile when found", async () => {
      const mockProfile = {
        id: "usr_123",
        name: "Test User",
        nickname: "tester",
        image: "https://example.com/avatar.jpg",
        slug: "testuser",
        created_at: "2026-01-01T00:00:00Z",
        is_public: 1,
      };
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(mockProfile) });

      const request: GetUserBySlugRequest = { method: "users.getBySlug", slug: "testuser" };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: mockProfile });
      expect(db.prepare).toHaveBeenCalledWith(
        "SELECT id, name, nickname, image, slug, created_at, is_public FROM users WHERE slug = ?",
      );
    });

    it("should return null when slug not found", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });

      const request: GetUserBySlugRequest = { method: "users.getBySlug", slug: "nonexistent" };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: null });
    });

    it("should return 400 when slug is missing", async () => {
      const request = { method: "users.getBySlug", slug: "" } as GetUserBySlugRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.getByEmail
  // -------------------------------------------------------------------------

  describe("users.getByEmail", () => {
    it("should return user when found by email", async () => {
      const mockUser = {
        id: "usr_123",
        email: "test@example.com",
        name: "Test User",
        image: null,
        email_verified: null,
      };
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(mockUser) });

      const request: GetUserByEmailRequest = {
        method: "users.getByEmail",
        email: "test@example.com",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: mockUser });
    });

    it("returns null when no user is found (row ⌀ fallback)", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
      const request: GetUserByEmailRequest = {
        method: "users.getByEmail",
        email: "missing@example.com",
      };
      const response = await handleUsersRpc(request, db);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: null });
    });

    it("should return 400 when email is missing", async () => {
      const request = { method: "users.getByEmail", email: "" } as GetUserByEmailRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.getByApiKey
  // -------------------------------------------------------------------------

  describe("users.getByApiKey", () => {
    it("should return user id and email when found by API key", async () => {
      const mockUser = { id: "usr_123", email: "test@example.com" };
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(mockUser) });

      const request: GetUserByApiKeyRequest = {
        method: "users.getByApiKey",
        apiKey: "pk_test_123",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: mockUser });
      expect(db.prepare).toHaveBeenCalledWith(
        "SELECT id, email FROM users WHERE api_key = ?",
      );
    });

    it("should return null when API key not found", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });

      const request: GetUserByApiKeyRequest = {
        method: "users.getByApiKey",
        apiKey: "invalid_key",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: null });
    });

    it("should return 400 when apiKey is missing", async () => {
      const request = { method: "users.getByApiKey", apiKey: "" } as GetUserByApiKeyRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.getByOAuthAccount
  // -------------------------------------------------------------------------

  describe("users.getByOAuthAccount", () => {
    it("should return user when found by OAuth account", async () => {
      const mockUser = {
        id: "usr_123",
        email: "test@example.com",
        name: "Test User",
        image: "https://example.com/avatar.jpg",
        email_verified: "2026-01-01T00:00:00Z",
      };
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(mockUser) });

      const request: GetUserByOAuthAccountRequest = {
        method: "users.getByOAuthAccount",
        provider: "github",
        providerAccountId: "12345",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: mockUser });
      expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining("JOIN accounts"));
    });

    it("should return null when OAuth account not found", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });

      const request: GetUserByOAuthAccountRequest = {
        method: "users.getByOAuthAccount",
        provider: "github",
        providerAccountId: "nonexistent",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: null });
    });

    it("should return 400 when provider is missing", async () => {
      const request = {
        method: "users.getByOAuthAccount",
        provider: "",
        providerAccountId: "12345",
      } as GetUserByOAuthAccountRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });

    it("should return 400 when providerAccountId is missing", async () => {
      const request = {
        method: "users.getByOAuthAccount",
        provider: "github",
        providerAccountId: "",
      } as GetUserByOAuthAccountRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.checkSlugExists
  // -------------------------------------------------------------------------

  describe("users.checkSlugExists", () => {
    it("should return exists: true when slug is taken", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue({ id: "usr_other" }) });

      const request: CheckSlugExistsRequest = {
        method: "users.checkSlugExists",
        slug: "taken-slug",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: { exists: true } });
    });

    it("should return exists: false when slug is available", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });

      const request: CheckSlugExistsRequest = {
        method: "users.checkSlugExists",
        slug: "available-slug",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: { exists: false } });
    });

    it("should exclude current user when excludeUserId is provided", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });

      const request: CheckSlugExistsRequest = {
        method: "users.checkSlugExists",
        slug: "my-slug",
        excludeUserId: "usr_123",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      expect(db.prepare).toHaveBeenCalledWith(
        "SELECT id FROM users WHERE slug = ? AND id != ?",
      );
    });

    it("should return 400 when slug is missing", async () => {
      const request = { method: "users.checkSlugExists", slug: "" } as CheckSlugExistsRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.getSettings
  // -------------------------------------------------------------------------

  describe("users.getSettings", () => {
    it("should return user settings", async () => {
      const mockSettings = { nickname: "tester", slug: "testuser", is_public: 1 };
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(mockSettings) });

      const request: GetUserSettingsRequest = {
        method: "users.getSettings",
        userId: "usr_123",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: mockSettings });
    });

    it("should return null when user not found", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });

      const request: GetUserSettingsRequest = {
        method: "users.getSettings",
        userId: "nonexistent",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: null });
    });

    it("should return 400 when userId is missing", async () => {
      const request = { method: "users.getSettings", userId: "" } as GetUserSettingsRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.getApiKey
  // -------------------------------------------------------------------------

  describe("users.getApiKey", () => {
    it("should return api_key when exists", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue({ api_key: "pk_test_123" }) });

      const request: GetUserApiKeyRequest = {
        method: "users.getApiKey",
        userId: "usr_123",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: { api_key: "pk_test_123" } });
    });

    it("should return api_key: null when user has no key", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue({ api_key: null }) });

      const request: GetUserApiKeyRequest = {
        method: "users.getApiKey",
        userId: "usr_123",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: { api_key: null } });
    });

    it("returns null when no row exists for the user (row ?? null fallback)", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
      const request: GetUserApiKeyRequest = {
        method: "users.getApiKey",
        userId: "usr_missing",
      };
      const response = await handleUsersRpc(request, db);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: null });
    });

    it("should return 400 when userId is missing", async () => {
      const request = { method: "users.getApiKey", userId: "" } as GetUserApiKeyRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.getEmail
  // -------------------------------------------------------------------------

  describe("users.getEmail", () => {
    it("should return email", async () => {
      db.bind.mockReturnValue({
        first: vi.fn().mockResolvedValue({ email: "test@example.com" }),
      });

      const request: GetUserEmailRequest = {
        method: "users.getEmail",
        userId: "usr_123",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: { email: "test@example.com" } });
    });

    it("should return null when user not found", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });

      const request: GetUserEmailRequest = {
        method: "users.getEmail",
        userId: "nonexistent",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: null });
    });

    it("should return 400 when userId is missing", async () => {
      const request = { method: "users.getEmail", userId: "" } as GetUserEmailRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.search
  // -------------------------------------------------------------------------

  describe("users.search", () => {
    it("should return matching users", async () => {
      const mockUsers = [
        { id: "usr_1", name: "John Doe", email: "john@example.com", image: null },
        { id: "usr_2", name: "Jane Doe", email: "jane@example.com", image: null },
      ];
      db.bind.mockReturnValue({ all: vi.fn().mockResolvedValue({ results: mockUsers }) });

      const request: SearchUsersRequest = {
        method: "users.search",
        query: "doe",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: mockUsers });
      expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining("LIKE"));
    });

    it("should return empty array when no matches", async () => {
      db.bind.mockReturnValue({ all: vi.fn().mockResolvedValue({ results: [] }) });

      const request: SearchUsersRequest = {
        method: "users.search",
        query: "nonexistent",
      };
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: [] });
    });

    it("returns [] when results is undefined in the DB response", async () => {
      db.bind.mockReturnValue({ all: vi.fn().mockResolvedValue({}) });
      const request: SearchUsersRequest = {
        method: "users.search",
        query: "none",
      };
      const response = await handleUsersRpc(request, db);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({ result: [] });
    });

    it("should respect custom limit", async () => {
      db.bind.mockReturnValue({ all: vi.fn().mockResolvedValue({ results: [] }) });

      const request: SearchUsersRequest = {
        method: "users.search",
        query: "test",
        limit: 5,
      };
      await handleUsersRpc(request, db);

      // Verify bind was called with limit=5
      expect(db.bind).toHaveBeenCalledWith("%test%", "%test%", 5);
    });

    it("should cap limit at 100", async () => {
      db.bind.mockReturnValue({ all: vi.fn().mockResolvedValue({ results: [] }) });

      const request: SearchUsersRequest = {
        method: "users.search",
        query: "test",
        limit: 500,
      };
      await handleUsersRpc(request, db);

      // Verify bind was called with capped limit=100
      expect(db.bind).toHaveBeenCalledWith("%test%", "%test%", 100);
    });

    it("clamps a negative limit instead of returning everything", async () => {
      // SQLite reads LIMIT -1 as "no limit".
      db.bind.mockReturnValue({ all: vi.fn().mockResolvedValue({ results: [] }) });

      const request: SearchUsersRequest = {
        method: "users.search",
        query: "test",
        limit: -1,
      };
      await handleUsersRpc(request, db);

      expect(db.bind).toHaveBeenCalledWith("%test%", "%test%", 0);
    });


    it("truncates a fractional limit", async () => {
      db.bind.mockReturnValue({ all: vi.fn().mockResolvedValue({ results: [] }) });

      await handleUsersRpc({ method: "users.search", query: "test", limit: 2.9 }, db);

      expect(db.bind).toHaveBeenCalledWith("%test%", "%test%", 2);
    });

    it("orders by a unique key, not only by display name", async () => {
      // Names repeat ("Alex", demo accounts), and `LIMIT` keeps whichever rows
      // the sort placed first among ties. Without a tie-break the same query
      // could return different people between calls.
      db.prepare.mockClear();
      db.bind.mockReturnValue({ all: vi.fn().mockResolvedValue({ results: [] }) });

      await handleUsersRpc({ method: "users.search", query: "test" }, db);

      const sql = String(db.prepare.mock.calls[0]![0]);
      expect(sql).toContain("ORDER BY name ASC, id ASC");
    });

    it("should return 400 when query is missing", async () => {
      const request = { method: "users.search", query: "" } as SearchUsersRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.getSlugOnly
  // -------------------------------------------------------------------------

  describe("users.getSlugOnly", () => {
    it("should return slug row when user exists", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue({ slug: "alice" }) });
      const req: GetUserSlugOnlyRequest = { method: "users.getSlugOnly", userId: "u1" };
      const res = await handleUsersRpc(req, db);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ result: { slug: "alice" } });
      expect(db.prepare).toHaveBeenCalledWith("SELECT slug FROM users WHERE id = ?");
    });

    it("should return null when user not found", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
      const req: GetUserSlugOnlyRequest = { method: "users.getSlugOnly", userId: "missing" };
      const res = await handleUsersRpc(req, db);
      expect(await res.json()).toEqual({ result: null });
    });

    it("should return 400 when userId missing", async () => {
      const req = { method: "users.getSlugOnly", userId: "" } as GetUserSlugOnlyRequest;
      const res = await handleUsersRpc(req, db);
      expect(res.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.getNicknameSlug
  // -------------------------------------------------------------------------

  describe("users.getNicknameSlug", () => {
    it("should return nickname/slug row", async () => {
      const row = { nickname: "Ali", slug: "alice" };
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(row) });
      const req: GetUserNicknameSlugRequest = { method: "users.getNicknameSlug", userId: "u1" };
      const res = await handleUsersRpc(req, db);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ result: row });
      expect(db.prepare).toHaveBeenCalledWith("SELECT nickname, slug FROM users WHERE id = ?");
    });

    it("should return null when missing", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
      const req: GetUserNicknameSlugRequest = { method: "users.getNicknameSlug", userId: "x" };
      expect(await (await handleUsersRpc(req, db)).json()).toEqual({ result: null });
    });

    it("should return 400 when userId missing", async () => {
      const req = { method: "users.getNicknameSlug", userId: "" } as GetUserNicknameSlugRequest;
      const res = await handleUsersRpc(req, db);
      expect(res.status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.checkSharedTeam
  // -------------------------------------------------------------------------

  describe("users.checkSharedTeam", () => {
    it("should return shared:true when row exists", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue({ team_id: "t1" }) });
      const req: CheckSharedTeamRequest = {
        method: "users.checkSharedTeam",
        userId1: "a",
        userId2: "b",
      };
      const res = await handleUsersRpc(req, db);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ result: { shared: true } });
      expect(db.bind).toHaveBeenCalledWith("a", "b");
    });

    it("should return shared:false when no row", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
      const req: CheckSharedTeamRequest = {
        method: "users.checkSharedTeam",
        userId1: "a",
        userId2: "b",
      };
      const res = await handleUsersRpc(req, db);
      expect(await res.json()).toEqual({ result: { shared: false } });
    });

    it("should return 400 when userId1 missing", async () => {
      const req = {
        method: "users.checkSharedTeam",
        userId1: "",
        userId2: "b",
      } as CheckSharedTeamRequest;
      expect((await handleUsersRpc(req, db)).status).toBe(400);
    });

    it("should return 400 when userId2 missing", async () => {
      const req = {
        method: "users.checkSharedTeam",
        userId1: "a",
        userId2: "",
      } as CheckSharedTeamRequest;
      expect((await handleUsersRpc(req, db)).status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.checkSharedSeason
  // -------------------------------------------------------------------------

  describe("users.checkSharedSeason", () => {
    it("should return shared:true when row exists", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue({ season_id: "s1" }) });
      const req: CheckSharedSeasonRequest = {
        method: "users.checkSharedSeason",
        userId1: "a",
        userId2: "b",
      };
      const res = await handleUsersRpc(req, db);
      expect(await res.json()).toEqual({ result: { shared: true } });
    });

    it("should return shared:false when no row", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
      const req: CheckSharedSeasonRequest = {
        method: "users.checkSharedSeason",
        userId1: "a",
        userId2: "b",
      };
      expect(await (await handleUsersRpc(req, db)).json()).toEqual({ result: { shared: false } });
    });

    it("matches the frozen season roster, not live team membership", async () => {
      // "Same-season participant" is the roster locked at registration:
      // someone who joined the team afterwards was never in that season, and
      // someone who left was. Live team_members membership also let a user
      // manufacture access by joining any team registered in the season.
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
      await handleUsersRpc({ method: "users.checkSharedSeason", userId1: "a", userId2: "b" }, db);

      const sql = (db.prepare as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      expect(sql).toContain("season_team_members");
      expect(sql).not.toContain("team_members tm");
      expect(sql).not.toMatch(/JOIN\s+team_members/);
    });

    it("only counts a season that has already begun", async () => {
      // A REGISTERED season's frozen roster can still change until the start
      // date; a user could register, read every co-member's private profile,
      // and withdraw. Only a begun season (start <= now < end + 1 minute,
      // the leaderboard window) makes the relationship real.
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
      await handleUsersRpc({ method: "users.checkSharedSeason", userId1: "a", userId2: "b" }, db);

      const sql = (db.prepare as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      expect(sql).toMatch(/JOIN\s+seasons\s+s\s+ON\s+s\.id\s*=\s*stm1\.season_id/);
      expect(sql).toContain("datetime(s.start_date) <= datetime('now')");
      expect(sql).toContain("datetime(s.end_date, '+1 minute') > datetime('now')");
    });

    it("should return 400 when userId1 missing", async () => {
      const req = {
        method: "users.checkSharedSeason",
        userId1: "",
        userId2: "b",
      } as CheckSharedSeasonRequest;
      expect((await handleUsersRpc(req, db)).status).toBe(400);
    });

    it("should return 400 when userId2 missing", async () => {
      const req = {
        method: "users.checkSharedSeason",
        userId1: "a",
        userId2: "",
      } as CheckSharedSeasonRequest;
      expect((await handleUsersRpc(req, db)).status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // users.getFirstSeen
  // -------------------------------------------------------------------------

  describe("users.getFirstSeen", () => {
    it("should return ISO string when usage exists", async () => {
      db.bind.mockReturnValue({
        first: vi.fn().mockResolvedValue({ first_seen: "2026-01-15T00:00:00Z" }),
      });
      const req: GetUserFirstSeenRequest = { method: "users.getFirstSeen", userId: "u1" };
      const res = await handleUsersRpc(req, db);
      expect(await res.json()).toEqual({ result: "2026-01-15T00:00:00Z" });
      expect(db.bind).toHaveBeenCalledWith("u1", "u1");
      expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining("FROM usage_records"));
      expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining("FROM usage_evidence"));
      expect(db.prepare).not.toHaveBeenCalledWith(expect.stringContaining("usage_totals"));
      // Offset-bearing legacy rows are compared by epoch, not by text, so a
      // pre-canonical row cannot beat a newer UTC hour across the two sources.
      expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining("MIN(julianday(first_seen))"));
      // The inner probes keep their index-ordered text scans: a julianday()
      // ORDER BY would add a temp b-tree (pinned by d1-query-indexes.test.ts).
      expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining("ORDER BY hour_start LIMIT 1"));
    });

    it("should return null when no usage rows", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue({ first_seen: null }) });
      const req: GetUserFirstSeenRequest = { method: "users.getFirstSeen", userId: "u1" };
      expect(await (await handleUsersRpc(req, db)).json()).toEqual({ result: null });
    });

    it("should return null when row itself is null", async () => {
      db.bind.mockReturnValue({ first: vi.fn().mockResolvedValue(null) });
      const req: GetUserFirstSeenRequest = { method: "users.getFirstSeen", userId: "u1" };
      expect(await (await handleUsersRpc(req, db)).json()).toEqual({ result: null });
    });

    it("should return 400 when userId missing", async () => {
      const req = { method: "users.getFirstSeen", userId: "" } as GetUserFirstSeenRequest;
      expect((await handleUsersRpc(req, db)).status).toBe(400);
      expect(db.prepare).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // users.getPublicBySlugOrId
  // -------------------------------------------------------------------------

  describe("users.getPublicBySlugOrId", () => {
    it("should look up a slug or an id in one round trip", async () => {
      const row = {
        id: "u1",
        name: "Alice",
        nickname: "Ali",
        image: null,
        slug: "alice",
        created_at: "2026-01-01T00:00:00Z",
        is_public: 1,
      };
      const firstFn = vi.fn().mockResolvedValueOnce(row);
      db.bind.mockReturnValue({ first: firstFn });
      const req: GetPublicUserBySlugOrIdRequest = {
        method: "users.getPublicBySlugOrId",
        slugOrId: "alice",
      };
      const res = await handleUsersRpc(req, db);
      expect(await res.json()).toEqual({ result: row });
      expect(firstFn).toHaveBeenCalledTimes(1);
      const sql = String((db.prepare as ReturnType<typeof vi.fn>).mock.calls[0]![0]);
      expect(sql).toContain("WHERE slug = ? OR id = ?");
      // The ORDER BY preserves slug-over-id precedence when both could match.
      expect(sql).toContain("ORDER BY (slug = ?) DESC");
      expect(db.bind).toHaveBeenCalledWith("alice", "alice", "alice");
    });

    it("should return null when neither slug nor id match", async () => {
      const firstFn = vi.fn().mockResolvedValue(null);
      db.bind.mockReturnValue({ first: firstFn });
      const req: GetPublicUserBySlugOrIdRequest = {
        method: "users.getPublicBySlugOrId",
        slugOrId: "none",
      };
      expect(await (await handleUsersRpc(req, db)).json()).toEqual({ result: null });
      expect(firstFn).toHaveBeenCalledTimes(1);
    });

    it("should return 400 when slugOrId missing", async () => {
      const req = {
        method: "users.getPublicBySlugOrId",
        slugOrId: "",
      } as GetPublicUserBySlugOrIdRequest;
      expect((await handleUsersRpc(req, db)).status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // Unknown method
  // -------------------------------------------------------------------------

  describe("unknown method", () => {
    it("should return 400 for unknown method", async () => {
      const request = { method: "users.unknown" } as unknown as GetUserByIdRequest;
      const response = await handleUsersRpc(request, db);

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain("Unknown users method");
    });
  });
});
