import { MISSING_TABLE_MARKER } from "@pew/core";

/**
 * True when a database error message means the table (or column) the caller
 * just queried does not exist yet.
 *
 * A direct D1 read surfaces the raw `no such table` text. The DbRead path
 * (worker-read) masks every SQL error as "Internal server error" so details
 * never leak, and carries a fixed marker instead; matching only the raw text
 * made these branches unreachable there, so an unmigrated database answered
 * 500 instead of the 503/fallback each route deliberately chose.
 */
export function isMissingTableMessage(message: string): boolean {
  return /no such table/i.test(message) || message.includes(MISSING_TABLE_MARKER);
}

/** `isMissingTableMessage` for a caught error of unknown shape. */
export function isMissingTableError(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return isMissingTableMessage(message);
}
