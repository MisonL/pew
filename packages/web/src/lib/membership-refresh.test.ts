import { describe, expect, it } from "vitest";
import { membershipReflected } from "./membership-refresh";

describe("membershipReflected", () => {
  it("is true when a join is present in the refreshed list", () => {
    expect(membershipReflected([{ id: "org-1" }], "org-1", "join")).toBe(true);
  });

  it("is false when a join is missing from the refreshed list", () => {
    expect(membershipReflected([], "org-1", "join")).toBe(false);
  });

  it("is true when a leave is absent from the refreshed list", () => {
    expect(membershipReflected([{ id: "org-2" }], "org-1", "leave")).toBe(true);
  });

  it("is false when a leave is still present in the refreshed list", () => {
    expect(membershipReflected([{ id: "org-1" }], "org-1", "leave")).toBe(false);
  });

  it("treats a missing list as a failed refresh", () => {
    expect(membershipReflected(undefined, "org-1", "join")).toBe(false);
  });

  it("does not claim failure when the list is not membership-scoped", () => {
    // /api/organizations/mine answers every organization for admins
    // (scope "all"), so an org still being listed after leaving — or listed
    // before joining — says nothing about whether the refresh landed.
    expect(
      membershipReflected([{ id: "org-1" }], "org-1", "leave", "all"),
    ).toBe(true);
    expect(membershipReflected([], "org-1", "join", "all")).toBe(true);
  });

  it("keeps the membership verdict for the default scope", () => {
    expect(membershipReflected([{ id: "org-1" }], "org-1", "leave")).toBe(false);
  });
});
