import { NEVER_SYNCED_AT } from "@pew/core";

/**
 * The instant a pricing catalogue was last published, or null when it never
 * was or the value is unreadable.
 *
 * worker-read reports "never published" as the zero instant; rendering that
 * sentinel printed "Updated 1/1/1970" as if it were a publication.
 */
export function pricingUpdatedAt(
  lastSyncedAt: string | null | undefined,
): Date | null {
  if (!lastSyncedAt || lastSyncedAt === NEVER_SYNCED_AT) return null;
  const at = new Date(lastSyncedAt);
  return Number.isFinite(at.getTime()) ? at : null;
}
