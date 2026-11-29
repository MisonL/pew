/**
 * GET/POST /api/admin/organizations — admin-only organization management.
 *
 * - GET  → list all organizations with member counts
 * - POST → create a new organization
 */

import { NextResponse } from "next/server";
import { resolveAdmin } from "@/lib/admin";
import { readJsonBody } from "@/lib/request-json";
import { getDbRead, getDbWrite } from "@/lib/db";
import { privateJson } from "@/lib/private-json";
import { isMissingTableMessage } from "@/lib/missing-table";

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const SLUG_RE = /^[a-z0-9-]{1,32}$/;

// ---------------------------------------------------------------------------
// GET — list all organizations
// ---------------------------------------------------------------------------

export async function GET(request: Request) {
  const admin = await resolveAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const dbRead = await getDbRead();

  try {
    const results = await dbRead.listOrganizationsWithCount();

    const organizations = results.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      logoUrl: r.logo_url,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      memberCount: r.member_count,
    }));

    return privateJson({ organizations });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (isMissingTableMessage(msg)) {
      return NextResponse.json(
        { error: "Organization tables not yet migrated" },
        { status: 503 }
      );
    }
    console.error("Failed to list organizations:", err);
    return NextResponse.json(
      { error: "Failed to list organizations" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// POST — create a new organization
// ---------------------------------------------------------------------------

export async function POST(request: Request) {
  const admin = await resolveAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const { name: rawName, slug } = parsed.body as {
    name?: string;
    slug?: string;
  };

  // Store the name without surrounding whitespace: a padded name sorts to
  // the top of every list and reads as a duplicate of the unpadded one.
  const name = typeof rawName === "string" ? rawName.trim() : rawName;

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

  const dbRead = await getDbRead();
  const dbWrite = await getDbWrite();

  try {
    // Check slug uniqueness
    const existing = await dbRead.getOrganizationBySlug(slug);
    if (existing) {
      return NextResponse.json(
        { error: "An organization with this slug already exists" },
        { status: 409 }
      );
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    await dbWrite.execute(
      `INSERT INTO organizations (id, name, slug, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, name, slug, admin.userId, now, now]
    );

    return NextResponse.json(
      {
        id,
        name,
        slug,
        logoUrl: null,
        createdBy: admin.userId,
        createdAt: now,
        updatedAt: now,
        memberCount: 0,
      },
      { status: 201 }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (isMissingTableMessage(msg)) {
      return NextResponse.json(
        { error: "Organization tables not yet migrated" },
        { status: 503 }
      );
    }
    // The uniqueness check above is a read; a concurrent create can still win
    // the race and land here as UNIQUE, which is the same conflict the
    // sequential path reports as 409.
    if (/UNIQUE constraint failed/i.test(msg) && /organizations\.slug/i.test(msg)) {
      return NextResponse.json(
        { error: "An organization with this slug already exists" },
        { status: 409 }
      );
    }
    console.error("Failed to create organization:", err);
    return NextResponse.json(
      { error: "Failed to create organization" },
      { status: 500 }
    );
  }
}
