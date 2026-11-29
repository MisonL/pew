/**
 * GET/POST/DELETE /api/admin/invites — admin-only invite code management.
 *
 * - GET    → list all invite codes with usage info
 * - POST   → generate new invite codes
 * - DELETE → delete an unused or burned invite code
 */

import { NextResponse } from "next/server";
import { resolveAdmin } from "@/lib/admin";
import { readJsonBody } from "@/lib/request-json";
import { getDbRead, getDbWrite } from "@/lib/db";
import { generateInviteCode } from "@/lib/invite";
import { privateJson } from "@/lib/private-json";
import { isMissingTableMessage } from "@/lib/missing-table";

// ---------------------------------------------------------------------------
// GET — list all invite codes
// ---------------------------------------------------------------------------

export async function GET(request: Request) {
  const admin = await resolveAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const dbRead = await getDbRead();

  try {
    // Admin list wants all codes - use 1000 as reasonable upper bound
    const results = await dbRead.listInviteCodes(1000);
    return privateJson({ rows: results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (isMissingTableMessage(msg)) {
      return privateJson({ rows: [] });
    }
    console.error("Failed to load invite codes:", err);
    return NextResponse.json(
      { error: "Failed to load invite codes" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// POST — generate new invite codes
// ---------------------------------------------------------------------------

export async function POST(request: Request) {
  const admin = await resolveAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const count = typeof parsed.body.count === "number" ? parsed.body.count : 1;

  if (!Number.isInteger(count) || count < 1) {
    return NextResponse.json(
      { error: "count must be a positive integer" },
      { status: 400 }
    );
  }
  if (count > 20) {
    return NextResponse.json(
      { error: "count must be at most 20" },
      { status: 400 }
    );
  }

  const dbRead = await getDbRead();
  const dbWrite = await getDbWrite();
  const codes: string[] = [];

  try {
    for (let i = 0; i < count; i++) {
      // Generate unique code with retry for collision — against the table and
      // against this batch, which has not been written yet.
      let code: string;
      let attempts = 0;
      do {
        code = generateInviteCode();
        attempts++;
        if (attempts > 10) {
          return NextResponse.json(
            { error: "Failed to generate unique code after retries" },
            { status: 500 }
          );
        }
        // Check for collision
        const existing = codes.includes(code) || (await dbRead.checkInviteCodeExists(code));
        if (!existing) break;
        // biome-ignore lint/correctness/noConstantCondition: retry-until-unique loop bounded by the attempts guard above
      } while (true);

      codes.push(code);
    }

    // One batch instead of one insert per row: a row-by-row loop could fail
    // partway and leave the earlier codes in the table while the route
    // answered 500 with no codes — usable invites the admin never saw. The
    // batch is the documented unit of a single request (the self-host adapter
    // applies it in one rqlite transaction); the hosted D1 REST adapter is not
    // atomic, which the bootstrapAdmin guard elsewhere already accounts for.
    await dbWrite.batch(codes.map((code) => ({
      sql: "INSERT INTO invite_codes (code, created_by) VALUES (?, ?)",
      params: [code, admin.userId],
    })));

    return privateJson({ codes }, { status: 201 });
  } catch (err) {
    console.error("Failed to generate invite codes:", err);
    return NextResponse.json(
      { error: "Failed to generate invite codes" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// DELETE — delete an unused or burned invite code
// ---------------------------------------------------------------------------

export async function DELETE(request: Request) {
  const admin = await resolveAdmin(request);
  if (!admin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const url = new URL(request.url);
  const idStr = url.searchParams.get("id");
  if (!idStr) {
    return NextResponse.json(
      { error: "id query parameter is required" },
      { status: 400 }
    );
  }

  const id = Number(idStr);
  if (!Number.isInteger(id) || id < 1) {
    return NextResponse.json({ error: "Invalid id" }, { status: 400 });
  }

  const dbRead = await getDbRead();
  const dbWrite = await getDbWrite();

  try {
    // Single atomic DELETE — only removes unused or burned (pending:*) codes.
    // Avoids TOCTOU race between a prior SELECT check and DELETE.
    const meta = await dbWrite.execute(
      "DELETE FROM invite_codes WHERE id = ? AND (used_by IS NULL OR used_by LIKE 'pending:%')",
      [id]
    );

    if (meta.changes > 0) {
      return privateJson({ deleted: true });
    }

    // changes=0: either the row doesn't exist, or it's fully consumed.
    const row = await dbRead.getInviteCodeById(id);

    if (!row) {
      return NextResponse.json({ error: "Code not found" }, { status: 404 });
    }

    // Row exists but DELETE didn't match — it's a fully consumed code
    return NextResponse.json(
      { error: "Cannot delete a used invite code" },
      { status: 409 }
    );
  } catch (err) {
    console.error("Failed to delete invite code:", err);
    return NextResponse.json(
      { error: "Failed to delete invite code" },
      { status: 500 }
    );
  }
}
