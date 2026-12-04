/**
 * GET /api/organizations/[orgId]/members — list members of an organization.
 *
 * Requires authentication. Any logged-in user can view any org's member list.
 */

import { NextResponse } from "next/server";
import { resolveUser } from "@/lib/auth-helpers";
import { unauthorizedResponse } from "@/lib/api-responses";
import { getDbRead } from "@/lib/db";
import { privateJson } from "@/lib/private-json";
import { isMissingTableMessage } from "@/lib/missing-table";
import { publicDisplayName } from "@/lib/public-name";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ orgId: string }> }
) {
  const authResult = await resolveUser(request);
  if (!authResult) {
    return unauthorizedResponse();
  }

  const { orgId } = await params;
  const dbRead = await getDbRead();

  try {
    // Verify org exists
    const org = await dbRead.getOrganizationById(orgId);

    if (!org) {
      return NextResponse.json({ error: "Organization not found" }, { status: 404 });
    }

    // Get members with user details (no email)
    const results = await dbRead.listOrgMembers(orgId);

    const members = results.map((r) => ({
      id: r.id,
      orgId: r.org_id,
      userId: r.user_id,
      joinedAt: r.joined_at,
      user: {
        id: r.user_id,
        // Rows written before round 64 carry the email as the display name;
        // this route is readable by any logged-in user, so the address must
        // not leak here either. The nickname wins, as on every other list.
        name: publicDisplayName(r.nickname, r.name),
        image: r.image,
        slug: r.slug,
      },
    }));

    return privateJson({ members });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (isMissingTableMessage(msg)) {
      return NextResponse.json(
        { error: "Organization tables not yet migrated" },
        { status: 503 }
      );
    }
    console.error("Failed to list organization members:", err);
    return NextResponse.json(
      { error: "Failed to list members" },
      { status: 500 }
    );
  }
}
