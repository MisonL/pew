/**
 * Whether a join/leave write is visible in the refreshed "my organizations"
 * list.
 *
 * SWR's revalidate-only `mutate()` resolves even when the refetch fails, so a
 * `try/catch` around it can never distinguish a successful refresh from a
 * failed one. The refreshed data is the signal instead: if the org's
 * membership does not match the action that just succeeded, the refresh did
 * not land and the optimistic override must be kept.
 */
export function membershipReflected(
  organizations: Array<{ id: string }> | undefined,
  orgId: string,
  action: "join" | "leave",
): boolean {
  if (!organizations) return false;
  const present = organizations.some((org) => org.id === orgId);
  return action === "join" ? present : !present;
}
