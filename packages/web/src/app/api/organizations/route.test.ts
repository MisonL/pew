import { beforeEach, describe, expect, it, vi } from "vitest";
import { MISSING_TABLE_MARKER } from "@pew/core";
import { GET } from "./route";
import { createMockDbRead, loadMockedAuthHelpers, makeGetRequest } from "@/__tests__/test-utils";

vi.mock("@/lib/db", () => ({
  getDbRead: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  resolveUser: vi.fn(),
}));

import { getDbRead } from "@/lib/db";

const { resolveUser } = await loadMockedAuthHelpers();

describe("GET /api/organizations error handling", () => {
  let mockDbRead: ReturnType<typeof createMockDbRead>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead = createMockDbRead();
    vi.mocked(getDbRead).mockResolvedValue(mockDbRead as never);
    vi.mocked(resolveUser).mockResolvedValue({ userId: "u1" });
  });

  it("returns 401 when unauthenticated", async () => {
    vi.mocked(resolveUser).mockResolvedValueOnce(null);
    const res = await GET(makeGetRequest("/api/organizations"));
    expect(res.status).toBe(401);
  });

  it("returns organizations with member counts", async () => {
    mockDbRead.listOrganizationsWithCount.mockResolvedValueOnce([
      { id: "o1", name: "Acme", slug: "acme", logo_url: null, member_count: 3 },
    ] as never);

    const res = await GET(makeGetRequest("/api/organizations"));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { organizations: unknown[] };
    expect(body.organizations).toEqual([
      { id: "o1", name: "Acme", slug: "acme", logoUrl: null, memberCount: 3 },
    ]);
  });

  it("returns an empty list for the raw pre-migration SQL text", async () => {
    mockDbRead.listOrganizationsWithCount.mockRejectedValueOnce(
      new Error("no such table: organizations"),
    );

    const res = await GET(makeGetRequest("/api/organizations"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ organizations: [] });
  });

  it("returns an empty list for the read Worker's masked SQL marker", async () => {
    // DbRead never echoes raw SQL: worker-read substitutes a fixed marker, so
    // matching only the raw text made this branch unreachable on that path and
    // a pre-migration database answered 500.
    mockDbRead.listOrganizationsWithCount.mockRejectedValueOnce(
      new Error(MISSING_TABLE_MARKER),
    );

    const res = await GET(makeGetRequest("/api/organizations"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ organizations: [] });
  });

  it("returns 500 for unexpected database failures", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockDbRead.listOrganizationsWithCount.mockRejectedValueOnce(
      new Error("connection refused"),
    );

    const res = await GET(makeGetRequest("/api/organizations"));

    expect(res.status).toBe(500);
    consoleSpy.mockRestore();
  });
});
