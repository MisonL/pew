/**
 * GET /api/devices — list all devices for the authenticated user.
 * PUT /api/devices — upsert a device alias.
 * PATCH /api/devices — revoke or restore a device.
 * DELETE /api/devices — delete device metadata while preserving usage.
 */

import { NextResponse } from "next/server";
import { MAX_STRING_LENGTH, isNonEmptyString } from "@pew/core";
import { resolveUser } from "@/lib/auth-helpers";
import { unauthorizedResponse } from "@/lib/api-responses";
import { getDbRead, getDbWrite, UserNotFoundError } from "@/lib/db";
import { readJsonBody } from "@/lib/request-json";

/** Device rows are per-user: never let a shared cache hold them. */
const NO_STORE = { "Cache-Control": "private, no-store" };

// ---------------------------------------------------------------------------
// GET /api/devices
// ---------------------------------------------------------------------------

export async function GET(request: Request) {
  const authResult = await resolveUser(request, { deferDbCheck: true });
  if (!authResult) {
    return unauthorizedResponse();
  }
  const userId = authResult.userId;

  const dbRead = await getDbRead();

  try {
    const results = await dbRead.listDevices(userId, {
      ...(authResult.deferredVerification && { verifyUserId: userId }),
    });

    const devices = results.map((row) => ({
      device_id: row.device_id,
      alias: row.alias,
      first_seen: row.first_seen ?? null,
      last_seen: row.last_seen ?? null,
      total_tokens: row.total_tokens ?? 0,
      sources: row.sources ? row.sources.split(",") : [],
      model_count: row.model_count ?? 0,
      revoked: row.revoked === 1,
    }));

    return NextResponse.json({ devices }, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof UserNotFoundError) {
      return unauthorizedResponse();
    }
    console.error("Failed to query devices:", err);
    return NextResponse.json(
      { error: "Failed to query devices" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// PUT /api/devices
// ---------------------------------------------------------------------------

export async function PUT(request: Request) {
  const authResult = await resolveUser(request);
  if (!authResult) {
    return unauthorizedResponse();
  }
  const userId = authResult.userId;

  const parsed = await readJsonBody<{ device_id?: string; alias?: string }>(request, "Invalid JSON body");
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  // Validate device_id
  const deviceId = body.device_id;
  if (!deviceId || typeof deviceId !== "string" || !deviceId.trim()) {
    return NextResponse.json(
      { error: "device_id is required" },
      { status: 400 }
    );
  }

  // Validate alias
  const alias = typeof body.alias === "string" ? body.alias.trim() : "";
  if (!alias) {
    return NextResponse.json(
      { error: "alias must be a non-empty string" },
      { status: 400 }
    );
  }
  if (alias.length > 50) {
    return NextResponse.json(
      { error: "alias must be 50 characters or fewer" },
      { status: 400 }
    );
  }

  const dbRead = await getDbRead();
  const dbWrite = await getDbWrite();

  try {
    // 1. Verify device exists in user's usage_totals OR device_aliases
    const deviceExists = await dbRead.checkDeviceExists(userId, deviceId);

    if (!deviceExists) {
      return NextResponse.json(
        { error: "device_id not found" },
        { status: 400 }
      );
    }

    // 2. Check for duplicate alias (case-insensitive, different device)
    const duplicate = await dbRead.checkDuplicateDeviceAlias(userId, alias, deviceId);

    if (duplicate) {
      return NextResponse.json(
        { error: "Alias already in use by another device" },
        { status: 409 }
      );
    }

    // 3. Upsert alias
    await dbWrite.execute(
      `INSERT INTO device_aliases (user_id, device_id, alias, updated_at)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT (user_id, device_id) DO UPDATE
         SET alias = excluded.alias, updated_at = excluded.updated_at`,
      [userId, deviceId, alias]
    );

    return NextResponse.json({ success: true }, { headers: NO_STORE });
  } catch (err) {
    // The duplicate check above is a read; two concurrent requests can both
    // pass it and the loser then trips the LOWER(TRIM(alias)) unique index.
    // That is the same conflict the sequential path answers with 409, so it
    // must not surface as a generic 500. SQLite names a unique *index* in the
    // message ("index 'idx_device_alias_unique'") and a unique *column set*
    // as "device_aliases.…", so match either spelling.
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(msg) && /device_alias|idx_device_alias_unique/i.test(msg)) {
      return NextResponse.json(
        { error: "Alias already in use by another device" },
        { status: 409 }
      );
    }
    console.error("Failed to update device alias:", err);
    return NextResponse.json(
      { error: "Failed to update device alias" },
      { status: 500 }
    );
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/devices
// ---------------------------------------------------------------------------

export async function PATCH(request: Request) {
  const authResult = await resolveUser(request);
  if (!authResult) {
    return unauthorizedResponse();
  }
  const userId = authResult.userId;

  // Same bounded reader as every other authenticated write route: request.json()
  // has no size limit, and a null/array/number body would otherwise reach the
  // field reads below.
  const parsed = await readJsonBody<{ device_id?: string; revoked?: boolean }>(request, "Invalid JSON body");
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  const deviceId = body.device_id;
  if (!isNonEmptyString(deviceId, MAX_STRING_LENGTH)) {
    return NextResponse.json({ error: `device_id must be a non-empty string of at most ${MAX_STRING_LENGTH} characters` }, { status: 400 });
  }
  if (typeof body.revoked !== "boolean") {
    return NextResponse.json({ error: "revoked must be a boolean" }, { status: 400 });
  }

  const dbRead = await getDbRead();
  const dbWrite = await getDbWrite();
  try {
    // Same existence gate as PUT: without it any authenticated user could
    // park unbounded rows in device_revocations for ids they never used.
    // Restoring stays unconditional — a revocation row for a device that has
    // since been deleted must still be removable.
    if (body.revoked && !(await dbRead.checkDeviceExists(userId, deviceId))) {
      return NextResponse.json({ error: "device_id not found" }, { status: 400 });
    }
    if (body.revoked) {
      await dbWrite.execute(
        `INSERT INTO device_revocations (user_id, device_id, revoked_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT (user_id, device_id) DO UPDATE
           SET revoked_at = excluded.revoked_at`,
        [userId, deviceId],
      );
    } else {
      await dbWrite.execute(
        `DELETE FROM device_revocations WHERE user_id = ? AND device_id = ?`,
        [userId, deviceId],
      );
    }
    return NextResponse.json({ success: true, revoked: body.revoked }, { headers: NO_STORE });
  } catch (err) {
    console.error("Failed to update device revocation:", err);
    return NextResponse.json({ error: "Failed to update device revocation" }, { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/devices
// ---------------------------------------------------------------------------

export async function DELETE(request: Request) {
  const authResult = await resolveUser(request);
  if (!authResult) {
    return unauthorizedResponse();
  }
  const userId = authResult.userId;

  const parsed = await readJsonBody<{ device_id?: string }>(request, "Invalid JSON body");
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;

  const deviceId = body?.device_id;
  if (!isNonEmptyString(deviceId, MAX_STRING_LENGTH)) {
    return NextResponse.json(
      { error: `device_id must be a non-empty string of at most ${MAX_STRING_LENGTH} characters` },
      { status: 400 }
    );
  }

  const dbWrite = await getDbWrite();

  try {
    await dbWrite.batch([
      { sql: `DELETE FROM device_records WHERE user_id = ? AND device_id = ?`, params: [userId, deviceId] },
    ]);

    return NextResponse.json({ success: true }, { headers: NO_STORE });
  } catch (err) {
    console.error("Failed to delete device:", err);
    return NextResponse.json(
      { error: "Failed to delete device" },
      { status: 500 }
    );
  }
}
