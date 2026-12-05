import { describe, expect, it } from "vitest";
import { failedToLoad } from "@/lib/fetch-state";

describe("failedToLoad", () => {
  it("is true only when there is no data and an error", () => {
    expect(failedToLoad(undefined, new Error("boom"))).toBe(true);
    // Data survived a revalidation error — keep showing it.
    expect(failedToLoad({ teams: [] }, new Error("boom"))).toBe(false);
    // Still loading: neither branch should claim failure or emptiness.
    expect(failedToLoad(undefined, undefined)).toBe(false);
    expect(failedToLoad(undefined, null)).toBe(false);
  });

  it("treats a normalized null as no data too", () => {
    // Hooks like useDevices normalize SWR's undefined to null (`data ?? null`)
    // before handing it to pages; a failed load is then (null, error), and
    // the empty state must not claim the user has no devices.
    expect(failedToLoad(null, new Error("boom"))).toBe(true);
    expect(failedToLoad(null, null)).toBe(false);
  });
});
