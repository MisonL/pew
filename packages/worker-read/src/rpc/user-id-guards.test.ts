import { describe, it, expect } from "vitest";
import { handleUsersRpc } from "./users";
import { handleOrganizationsRpc } from "./organizations";
import { handleAuthRpc } from "./auth";
import { handleLiveRpc } from "./live";
import { handleSettingsRpc } from "./settings";
import { handleAdminRpc } from "./admin";
import { handleDevicesRpc } from "./devices";
import { handleTeamsRpc } from "./teams";
import type { D1Database } from "@cloudflare/workers-types";

// A userId is bound straight into SQL, so a JSON number or object must be
// rejected with 400 before any binding — an object reaches .bind() and used
// to answer 500 instead. The usage and sessions domains share isValidUserId;
// every other domain must go through it too. The database throws if a
// regression lets a malformed id reach SQL, so the failure is loud.
const db = {
  prepare: () => {
    throw new Error("the guard should reject before any SQL");
  },
} as unknown as D1Database;

type Handler = (req: never, db: D1Database) => Promise<Response>;

const cases: Array<[string, Handler, Record<string, unknown>]> = [
  ["users.getSettings", handleUsersRpc, {}],
  ["organizations.listForUser", handleOrganizationsRpc, {}],
  ["auth.userHasUnusedInvite", handleAuthRpc, {}],
  ["live.getUserStats", handleLiveRpc, {}],
  // getRecentActivity's userId is an optional filter; a malformed one must be
  // rejected the same way instead of binding an object (500) or a number
  // (silently matching nothing).
  ["live.getRecentActivity", handleLiveRpc, {}],
  ["settings.getUser", handleSettingsRpc, { key: "theme" }],
  ["admin.getUser", handleAdminRpc, {}],
  ["devices.list", handleDevicesRpc, {}],
  ["teams.listForUser", handleTeamsRpc, {}],
];

describe("RPC userId guards accept strings only", () => {
  it.each(cases)("%s rejects a non-string userId", async (method, handler, extra) => {
    for (const userId of [123, {}, [1]] as unknown[]) {
      const res = await handler({ method, userId, ...extra } as never, db);
      expect(res.status).toBe(400);
    }
  });
});
