/**
 * Guards for filter parameters that go straight into SQL binds.
 *
 * A truthiness check (`if (!req.fromDate)`) only rules out falsy values: a
 * number or object passed it, reached D1's bind, and either threw (500 for
 * what is the caller's input error) or compared as a non-TEXT type against a
 * TEXT column — SQLite finds a number "never equal" to a string, silently
 * emptying a filter the caller believes it applied. The web callers all
 * normalize to full ISO before the RPC (`dateParamToIso`, `toISOString`), so
 * the strict shape is checked here as well as the type.
 */

import { MAX_STRING_LENGTH, isValidISODate } from "@pew/core";

const BARE_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A window bound: a full ISO 8601 timestamp, or a bare `YYYY-MM-DD` day.
 * Both sort correctly against the canonical stored timestamps in a text
 * comparison; anything else would either fail the bind or compare as a
 * different type and match nothing.
 */
/**
 * A window bound: a full ISO 8601 timestamp, or a bare `YYYY-MM-DD` day that
 * this function leaves spelled as the user sent it.
 *
 * `normalizeWindowDate` turns the result into the canonical form the SQL
 * compares against: a bare day becomes its UTC midnight, which is the correct
 * LOWER bound (`>= '2026-03-15T00:00:00.000Z'`) but an EXCLUSIVE-feeling upper
 * bound — a bare `to` passed as a raw string compared `'2026-03-15' <
 * '2026-03-15T10:00…'` and silently dropped the day's last rows. Callers
 * comparing with `<`/`>=` must normalize first; the web callers already send
 * full ISO, so this only matters for direct API/RPC use.
 */
export function isWindowDate(value: unknown): value is string {
  return windowDateInstant(value) !== null;
}

/** Normalize a window bound to canonical ISO, or null when it is not one. */
export function normalizeWindowDate(value: unknown): string | null {
  return windowDateInstant(value);
}

/**
 * Normalize an upper window bound. A bare day means "through the end of
 * that day": binding its own midnight into `hour_start < ?` excluded the
 * whole day — the silent drop the header above describes. Full timestamps
 * pass through unchanged.
 */
export function normalizeWindowDateUpper(value: unknown): string | null {
  if (typeof value === "string" && BARE_DATE_RE.test(value)) {
    const lower = windowDateInstant(value);
    if (lower === null) return null;
    return new Date(Date.parse(lower) + 86_400_000).toISOString();
  }
  return windowDateInstant(value);
}

/**
 * An inverted window (from > to) is the caller's input error: the SQL
 * matches nothing and the 200-empty body is indistinguishable from a
 * genuinely empty account. The web routes check this before calling, but
 * the RPC is a second entry point and must not depend on every caller
 * getting it right.
 */
export function isInvertedWindow(fromIso: string, toIso: string): boolean {
  return Date.parse(fromIso) > Date.parse(toIso);
}

const GRANULARITIES = new Set(["day", "half-hour"]);

/** Only the declared aggregation granularities; anything else is a 400. */
export function isValidGranularity(value: unknown): value is "day" | "half-hour" {
  return typeof value === "string" && GRANULARITIES.has(value);
}

function windowDateInstant(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (isValidISODate(value)) return new Date(value).toISOString();
  const bare = BARE_DATE_RE.exec(value);
  if (!bare) return null;
  // Same calendar check as isValidISODate: Date.parse rolls "2026-02-30"
  // over to March 2, which would silently shift the window.
  const [, year, month, day] = bare;
  const parsed = new Date(`${value}T00:00:00Z`);
  const valid =
    Number.isFinite(parsed.getTime()) &&
    parsed.getUTCFullYear() === Number(year) &&
    parsed.getUTCMonth() + 1 === Number(month) &&
    parsed.getUTCDate() === Number(day);
  return valid ? parsed.toISOString() : null;
}

/**
 * An optional string filter: absent or empty means "no filter", anything
 * present must be a string within the same bound the stored values observe.
 */
export function isValidOptionalFilter(value: unknown): value is string | undefined {
  return value === undefined || value === null || value === "" ||
    (typeof value === "string" && value.length <= MAX_STRING_LENGTH);
}

/**
 * A required string parameter that is bound straight into SQL. A truthiness
 * check only rules out falsy values: a number or object passed it, reached
 * D1's bind, and answered 500 for what is the caller's input error.
 */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
