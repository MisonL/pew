/**
 * Date / period helpers extracted from period-selector.tsx.
 *
 * Pure functions for computing date ranges from period selectors
 * and formatting labels.
 */

import type { UsageRow } from "@/hooks/use-usage-data";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Period = "all" | "month" | "week" | "6m" | "3m" | "1m";

export const PERIOD_OPTIONS: { value: Period; label: string }[] = [
  { value: "all", label: "All Time" },
  { value: "month", label: "This Month" },
  { value: "week", label: "This Week" },
];

export const OVERVIEW_PERIOD_OPTIONS: { value: Period; label: string }[] = [
  { value: "all", label: "All Time" },
  { value: "6m", label: "Last 6 Months" },
  { value: "3m", label: "Last 3 Months" },
  { value: "1m", label: "Last 1 Month" },
];

// ---------------------------------------------------------------------------
// Internal helper
// ---------------------------------------------------------------------------

/**
 * Get today's date string in the user's local timezone.
 *
 * Uses the same UTC-shift technique as `toLocalDailyBuckets()` so that
 * "today" aligns with the local dates used by usage charts.
 *
 * @param tzOffset — `new Date().getTimezoneOffset()`: minutes from UTC
 *   (positive = west of UTC, e.g. 480 for PST; negative = east, e.g. -540 for JST)
 */
