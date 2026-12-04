import { localDatetimeValueToUtc } from "./date-helpers";

/** The season fields the inline edit form can change. */
export interface SeasonEditSeason {
  name: string;
  start_date: string;
  end_date: string;
  allow_late_registration: boolean;
  allow_roster_changes: boolean;
  allow_late_withdrawal: boolean;
}

/** What the form currently holds, in the same shapes the inputs use. */
export interface SeasonEditValues {
  name: string;
  /** datetime-local value (local wallclock). */
  startDate: string;
  endDate: string;
  allowLateRegistration: boolean;
  allowRosterChanges: boolean;
  allowLateWithdrawal: boolean;
}

export type SeasonToggleField =
  | "allow_late_registration"
  | "allow_roster_changes"
  | "allow_late_withdrawal";

/** Any field the inline edit form can change. */
export type SeasonEditField = SeasonToggleField | "name" | "start_date" | "end_date";

const TOGGLES: ReadonlyArray<[SeasonToggleField, (v: SeasonEditValues) => boolean]> = [
  ["allow_late_registration", (v) => v.allowLateRegistration],
  ["allow_roster_changes", (v) => v.allowRosterChanges],
  ["allow_late_withdrawal", (v) => v.allowLateWithdrawal],
];

/**
 * Diff the edit form against the season it was opened from.
 *
 * Every field is included only when the operator actually touched it. The
 * season prop updates whenever SWR revalidates (a reconnect, another admin's
 * save), while the form's local state is initialized once — diffing against
 * the moving prop turned every stale local value into a "change": an operator
 * who only retyped the name silently reverted another admin's toggle, and one
 * who only renamed the season wrote back the end date another admin had just
 * extended. A touched value that already equals the server's is still
 * omitted (nothing to write).
 */
export function buildSeasonPatch(
  season: SeasonEditSeason,
  values: SeasonEditValues,
  touched: ReadonlySet<SeasonEditField>,
  isUpcoming: boolean,
): Record<string, string | boolean> {
  const payload: Record<string, string | boolean> = {};
  if (touched.has("name") && values.name.trim() !== season.name) payload.name = values.name.trim();
  // A cleared datetime-local input reaches the converter as "", and
  // new Date("").toISOString() throws a bare RangeError. Name the field
  // instead of surfacing "Invalid time value".
  if (isUpcoming && touched.has("start_date") && values.startDate.trim() === "") {
    throw new Error("Start date is required");
  }
  if (isUpcoming && touched.has("end_date") && values.endDate.trim() === "") {
    throw new Error("End date is required");
  }
  if (isUpcoming && touched.has("start_date") && localDatetimeValueToUtc(values.startDate) !== season.start_date) {
    payload.start_date = localDatetimeValueToUtc(values.startDate);
  }
  if (isUpcoming && touched.has("end_date") && localDatetimeValueToUtc(values.endDate) !== season.end_date) {
    payload.end_date = localDatetimeValueToUtc(values.endDate);
  }
  for (const [field, read] of TOGGLES) {
    const value = read(values);
    if (touched.has(field) && value !== season[field]) payload[field] = value;
  }
  return payload;
}
