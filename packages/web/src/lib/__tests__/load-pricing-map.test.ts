import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPricingMap, resetPricingMapCache } from "../load-pricing-map";

interface Deferred {
  promise: Promise<{ entries: unknown[]; servedFrom: "kv" | "baseline" }>;
  resolve: (v: { entries: unknown[]; servedFrom: "kv" | "baseline" }) => void;
}

function deferred(): Deferred {
  let resolve!: Deferred["resolve"];
  const promise = new Promise<{ entries: unknown[]; servedFrom: "kv" | "baseline" }>((r) => { resolve = r; });
  return { promise, resolve };
}

function db() {
  return { getDynamicPricing: vi.fn() };
}

beforeEach(() => {
  resetPricingMapCache();
});

afterEach(() => {
  resetPricingMapCache();
});

describe("loadPricingMap cache races", () => {
  it("drops a load that started before a reset", async () => {
    const d = deferred();
    const first = db();
    first.getDynamicPricing.mockReturnValueOnce(d.promise);

    const inFlight = loadPricingMap(first as never);
    resetPricingMapCache();

    d.resolve({ entries: [], servedFrom: "kv" });
    await inFlight;

    // Nothing cached: the next call must refetch instead of serving the
    // pre-reset catalogue.
    const second = db();
    second.getDynamicPricing.mockResolvedValueOnce({ entries: [], servedFrom: "baseline" });
    await loadPricingMap(second as never);
    expect(second.getDynamicPricing).toHaveBeenCalledTimes(1);
  });

  it("keeps a post-reset load in flight when a pre-reset load settles", async () => {
    // The pre-reset load's completion used to clear `inflight` unconditionally,
    // dropping the newer request's entry and making the next caller start a
    // third fetch instead of joining the one already running.
    const oldLoad = deferred();
    const oldDb = db();
    oldDb.getDynamicPricing.mockReturnValueOnce(oldLoad.promise);

    const oldInFlight = loadPricingMap(oldDb as never);
    resetPricingMapCache();

    const newLoad = deferred();
    const newDb = db();
    newDb.getDynamicPricing.mockReturnValueOnce(newLoad.promise);
    const newInFlight = loadPricingMap(newDb as never);

    // The pre-reset load settles while the post-reset one is still running.
    oldLoad.resolve({ entries: [], servedFrom: "kv" });
    await oldInFlight;

    const thirdDb = db();
    thirdDb.getDynamicPricing.mockResolvedValueOnce({ entries: [], servedFrom: "baseline" });
    const third = loadPricingMap(thirdDb as never);

    // The third caller joins the post-reset load rather than fetching again.
    expect(thirdDb.getDynamicPricing).not.toHaveBeenCalled();

    newLoad.resolve({ entries: [], servedFrom: "baseline" });
    await Promise.all([newInFlight, third]);
    expect(newDb.getDynamicPricing).toHaveBeenCalledTimes(1);
    expect(thirdDb.getDynamicPricing).not.toHaveBeenCalled();

    // And that post-reset result is what the cache now serves.
    const fourthDb = db();
    await loadPricingMap(fourthDb as never);
    expect(fourthDb.getDynamicPricing).not.toHaveBeenCalled();
  });

  it("joins the in-flight load instead of starting a second fetch", async () => {
    const d = deferred();
    const one = db();
    one.getDynamicPricing.mockReturnValueOnce(d.promise);

    const a = loadPricingMap(one as never);
    const b = loadPricingMap(one as never);
    expect(one.getDynamicPricing).toHaveBeenCalledTimes(1);

    d.resolve({ entries: [], servedFrom: "kv" });
    await Promise.all([a, b]);
  });
});