export function getLocalToday(tzOffset = 0): string {
  const localMs = Date.now() - tzOffset * 60_000;
  return new Date(localMs).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Compute from/to date strings for a given period.
 *
 * Every period resolves to exact UTC instants via `periodToUtcRange`, not to a
 * bare local date. A bare "YYYY-MM-DD" is read by the API as UTC midnight and
 * (for `to`) widened a further day, so aligning a local calendar period to UTC
 * days pulled up to a day of neighbouring-period usage into the window; the
 * pages bucket records by local date and then render every bucket they
 * received, so that over-fetch appeared as a stray partial day at the head of
 * the chart.
 */
export function periodToDateRange(
  period: Period,
  tzOffset = 0,
): { from: string; to?: string } {
  if (period === "all") return { from: "2020-01-01" };
  const { from, to } = periodToUtcRange(period, getLocalToday(tzOffset), tzOffset);
  return { from, to };
}

/** Exact UTC query bounds for a local calendar period. `to` is exclusive. */
export function periodToUtcRange(period: Period, today: string, tzOffset: number) {
  const dayMs = (date: string) => new Date(`${date}T00:00:00Z`).getTime();
  const day = new Date(dayMs(today));
  if (period === "6m" || period === "3m" || period === "1m") {
    const date = day.getUTCDate();
    day.setUTCDate(1);
    day.setUTCMonth(day.getUTCMonth() - Number.parseInt(period, 10));
    const lastDay = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
    day.setUTCDate(Math.min(date, lastDay));
  }
  if (period === "month") day.setUTCDate(1);
  if (period === "week") day.setUTCDate(day.getUTCDate() - day.getUTCDay());
  const start = period === "all" ? null : day.toISOString().slice(0, 10);
  return {
    start,
    end: today,
    from: new Date(dayMs(start ?? "2020-01-01") + tzOffset * 60_000).toISOString(),
    to: new Date(dayMs(today) + 86_400_000 + tzOffset * 60_000).toISOString(),
  };
}

/**
 * Exact UTC instants for the local calendar window [today − days, today],
 * with `to` exclusive (the instant local today ends).
 *
 * Callers that chart by local day must send instants, not bare dates: the
 * usage routes read a bare `from` as UTC midnight and widen a bare `to` by a
 * further UTC day, so at UTC+8 the first eight hours of the oldest local day
 * fell outside the window while the first eight hours of tomorrow leaked in.
 * `startDay`/`today` are the bare local dates, for helpers that only need the
 * day count.
 */
export function trailingLocalDays(
  days: number,
  tzOffset = 0,
  today = getLocalToday(tzOffset),
): { from: string; to: string; startDay: string; today: string } {
  const startDayDate = new Date(`${today}T00:00:00Z`);
  startDayDate.setUTCDate(startDayDate.getUTCDate() - days);
  return {
    from: new Date(startDayDate.getTime() + tzOffset * 60_000).toISOString(),
    to: new Date(
      new Date(`${today}T00:00:00Z`).getTime() + 86_400_000 + tzOffset * 60_000,
    ).toISOString(),
    startDay: startDayDate.toISOString().slice(0, 10),
    today,
  };
}

/** A bare "YYYY-MM-DD" that names a real calendar day (Date.parse rolls 02-30 over). */
function isRealBareDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

/**
 * Exact UTC instants for the inclusive local calendar-day range
 * [fromDay, toDay], half-open at the end.
 *
 * For a date picker whose values are local calendar days: a bare
 * "YYYY-MM-DD" sent to the usage APIs is read as UTC midnight (and a bare `to`
 * widened a further UTC day), so east of UTC the first local day started at
 * 08:00 and the last one ended at 08:00 — a partial day at each edge. Returns
 * null when either value is not a real bare day (e.g. a cleared input), so
 * the caller can fall back to the server's default instead of sending a
 * window derived from an Invalid Date.
 */
export function localDayRangeToUtc(
  fromDay: string,
  toDay: string,
  tzOffset: number,
): { from: string; to: string } | null {
  if (!isRealBareDay(fromDay) || !isRealBareDay(toDay)) return null;
  return {
    from: new Date(Date.parse(`${fromDay}T00:00:00Z`) + tzOffset * 60_000).toISOString(),
    to: new Date(
      Date.parse(`${toDay}T00:00:00Z`) + 86_400_000 + tzOffset * 60_000,
    ).toISOString(),
  };
}

/** Human-readable label for a period. */
export function periodLabel(period: Period): string {
  switch (period) {
    case "6m": return "Last 6 Months";
    case "3m": return "Last 3 Months";
    case "1m": return "Last 1 Month";
    case "all":
      return "All time";
    case "month":
      return new Date().toLocaleDateString("en-US", { month: "long", year: "numeric" });
    case "week":
      return "This week";
  }
}

/**
 * Format a date string as a human-readable date.
 * E.g. "2026-03-10" → "Tue, Mar 10".
 */
export function formatDate(date: string): string {
  const d = new Date(`${date}T00:00:00`);
  return d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/**
 * Format a member-since date string.
 * E.g. "2025-01-15T..." → "January 2025".
 */
export function formatMemberSince(dateStr: string): string {
  const d = new Date(dateStr);
  return d.toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

/**
 * Exact UTC query bounds for a local calendar month. `to` is exclusive.
 *
 * Returns instants, not bare "YYYY-MM-DD": the usage API reads a bare `from`
 * as UTC midnight and widens a bare `to` by a further day, so a local month
 * sent as bare dates was shifted by the viewer's offset at both ends — the
 * first hours of the 1st were missing and the last hours of the following
 * month's 1st leaked in as a stray row.
 */
export function getMonthRange(
  year: number,
  month: number,
): { from: string; to: string } {
  return {
    from: new Date(year, month, 1).toISOString(),
    to: new Date(year, month + 1, 1).toISOString(),
  };
}

/** Format a year+month into a label like "March 2026". */
export function formatMonth(year: number, month: number): string {
  const d = new Date(year, month, 1);
  return d.toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

// ---------------------------------------------------------------------------
// detectPeakHours
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Peak-hour detection (re-exported from date-helpers-peaks.ts)
// ---------------------------------------------------------------------------

export {
  detectPeakHours,
  detectPeakHoursFromProfile,
  type PeakSlot,
} from "./date-helpers-peaks";

// ---------------------------------------------------------------------------
// Duration formatting
// ---------------------------------------------------------------------------

/**
 * Format a duration in seconds as a compact human-readable string.
 *
 * Re-exported from `@/lib/format`. Examples:
 * - 0       → "—"
 * - 30      → "< 1m"
 * - 150     → "2m"
 * - 3700    → "1h 1m"
 * - 86400   → "24h"
 * - 90061   → "25h 1m"
 *
 * @deprecated Prefer importing from `@/lib/format` in new code.
 */
export { formatDuration } from "./format";

// ---------------------------------------------------------------------------
// fillDateRange — fill gaps + extend to today
// ---------------------------------------------------------------------------

/** Advance a "YYYY-MM-DD" string by one calendar day. */
function nextDay(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Fill date gaps and extend a sorted array of date-keyed objects up to
 * `today` (inclusive).
 *
 * - Iterates from the first date in `data` to `max(lastDate, today)`.
 * - For each missing date, inserts a zero-value placeholder produced by
 *   `makeZero(dateString)`.
 * - Original objects are kept by reference (no cloning).
 * - Returns `[]` when `data` is empty and no `today` is provided.
 *
 * @param data     — sorted ascending by `dateKey`
 * @param dateKey  — the property name holding "YYYY-MM-DD"
 * @param makeZero — factory that creates a zero-value placeholder for a given date
 * @param today    — "YYYY-MM-DD" to extend to (default: not extended)
 */
export function fillDateRange<T>(
  data: T[],
  dateKey: keyof T & string,
  makeZero: (date: string) => T,
  today?: string,
): T[] {
  if (data.length === 0 && !today) return [];
  if (data.length === 0) return [];

  const byDate = new Map<string, T>();
  for (const item of data) {
    byDate.set(item[dateKey] as string, item);
  }

  const firstDate = (data[0] as T)[dateKey] as string;
  const lastDataDate = (data[data.length - 1] as T)[dateKey] as string;
  const endDate = today && today > lastDataDate ? today : lastDataDate;

  const result: T[] = [];
  let cursor = firstDate;
  while (cursor <= endDate) {
    result.push(byDate.get(cursor) ?? makeZero(cursor));
    cursor = nextDay(cursor);
  }

  return result;
}

/**
 * Fill date gaps in a multi-row-per-date timeline.
 *
 * Similar to `fillDateRange` but for arrays where each date may have
 * multiple rows (e.g. one per device/entity). Groups rows by `dateKey`,
 * and for each missing date between the first date and `today`, inserts
 * placeholder rows from `makeZeroRows(date)`.
 *
 * @param data        — sorted ascending by date (rows for the same date are adjacent)
 * @param dateKey     — property holding "YYYY-MM-DD"
 * @param makeZeroRows — factory producing zero-value rows for a missing date
 * @param today       — "YYYY-MM-DD" to extend to
 */
export function fillTimelineGaps<T>(
  data: T[],
  dateKey: keyof T & string,
  makeZeroRows: (date: string) => T[],
  today?: string,
): T[] {
  if (data.length === 0) return [];

  // Group existing rows by date, preserving order within each date
  const dateGroups = new Map<string, T[]>();
  for (const item of data) {
    const d = item[dateKey] as string;
    let group = dateGroups.get(d);
    if (!group) {
      group = [];
      dateGroups.set(d, group);
    }
    group.push(item);
  }

  const firstDate = (data[0] as T)[dateKey] as string;
  const dates = Array.from(dateGroups.keys()).sort();
  const lastDataDate = dates[dates.length - 1] as string;
  const endDate = today && today > lastDataDate ? today : lastDataDate;

  const result: T[] = [];
  let cursor = firstDate;
  while (cursor <= endDate) {
    const group = dateGroups.get(cursor);
    if (group) {
      result.push(...group);
    } else {
      result.push(...makeZeroRows(cursor));
    }
    cursor = nextDay(cursor);
  }

  return result;
}

// ---------------------------------------------------------------------------
// UTC ↔ local datetime-local input conversion
// ---------------------------------------------------------------------------

/**
 * Convert a UTC ISO datetime string to a `datetime-local` input value
 * in the user's local timezone.
 *
 * "2026-03-15T00:00:00Z" → "2026-03-15T08:00" (for UTC+8)
 *
 * The `datetime-local` input expects "YYYY-MM-DDTHH:mm" without timezone.
 */
export function utcToLocalDatetimeValue(isoUtc: string): string {
  const d = new Date(isoUtc);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const minutes = String(d.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

/**
 * Convert a `datetime-local` input value (local timezone) to a UTC ISO
 * datetime string for API submission.
 *
 * "2026-03-15T08:00" (local, UTC+8) → "2026-03-15T00:00:00Z"
 *
 * `new Date(localString)` interprets the value as local time, then
 * `.toISOString()` converts to UTC. We strip the millisecond portion
 * to match our stored format ("...T00:00:00Z" not "...T00:00:00.000Z").
 */
export function localDatetimeValueToUtc(localValue: string): string {
  const d = new Date(localValue);
  return d.toISOString().replace(".000Z", "Z");
}

// ---------------------------------------------------------------------------
// Hour formatting for charts
// ---------------------------------------------------------------------------

/**
 * Format hour (0-23) as compact 12-hour string for chart axes.
 *
 * Examples: 0 → "12a", 12 → "12p", 9 → "9a", 14 → "2p"
 */
export function fmtHour(hour: number): string {
  if (hour === 0) return "12a";
  if (hour === 12) return "12p";
  if (hour < 12) return `${hour}a`;
  return `${hour - 12}p`;
}

/**
 * The rolling window "the last N hours", anchored to a half-hour boundary.
 *
 * Anchoring matters for SWR keys: a window computed from `new Date()` is a
 * new key on every render, so the page would either refetch constantly or —
 * as it did — freeze the window at mount and keep calling it "the last 72
 * hours" hours later. Aligned to the half-hour (the API's finest bucket),
 * the key is stable for 30 minutes and then advances, taking the page's own
 * focus revalidation with it.
 */
export function trailingHoursWindow(hours: number, now = Date.now()): { from: string; to: string } {
  const bucketMs = 30 * 60_000;
  const to = Math.ceil(now / bucketMs) * bucketMs;
  return { from: new Date(to - hours * 3_600_000).toISOString(), to: new Date(to).toISOString() };
}

// ---------------------------------------------------------------------------
// aggregateHourlyTokens — 24-bucket histogram of total tokens by local hour
// ---------------------------------------------------------------------------

/**
 * Aggregate raw usage rows (any granularity) into a length-24 array of
 * total token counts indexed by local-hour-of-day [0..23].
 *
 * Used by the Peak Hours card to render a familiar 24-bar histogram view
 * that lines up visually with the Working Hours heatmap above it.
 */
export function aggregateHourlyTokens(
  rows: UsageRow[],
  tzOffset = 0,
): number[] {
  const buckets = new Array<number>(24).fill(0);
  for (const r of rows) {
    const utcMs = new Date(r.hour_start).getTime();
    const localMs = utcMs - tzOffset * 60_000;
    const local = new Date(localMs);
    const hour = local.getUTCHours();
    buckets[hour] = (buckets[hour] ?? 0) + r.total_tokens;
  }
  return buckets;
}

/**
 * Aggregate pre-grouped session usage profile slots into a length-24 array of
 * total token counts indexed by local hour-of-day [0..23].
 */
export function aggregateHourlyTokensFromProfile(
  slots: Array<{ hour: number; total_tokens: number }>,
): number[] {
  const buckets = new Array<number>(24).fill(0);
  for (const s of slots) {
    if (s.hour >= 0 && s.hour < 24) {
      buckets[s.hour] = (buckets[s.hour] ?? 0) + s.total_tokens;
    }
  }
  return buckets;
}
