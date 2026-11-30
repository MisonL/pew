/**
 * GET/POST /api/admin/seasons — admin-only season management.
 *
 * - GET  → list all seasons with computed status and team_count
 * - POST → create a new season
 */

import { NextResponse } from "next/server";
import { resolveAdmin } from "@/lib/admin";
import { readJsonBody } from "@/lib/request-json";
import { getDbRead, getDbWrite } from "@/lib/db";
import { hasRealCalendarDay } from "@/lib/date-params";
import { deriveSeasonStatus } from "@/lib/seasons";
import { autoRegisterTeamsForSeason } from "@/lib/auto-register";
import { privateJson } from "@/lib/private-json";
import { isMissingTableMessage } from "@/lib/missing-table";

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const SLUG_RE = /^[a-z0-9-]{1,32}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/;
const TOGGLE_FLAGS = ["allow_late_registration", "allow_roster_changes", "allow_late_withdrawal"] as const;

function isValidDatetime(s: string): boolean {
  if (!DATETIME_RE.test(s)) return false;
  // The format check alone accepts "2026-02-30T00:00:00Z": Date.parse rolls it
  // to March 2 (which is what every JS read then assumes) while SQLite's
  // datetime() keeps it literal, so the two sides would disagree about when
  // this season starts.
  if (!hasRealCalendarDay(s)) return false;
  const d = new Date(s);
  return !Number.isNaN(d.getTime());
}

// ---------------------------------------------------------------------------
// GET — list all seasons
// ---------------------------------------------------------------------------

