/**
 * GET /api/users/[slug] — profile data for a user.
 *
 * Public profiles (is_public=1) are accessible without auth.
 * Private profiles require the caller to be:
 *   - an admin, OR
 *   - a teammate of the target user, OR
 *   - a participant in the same season as the target user
 *
 * Query params:
 *   days   — number of trailing local days (default:30, max: 365)
 *   from   — start datetime (ISO 8601; takes precedence over days, with `to`)
 *   to     — end datetime (ISO 8601 exclusive; a bare date is inclusive of
 *            that calendar day, like the other usage routes)
 *   source — filter by source (optional)
 *
 * Returns { user, records, summary }.
 */

import { publicDisplayName } from "@/lib/public-name";
import { NextResponse } from "next/server";
import { sumCounts, VALID_SOURCES } from "@pew/core";
import { getDbRead } from "@/lib/db";
import { resolveUser } from "@/lib/auth-helpers";
import { canBypassPublic, ProfileAccessUnavailableError } from "@/lib/profile-access";
import { jsonResponse } from "@/lib/json-response";
import { isBareDate, isDateParam } from "@/lib/date-params";
import { trailingLocalDays } from "@/lib/date-helpers";
import { PUBLIC_PROFILE_RATE_LIMIT, clientIpKey, inMemoryRateLimiter } from "@/lib/rate-limit";

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const MAX_DAYS = 365;
const DEFAULT_DAYS = 30;

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;

  // 0. Public endpoint: the payload is bounded by the profile, not the query,
  // so one anonymous caller can repeat a multi-megabyte read at will. Bound it
  // per client the way the public leaderboard is bounded. The check runs
  // before any DB read so a throttled request costs nothing.
  const rateLimited = inMemoryRateLimiter.check(
    `public-profile:${clientIpKey(request)}`,
    PUBLIC_PROFILE_RATE_LIMIT,
  );
  if (!rateLimited.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rateLimited.retryAfter) } },
    );
  }

  // 1. Validate slug format (alphanumeric + hyphens, 1-64 chars) OR UUID
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;
  if (!SLUG_RE.test(slug) && !UUID_RE.test(slug)) {
    return NextResponse.json(
      { error: "Invalid profile identifier" },
      { status: 400 },
    );
  }

  const db = await getDbRead();

  // 2. Look up user by slug or id
  const user = await db.getPublicUserBySlugOrId(slug);

  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  // Return 404 if user is not public — unless caller has access
  if (!user.is_public) {
    const viewer = await resolveUser(request);
    let allowed = false;
    try {
      allowed = viewer ? await canBypassPublic(viewer, db, user.id) : false;
    } catch (err) {
      // Inconclusive is not "not found": answering 404 told a teammate the
      // profile was gone whenever the read worker hiccupped.
      if (err instanceof ProfileAccessUnavailableError) {
        return NextResponse.json({ error: "User lookup is temporarily unavailable" }, { status: 503 });
      }
      throw err;
    }
    if (!allowed) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }
  }

  // 3. Parse query params
  const url = new URL(request.url);
  const daysParam = url.searchParams.get("days");
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");
  const sourceFilter = url.searchParams.get("source");
  // Profile headers only need the user object (404 detection, member since).
  // The records are the multi-MB part and get re-fetched per tab by the
  // content view, so the header requests pass includeRecords=0.
  const includeRecords = url.searchParams.get("includeRecords") !== "0";
  // Day buckets are local days, like every other usage surface: without the
  // caller's offset the worker groups by date(hour_start) (UTC) and the
  // client then renders those buckets on a local calendar, shifting usage
  // near midnight onto the neighbouring day.
  const rawTz = url.searchParams.get("tzOffset");
  const parsedTz = rawTz === null ? 0 : Number(rawTz);
  const tzOffset =
    Number.isInteger(parsedTz) && Math.abs(parsedTz) <= 840 ? parsedTz : null;
  if (tzOffset === null) {
    return NextResponse.json({ error: "Invalid tzOffset value" }, { status: 400 });
  }

  // Determine time range: from/to takes precedence over days
  let fromDate: Date;
  let toDate: Date;

  if (fromParam && toParam) {
    // Shared validator: anchored, and it rejects calendar days that do not
    // exist. `new Date("2026-02-30")` rolls to March 2 rather than failing, so
    // the Number.isNaN check alone accepted a date the caller never asked for.
    if (!isDateParam(fromParam) || !isDateParam(toParam)) {
      return NextResponse.json(
        { error: "Invalid from/to datetime format" },
        { status: 400 },
      );
    }
    fromDate = new Date(fromParam);
    toDate = new Date(toParam);
    // A bare `to` names an inclusive calendar day, like on /api/usage,
    // /api/sessions and /api/usage/by-device: the RPC compares
    // `hour_start < toDate`, so the raw UTC-midnight read of "2026-03-10"
    // silently dropped that entire day — a caller asking for a window ending
    // today saw yesterday's totals.
    if (isBareDate(toParam)) {
      toDate.setUTCDate(toDate.getUTCDate() + 1);
    }
    // No span cap here, deliberately. A wide explicit range does not return
    // more than `days=365` already does — the payload is bounded by what the
    // profile owns, not by the requested window (measured: 7.1 MB either way)
    // — while a cap would reject the season tab, which sends the season's own
    // start/end and has no duration limit on creation. The real cost of an
    // anonymous wide read is repeated large reads, which rate limiting at the
    // edge addresses and a range cap does not.
    if (fromDate.getTime() > toDate.getTime()) {
      return NextResponse.json(
        { error: "from/to range is inverted" },
        { status: 400 },
      );
    }
  } else {
    // Use days-based range
    let days = DEFAULT_DAYS;
    if (daysParam) {
      const parsed = parseInt(daysParam, 10);
      if (Number.isNaN(parsed) || parsed < 1 || parsed > MAX_DAYS) {
        return NextResponse.json(
          { error: `days must be 1-${MAX_DAYS}` },
          { status: 400 },
        );
      }
      days = parsed;
    }
    // The days window is built from the caller's local calendar like every
    // other usage surface (lib/usage-url.ts): "7 Days" at UTC+8 20:00 means
    // seven local days ending at the instant local tomorrow begins, not
    // "now minus 7×24h" — which left a partial oldest day and, because the
    // day buckets are local, made the first and last bars read as full days
    // when they were not.
    const window = trailingLocalDays(days, tzOffset);
    fromDate = new Date(window.from);
    toDate = new Date(window.to);
  }

  if (sourceFilter && !VALID_SOURCES.has(sourceFilter)) {
    return NextResponse.json(
      { error: "Invalid source parameter" },
      { status: 400 },
    );
  }

  // 4. Execute usage and first-seen RPCs in parallel
  try {
    // The earliest-record lookup is unfiltered by date range and non-critical:
    // a failure degrades to a null "member since" rather than failing the page.
    const [records, firstSeen] = await Promise.all([
      includeRecords
        ? db.getUsageRecords(user.id, fromDate.toISOString(), toDate.toISOString(), {
            ...(sourceFilter && { source: sourceFilter }),
            granularity: "day",
            tzOffset,
          })
        : Promise.resolve([] as Awaited<ReturnType<typeof db.getUsageRecords>>),
      Promise.resolve()
        .then(() => db.getUserFirstSeen(user.id))
        .then(
          (v) => v ?? null,
          () => null,
        ),
    ]);

    // Compute summary
    const summary = records.reduce(
      (acc, r) => ({
        input_tokens: sumCounts(acc.input_tokens, r.input_tokens),
        cached_input_tokens: sumCounts(acc.cached_input_tokens, r.cached_input_tokens),
        output_tokens: sumCounts(acc.output_tokens, r.output_tokens),
        reasoning_output_tokens:
          sumCounts(acc.reasoning_output_tokens, r.reasoning_output_tokens),
        total_tokens: sumCounts(acc.total_tokens, r.total_tokens),
      }),
      {
        input_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: 0,
      },
    );

    return jsonResponse(request, {
      user: {
        // Prefer the nickname, matching the leaderboard and the server
        // metadata; an email-shaped legacy name is treated as absent, the
        // same rule the profile page applies.
        name: publicDisplayName(user.nickname, user.name),
        image: user.image,
        slug: user.slug,
        created_at: user.created_at,
        first_seen: firstSeen,
      },
      // Enforce the public boundary even if the read service changes its default.
      records: records.map((r) => r.accounting ? { ...r, accounting: r.accounting.map((a) => ({
        ...a, groups: a.groups.map((g) => ({ ...g, reported_costs: [] })),
      })) } : r),
      summary,
    });
  } catch (err) {
    console.error("Failed to query public profile:", err);
    return NextResponse.json(
      { error: "Failed to load profile data" },
      { status: 500 },
    );
  }
}
