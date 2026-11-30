/**
 * Auto season registration — registers teams with `auto_register_season = 1`
 * for a newly created season.
 *
 * Called from POST /api/admin/seasons after a season is created.
 * Skips teams that would cause a member conflict (user already
 * registered on another team for the same season).
 *
 * Automatic registration is limited to upcoming seasons, so owners can withdraw before they start.
 */

import type { DbRead, DbWrite } from "@/lib/db";
import { deriveSeasonStatus } from "@/lib/seasons";

export interface AutoRegisterResult {
  /** Number of teams successfully registered */
  registered: number;
  /** Number of teams skipped (conflicts, empty, etc.) */
  skipped: number;
  /** Teams whose processing failed with an error (not a conflict skip) */
  failed: number;
  /**
   * Teams whose failed batch left residue that the compensating deletes could
   * not remove (both cleanup attempts failed). Their orphan rows remain in
   * `season_teams` / `season_team_members` and can block a member from joining
   * another team; the admin has to clear them by hand.
   */
  residue: number;
  /** Whether the season was eligible for auto-registration */
  seasonEligible: boolean;
}

/**
 * Auto-register all eligible teams for a season.
 *
 * A team is eligible if:
 *   - `auto_register_season = 1`
 *   - Not already registered for this season
 *   - No member conflicts (each user can only be on one team per season)
 *
 * The season must not have started.
 *
 * Returns details about the registration result.
 */
export async function autoRegisterTeamsForSeason(
  dbRead: DbRead,
  dbWrite: DbWrite,
  seasonId: string,
): Promise<AutoRegisterResult> {
  const season = await dbRead.getSeasonById(seasonId);

  if (!season) {
    return { registered: 0, skipped: 0, failed: 0, residue: 0, seasonEligible: false };
  }

  const status = deriveSeasonStatus(season.start_date, season.end_date);
  if (status !== "upcoming") {
    return { registered: 0, skipped: 0, failed: 0, residue: 0, seasonEligible: false };
  }

  // Find teams with auto-registration enabled
  const teams = await dbRead.listAutoRegisterTeams(seasonId);

  if (teams.length === 0) {
    return { registered: 0, skipped: 0, failed: 0, residue: 0, seasonEligible: true };
  }

  let registered = 0;
  let skipped = 0;
  let failed = 0;
  let residue = 0;

  for (const team of teams) {
    try {
      // Get current team members
      const members = await dbRead.getTeamMemberUserIds(team.id);

      // Check for member conflicts — any member already registered for this season
      if (members.length > 0) {
        const conflict = await dbRead.checkSeasonMemberConflict(seasonId, members);
        if (conflict) {
          // Skip this team — a member is already on another team
          skipped++;
          continue;
        }
      }

      // Find the owner to record as registered_by
      const owner = await dbRead.getTeamOwner(team.id);
      const registeredBy = owner ?? team.created_by;

      // Register the team + freeze roster
      const regId = crypto.randomUUID();
      const memberIds = members.map(() => crypto.randomUUID());
      const statements: Array<{ sql: string; params: unknown[] }> = [
        {
          sql: `INSERT INTO season_teams (id, season_id, team_id, registered_by)
                SELECT ?, ?, ?, ? WHERE EXISTS (
                  SELECT 1 FROM seasons WHERE id = ? AND datetime(start_date) > datetime('now')
                )`,
          params: [regId, seasonId, team.id, registeredBy, seasonId],
        },
        ...members.map((m, i) => ({
          // The membership is re-checked in the statement: the member list was
          // read in an earlier round trip, and a kick that lands between the
          // two must not be undone by re-seating the user. `season_team_members`
          // has UNIQUE(season_id, user_id), so an orphan seat also blocks the
          // user's later registration on another team. INSERT (not
          // OR IGNORE) is kept deliberately: a real conflict against another
          // team's seat must still surface as a failed batch → counted as
          // failed (not skipped), never a silently partial roster.
          sql: `INSERT INTO season_team_members (id, season_id, team_id, user_id)
                SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM season_teams WHERE id = ?)
                  AND EXISTS (SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?)`,
          params: [memberIds[i] as string, seasonId, team.id, m, regId, team.id, m],
        })),
      ];

      try {
        const result = await dbWrite.batch(statements);
        if (result[0]?.meta.changes === 1) registered++;
        else skipped++;
      } catch (err) {
        // Hosted D1's REST batch atomicity is not part of its contract (only
        // the selfhost runtime passes ?transaction=true), so a failed batch
        // can leave the season_teams row or part of the roster committed;
        // UNIQUE(season_id, user_id) then blocks those members' later
        // registration and an upcoming season cannot repair it through Sync
        // Rosters. Roll the residue back by the fresh ids this attempt
        // generated — never a (season, team) sweep, which could delete a
        // registration that already existed.
        // An empty roster makes `IN ()` invalid SQL; there is nothing to
        // delete there, and the swallowed syntax error read as "cleanup ran".
        //
        // A cleanup that fails as well is the worst state: the orphan seat
        // survives and permanently blocks the member's next registration.
        // Retry each delete once before giving up, and count a team whose
        // deletes still fail in `residue` so the admin is told the truth
        // ("check those teams" cannot help a member whose seat still exists).
        const residueLeft = await compensateFailedRegistration(dbWrite, regId, memberIds);
        if (residueLeft) residue++;
        console.error(`Auto-registration failed for team ${team.id}:`, err);
        failed++;
      }
    } catch (err) {
      // Read errors (member query, conflict check, owner lookup) — skip this team
      // but continue processing others to preserve partial success count
      console.error(`Auto-registration read error for team ${team.id}:`, err);
      failed++;
    }
  }

  return { registered, skipped, failed, residue, seasonEligible: true };
}

/**
 * Remove the rows a failed auto-registration attempt may have committed.
 *
 * Targets exactly the ids this attempt generated (never a (season, team)
 * sweep, which could delete a registration that already existed). Each delete
 * is retried once: a transient failure that clears on the second try must not
 * be reported as residue, and a permanent one must be — the caller surfaces
 * it. Returns true when any row may still be present.
 */
async function compensateFailedRegistration(
  dbWrite: DbWrite,
  regId: string,
  memberIds: string[],
): Promise<boolean> {
  const attempt = async (sql: string, params: unknown[]): Promise<boolean> => {
    try {
      await dbWrite.execute(sql, params);
      return true;
    } catch (firstErr) {
      try {
        await dbWrite.execute(sql, params);
        return true;
      } catch (secondErr) {
        console.error(`Auto-registration cleanup failed twice (${params.join(",")}):`, firstErr, secondErr);
        return false;
      }
    }
  };

  let clean = true;
  if (memberIds.length > 0) {
    const deletes = memberIds.map(() => "?").join(",");
    clean = (await attempt(
      `DELETE FROM season_team_members WHERE id IN (${deletes})`,
      memberIds,
    )) && clean;
  }
  clean = (await attempt("DELETE FROM season_teams WHERE id = ?", [regId])) && clean;
  return !clean;
}