export async function GET(request: Request) {
  const admin = await resolveAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const dbRead = await getDbRead();

  try {
    const results = await dbRead.listSeasons();

    const seasons = results.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      start_date: r.start_date,
      end_date: r.end_date,
      status: deriveSeasonStatus(r.start_date, r.end_date),
      team_count: r.team_count,
      created_at: r.created_at,
      // Round 64: the admin page could not tell which seasons already had a
      // frozen snapshot, so its "Generate snapshot" button and its "rankings
      // cannot be changed" copy both read as one-shot while the route is an
      // idempotent INSERT OR REPLACE that can be re-run.
      has_snapshot: r.has_snapshot === 1,
      allow_late_registration: !!r.allow_late_registration,
      allow_roster_changes: !!r.allow_roster_changes,
      allow_late_withdrawal: !!r.allow_late_withdrawal,
    }));

    return privateJson({ seasons });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (isMissingTableMessage(msg)) {
      return NextResponse.json(
        { error: "Season tables not yet migrated" },
        { status: 503 }
      );
    }
    console.error("Failed to list seasons:", err);
    return NextResponse.json(
      { error: "Failed to list seasons" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// POST — create a new season
// ---------------------------------------------------------------------------

export async function POST(request: Request) {
  const admin = await resolveAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  const { name: rawName, slug, start_date, end_date } = body as {
    name?: string;
    slug?: string;
    start_date?: string;
    end_date?: string;
  };

  // Store the name without surrounding whitespace (same rule as organizations).
  const name = typeof rawName === "string" ? rawName.trim() : rawName;

  // Toggle flags default to false, but only an actual `false` may turn one off:
  // `!!body.allow_late_withdrawal` reads the string "false" as true and would
  // create the season with the flag ON, the coercion PATCH already rejects.
  for (const flag of TOGGLE_FLAGS) {
    const value = body[flag];
    if (value !== undefined && typeof value !== "boolean") {
      return NextResponse.json(
        { error: `${flag} must be a boolean` },
        { status: 400 }
      );
    }
  }
  const allow_late_registration = body.allow_late_registration === true;
  const allow_roster_changes = body.allow_roster_changes === true;
  const allow_late_withdrawal = body.allow_late_withdrawal === true;

  // Validate name
  if (!name || typeof name !== "string" || name.length < 1 || name.length > 64) {
    return NextResponse.json(
      { error: "name must be 1-64 characters" },
      { status: 400 }
    );
  }

  // Validate slug
  if (!slug || typeof slug !== "string" || !SLUG_RE.test(slug)) {
    return NextResponse.json(
      { error: "slug must be 1-32 lowercase alphanumeric or hyphens" },
      { status: 400 }
    );
  }

  // Validate dates
  if (!start_date || typeof start_date !== "string" || !isValidDatetime(start_date)) {
    return NextResponse.json(
      { error: "start_date must be ISO 8601 UTC format (YYYY-MM-DDTHH:mmZ)" },
      { status: 400 }
    );
  }
  if (!end_date || typeof end_date !== "string" || !isValidDatetime(end_date)) {
    return NextResponse.json(
      { error: "end_date must be ISO 8601 UTC format (YYYY-MM-DDTHH:mmZ)" },
      { status: 400 }
    );
  }
  if (new Date(end_date).getTime() < new Date(start_date).getTime()) {
    return NextResponse.json(
      { error: "end_date must be >= start_date" },
      { status: 400 }
    );
  }

  const dbRead = await getDbRead();
  const dbWrite = await getDbWrite();

  try {
    // Check slug uniqueness
    const existing = await dbRead.getSeasonBySlug(slug);
    if (existing) {
      return NextResponse.json(
        { error: "A season with this slug already exists" },
        { status: 409 }
      );
    }

    const id = crypto.randomUUID();
    await dbWrite.execute(
      `INSERT INTO seasons (id, name, slug, start_date, end_date, created_by, allow_late_registration, allow_roster_changes, allow_late_withdrawal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, name, slug, start_date, end_date, admin.userId, allow_late_registration ? 1 : 0, allow_roster_changes ? 1 : 0, allow_late_withdrawal ? 1 : 0]
    );

    // Auto-register teams that have opted in (best-effort, don't fail the request)
    // Auto-registration only applies before the season starts.
    let autoRegistered = 0;
    let autoRegistrationWarning: string | null = null;
    try {
      const result = await autoRegisterTeamsForSeason(dbRead, dbWrite, id);
      autoRegistered = result.registered;
      // A per-team failure is not a conflict skip: those teams are simply not
      // registered, and an upcoming season cannot repair that through Sync
      // Rosters. Say so instead of a bare 201 that reads as full success.
      // A failed team whose compensating deletes also failed (`residue`) is
      // worse: its orphan seat can block a member from joining any other
      // team, so the wording has to point at the rows, not just the teams.
      if (result.failed > 0) {
        autoRegistrationWarning =
          `Season created, but ${result.failed} team(s) could not be auto-registered. A member may already hold a seat on another team — check those teams and register them manually before it starts.`;
        if (result.residue > 0) {
          autoRegistrationWarning +=
            ` ${result.residue} team(s) also left partial rows that could not be cleaned up automatically; remove their leftover season_team_members rows for this season before members try to register elsewhere.`;
        }
      }
    } catch (err) {
      // Best-effort, but not silent: an empty roster is exactly the state a
      // future sync-rosters run cannot fix for an upcoming season, and a bare
      // 201 told the admin the teams were in.
      console.error("Auto-registration failed (non-fatal):", err);
      autoRegistrationWarning =
        "Season created, but automatic team registration failed. Register the teams manually before it starts.";
    }

    // The season row is committed; a failed invalidation only leaves the list
    // stale for its TTL. Returning 500 made the admin retry into the slug
    // collision above and never learn the new season's id.
    await dbRead.invalidateCacheKey("seasons:list").catch(() => undefined);

    return NextResponse.json(
      {
        id,
        name,
        slug,
        start_date,
        end_date,
        status: deriveSeasonStatus(start_date, end_date),
        created_at: new Date().toISOString(),
        allow_late_registration,
        allow_roster_changes,
        allow_late_withdrawal,
        auto_registered_teams: autoRegistered,
        ...(autoRegistrationWarning === null ? {} : { warning: autoRegistrationWarning }),
      },
      { status: 201 }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (isMissingTableMessage(msg)) {
      return NextResponse.json(
        { error: "Season tables not yet migrated" },
        { status: 503 }
      );
    }
    // Same read-then-insert race as organizations: a concurrent create can
    // still win and land here as UNIQUE, which is the 409 the sequential
    // path already returns.
    if (/UNIQUE constraint failed/i.test(msg) && /seasons\.slug/i.test(msg)) {
      return NextResponse.json(
        { error: "A season with this slug already exists" },
        { status: 409 }
      );
    }
    console.error("Failed to create season:", err);
    return NextResponse.json(
      { error: "Failed to create season" },
      { status: 500 }
    );
  }
}
