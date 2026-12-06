import { describe, it, expect } from "vitest";
import { handleUsersRpc } from "./users";
import { handleOrganizationsRpc } from "./organizations";
import { handleAuthRpc } from "./auth";
import { handleSettingsRpc } from "./settings";
import { handleDevicesRpc } from "./devices";
import { handleAdminRpc } from "./admin";
import { handleTeamsRpc } from "./teams";
import type { D1Database } from "@cloudflare/workers-types";

// Required string parameters are bound straight into SQL. A truthiness check
// (`if (!req.id)`) only rules out falsy values: a number or object passed it,
// reached D1's bind, and answered 500 for what is the caller's input error —
// the defect class filters.ts documents for the window parameters. The
// database throws if a malformed value reaches SQL, so a regression here
// fails loudly instead of answering 500 in production.
const db = {
  prepare: () => {
    throw new Error("the guard should reject before any SQL");
  },
} as unknown as D1Database;

type Handler = (req: never, db: D1Database) => Promise<Response>;

const cases: Array<[string, Handler, Record<string, unknown>]> = [
  ["users.getById", handleUsersRpc, { id: {} }],
  ["users.checkSlugExists", handleUsersRpc, { slug: {} }],
  ["users.search", handleUsersRpc, { query: 123 }],
  ["auth.getInviteCode", handleAuthRpc, { code: {} }],
  ["organizations.getById", handleOrganizationsRpc, { orgId: {} }],
  ["organizations.getBySlug", handleOrganizationsRpc, { slug: {} }],
  ["admin.getAuditLog", handleAdminRpc, { logId: {} }],
  ["devices.exists", handleDevicesRpc, { userId: "u1", deviceId: {} }],
  ["devices.checkDuplicateAlias", handleDevicesRpc, { userId: "u1", alias: {}, excludeDeviceId: "d2" }],
  ["settings.getApp", handleSettingsRpc, { key: {} }],
  ["teams.getById", handleTeamsRpc, { teamId: {} }],
  ["teams.checkSlugExists", handleTeamsRpc, { slug: {} }],
  ["teams.getMembership", handleTeamsRpc, { userId: "u1", teamId: 123 }],
];

describe("RPC required string guards accept strings only", () => {
  it.each(cases)("%s rejects a non-string parameter", async (method, handler, payload) => {
    const res = await handler({ method, ...payload } as never, db);
    expect(res.status).toBe(400);
  });
});
