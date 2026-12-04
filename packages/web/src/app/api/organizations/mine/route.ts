/**
 * GET /api/organizations/mine — list organizations the current user belongs to.
 *
 * Requires authentication. Admins see all organizations.
 */

import { NextResponse } from "next/server";
import { resolveUser } from "@/lib/auth-helpers";
import { unauthorizedResponse } from "@/lib/api-responses";
import { isAdminUser } from "@/lib/admin";
import { getDbRead } from "@/lib/db";
import { isMissingTableMessage } from "@/lib/missing-table";
import { privateJson } from "@/lib/private-json";

export async function GET(request: Request) {
  const authResult = await resolveUser(request);
  if (!authResult) {
    return unauthorizedResponse();
  }

  try {
    const dbRead = await getDbRead();
    const isAdmin = await isAdminUser(authResult);

    // Admins see all organizations, regular users see only their memberships
    const results = isAdmin
      ? await dbRead.listOrganizations()
      : await dbRead.listUserOrganizations(authResult.userId);

    const organizations = results.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      logoUrl: r.logo_url,
    }));

    return NextResponse.json(
      // scope tells the client whether this list answers "which orgs am I
      // in" (membership) or "which orgs exist" (all, for admins); Join/Leave
      // reflection checks are only meaningful for the former.
      { organizations, scope: isAdmin ? "all" : "membership" },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (isMissingTableMessage(msg)) {
      return privateJson({ organizations: [] });
    }
    console.error("Failed to list user organizations:", err);
    return NextResponse.json(
      { error: "Failed to list organizations" },
      { status: 500 }
    );
  }
}
