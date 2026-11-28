/**
 * Shared auth helper for API routes.
 *
 * In E2E mode (E2E_SKIP_AUTH=true + RESOURCE_ENV=test, the runner's isolated
 * per-run environment), returns the
 * test user configured via E2E_TEST_USER_ID / E2E_TEST_USER_EMAIL env vars
 * so that API tests can run without OAuth. Defaults to a fixed ID for
 * local dev; the E2E runner overrides these with a per-run unique ID to
 * prevent concurrent CI jobs from colliding on the shared test database.
 */

import { auth } from "@/auth";
import { getDbRead } from "@/lib/db";
import { isE2EMode } from "@/lib/e2e-mode";

/** The user ID used when E2E auth is bypassed (overridable via env) */
export const E2E_TEST_USER_ID =
  process.env.E2E_TEST_USER_ID || "e2e-test-user-id";
export const E2E_TEST_USER_EMAIL =
  process.env.E2E_TEST_USER_EMAIL || "e2e@test.local";

export interface AuthResult {
  userId: string;
  email?: string | undefined;
  /**
   * How the caller authenticated. Admin routes must require "session": a
   * Bearer api_key is a long-lived CLI credential with no expiry and no
   * per-request second factor, and it is only revoked when the account's
   * password is reset — so allowing it on admin routes would let a leaked CLI
   * key mint password-reset tokens for any user with no independent check.
   * Undefined on the E2E bypass path (treated as a session).
   */
  via?: "session" | "bearer";
  /**
   * True when the caller asked to skip the eager users.getById check; the
   * route folds `verifyUserId` into its main read RPC instead (one round trip
   * saved on every authenticated read).
   */
  deferredVerification?: boolean;
  cliUpgradeNoticeSeenAt?: string | null;
}

/**
 * Session lookup that also reports whether a session existed at all.
 *
 * `resolveUser` needs that distinction: a session whose user row is gone must
 * not fall through to the Bearer path, while no session at all may.
 */
async function sessionUser(options?: { deferDbCheck?: boolean }): Promise<{
  present: boolean;
  user: AuthResult | null;
}> {
  // E2E bypass: deterministic test user
  if (isE2EMode()) {
    return {
      present: true,
      user: { userId: E2E_TEST_USER_ID, email: E2E_TEST_USER_EMAIL },
    };
  }

  const session = await auth();
  if (!session?.user?.id) return { present: false, user: null };

  if (options?.deferDbCheck) {
    return {
      present: true,
      user: {
        userId: session.user.id,
        email: session.user.email ?? undefined,
        via: "session",
        deferredVerification: true,
      },
    };
  }

  const db = await getDbRead();
  const user = await db.getUserById(session.user.id);
  return {
    present: true,
    user: user
      ? {
          userId: user.id,
          email: user.email,
          via: "session",
          ...(user.cli_upgrade_notice_seen_at !== undefined && {
            cliUpgradeNoticeSeenAt: user.cli_upgrade_notice_seen_at,
          }),
        }
      : null,
  };
}

/**
 * Resolve the interactive session only — never a Bearer api_key.
 *
 * Server Components use this: there is no request header to read a CLI
 * credential from, and a page must not treat one as a browser session.
 * `resolveUser` composes it with the Bearer path for API routes.
 */
export async function resolveSessionUser(): Promise<AuthResult | null> {
  return (await sessionUser()).user;
}

/**
 * Resolve the authenticated user for an API request.
 *
 * Priority:
 * 1. E2E bypass (E2E_SKIP_AUTH=true + RESOURCE_ENV=test)
 * 2. Auth.js session
 * 3. Bearer api_key
 *
 * When `deferDbCheck: true` is passed for session auth, skips the eager
 * `users.getById` RPC so the caller can fold `verifyUserId` into its main read RPC.
 */
export async function resolveUser(
  request: Request,
  options?: { deferDbCheck?: boolean },
): Promise<AuthResult | null> {
  const session = await sessionUser(options);
  if (session.present) return session.user;

  // Bearer api_key auth
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const apiKey = authHeader.slice(7);
    const db = await getDbRead();
    const row = await db.getUserByApiKey(apiKey);
    if (row) {
      return { userId: row.id, email: row.email, via: "bearer" };
    }
  }

  return null;
}
