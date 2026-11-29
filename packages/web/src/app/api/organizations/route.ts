/**
 * GET /api/organizations — list all organizations with member counts.
 *
 * Requires authentication. Returns all organizations (not just user's).
 */

import { NextResponse } from "next/server";
import { resolveUser } from "@/lib/auth-helpers";
import { getDbRead } from "@/lib/db";
import { privateJson } from "@/lib/private-json";
import { MISSING_TABLE_MARKER } from "@pew/core";

export async function GET(request: Request) {
  const authResult = await resolveUser(request);
  if (!authResult) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const dbRead = await getDbRead();
    const results = await dbRead.listOrganizationsWithCount();

    const organizations = results.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      logoUrl: r.logo_url,
      memberCount: r.member_count,
    }));

    return privateJson({ organizations });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    // DbRead reaches this route through worker-read, which never echoes raw
    // SQL: the pre-migration database answers with a fixed marker instead.
    if (msg.includes("no such table") || msg.includes(MISSING_TABLE_MARKER)) {
      return privateJson({ organizations: [] });
    }
    console.error("Failed to list organizations:", err);
    return NextResponse.json(
      { error: "Failed to list organizations" },
      { status: 500 }
    );
  }
}
