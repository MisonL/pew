import { describe, it, expect } from "vitest";
import { publicDisplayName } from "./public-name";

describe("publicDisplayName", () => {
  it("prefers an explicit nickname", () => {
    expect(publicDisplayName("Nick", "user@example.com")).toBe("Nick");
  });

  it("treats an email-shaped legacy name as absent", () => {
    expect(publicDisplayName(null, "user@example.com")).toBeNull();
  });

  it("keeps a non-email name", () => {
    expect(publicDisplayName(null, "Ada")).toBe("Ada");
  });

  it("handles missing values", () => {
    expect(publicDisplayName(undefined, undefined)).toBeNull();
    expect(publicDisplayName(null, "")).toBeNull();
  });
});
