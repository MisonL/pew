"use client";

import { InfoTooltip } from "@/components/ui/info-tooltip";
import { pricingUpdatedAt } from "@/lib/pricing-updated";
import type { DynamicPricingMetaDto } from "@/lib/rpc-types";

export function PricingInformation({ meta, servedFrom }: { meta: DynamicPricingMetaDto | undefined; servedFrom: "kv" | "baseline" | undefined }) {
  const fetchedAt = pricingUpdatedAt(meta?.lastSyncedAt);
  const outdated = fetchedAt !== null && Date.now() - fetchedAt.getTime() > 36 * 60 * 60_000;
  return <InfoTooltip label="Model price information">
    <p>USD per million tokens at base context rates. Cache-write prices replace the normal input rate.</p>
    <p>Actual bills may differ. A dash means the price was not reported.</p>
    {fetchedAt !== null && <p>Updated {fetchedAt.toLocaleDateString()}.</p>}
    {(servedFrom === "baseline" || outdated || !!meta?.lastErrors?.length) && <p>Some prices may be out of date.</p>}
  </InfoTooltip>;
}
