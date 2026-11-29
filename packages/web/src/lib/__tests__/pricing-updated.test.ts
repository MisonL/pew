import { describe, expect, it } from "vitest";
import { NEVER_SYNCED_AT } from "@pew/core";
import { pricingUpdatedAt } from "../pricing-updated";

describe("pricingUpdatedAt", () => {
  it("returns the parsed instant for a real publication", () => {
    const at = pricingUpdatedAt("2026-04-30T00:00:00.000Z");
    expect(at?.toISOString()).toBe("2026-04-30T00:00:00.000Z");
  });

  it("treats the never-synced sentinel as no timestamp", () => {
    // Rendering the sentinel printed "Updated 1/1/1970".
    expect(pricingUpdatedAt(NEVER_SYNCED_AT)).toBeNull();
  });

  it("treats missing and unreadable values as no timestamp", () => {
    expect(pricingUpdatedAt(undefined)).toBeNull();
    expect(pricingUpdatedAt(null)).toBeNull();
    expect(pricingUpdatedAt("")).toBeNull();
    expect(pricingUpdatedAt("not a date")).toBeNull();
  });
});
