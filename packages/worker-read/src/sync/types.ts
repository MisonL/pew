/**
 * Shared types for the dynamic pricing sync pipeline.
 *
 * All values stored in per-million-token units to match the existing
 * ModelPricing shape used by the web cost-calc layer.
 */

import type { CachePriceDetails } from "@pew/core";

export interface DynamicPricingEntry extends CachePriceDetails {
  model: string;
  provider: string;
  displayName: string | null;
  inputPerMillion: number;
  outputPerMillion: number;
  cachedPerMillion: number | null;
  contextWindow: number | null;
  origin: "baseline" | "openrouter" | "models.dev";
  updatedAt: string;
  aliases?: string[];
}

/**
 * `lastSyncedAt` of a run that published nothing and cannot know the last
 * publication (e.g. an unreadable meta). The zero instant is what every other
 * "never synced" report uses, so the UI shows it as such instead of "now".
 */
export const NEVER_SYNCED_AT = "1970-01-01T00:00:00.000Z";

export interface DynamicPricingMeta {
  lastSyncedAt: string;
  modelCount: number;
  baselineCount: number;
  openRouterCount: number;
  modelsDevCount: number;
  lastErrors?: Array<{
    source: "openrouter" | "models.dev" | "kv";
    at: string;
    message: string;
  }> | null;
}

// PRICING_ORIGINS constant removed 2026-07-08 (G1 cleanup): had no consumers.
// Restore with `["baseline", "openrouter", "models.dev"] as const` if needed.
