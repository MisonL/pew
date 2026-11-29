/**
 * GET /api/admin/check — check if the current user is an admin.
 *
 * Returns { isAdmin: true/false }, or 503 when the in-database admin flag
 * cannot be read: "could not answer" is not the same as "not an admin", and
 * folding the two made the client redirect admins home during a DB blip.
 * Used by client-side components to conditionally show admin UI.
 *
 * In E2E mode with admin bypass (E2E_SKIP_AUTH=true + E2E_ADMIN_BYPASS=true
 * + RESOURCE_ENV=test), always returns { isAdmin: true } so Playwright tests
 * can exercise admin pages.
 */

import { resolveUser } from "@/lib/auth-helpers";
import { isAdmin, isAdminInDbChecked } from "@/lib/admin";
import { isE2EMode } from "@/lib/e2e-mode";
import { getDbRead } from "@/lib/db";
import { privateJson } from "@/lib/private-json";

/** Check if admin bypass is enabled (for L3 Playwright tests) */
function isAdminBypass(): boolean {
  return (
    isE2EMode() &&
    process.env.E2E_ADMIN_BYPASS === "true"
  );
}

export async function GET(request: Request) {
  // In E2E mode with admin bypass, always return admin for testing
  if (isAdminBypass()) {
    return privateJson({ isAdmin: true });
  }

  const authResult = await resolveUser(request);
  if (!authResult) {
    return privateJson({ isAdmin: false });
  }

  // Same rule as resolveAdmin/isAdminUser: a Bearer api_key is a long-lived
  // CLI credential that a password reset does not rotate, so it must not
  // unlock admin UI. Every admin API already refuses it — answering `true`
  // here would only render entries that then 403.
  if (authResult.via === "bearer") {
    return privateJson({ isAdmin: false });
  }

  let email: string | null | undefined = authResult.email;
  if (!email) {
    const db = await getDbRead();
    email = await db.getUserEmail(authResult.userId);
  }

  // Allowlist match OR the in-database is_admin flag (first /setup user).
  if (isAdmin(email)) {
    return privateJson({ isAdmin: true });
  }
  const dbFlag = await isAdminInDbChecked(authResult.userId);
  // A database error is "could not answer", not "not an admin": answering 200
  // with false made the client treat a blip as an authoritative denial and
  // redirect admins home. 503 lets the tri-state UI show a retry notice.
  if (dbFlag.status === "unavailable") {
    return privateJson({ error: "admin check unavailable" }, { status: 503 });
  }
  return privateJson({ isAdmin: dbFlag.isAdmin });
}
