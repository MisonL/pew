/**
 * A public display name for leaderboard, season and profile surfaces.
 *
 * Round 64 stopped storing the email as the display name, but rows written
 * before that carry `name = email`. The profile page already treats an
 * email-shaped name as "no name"; every public ranking endpoint must apply
 * the same rule or the address ends up in public JSON anyway. An explicit
 * nickname always wins.
 */
export function publicDisplayName(
  nickname: string | null | undefined,
  name: string | null | undefined,
): string | null {
  return nickname ?? (name && !name.includes("@") ? name : null) ?? null;
}
