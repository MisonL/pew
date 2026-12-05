/**
 * GET /api/auth/cli — CLI login callback endpoint.
 *
 * Flow:
 * 1. CLI starts local HTTP server, opens browser to this URL with ?callback=...
 * 2. User is already signed in via Google OAuth (or redirected to /login first)
 * 3. This endpoint fetches/generates user's api_key
 * 4. Redirects back to CLI's local server with api_key + email in query params
 *
 * Security: callback URL must be localhost or 127.0.0.1.
 */

import { NextResponse } from "next/server";
import { resolveUser } from "@/lib/auth-helpers";
import { getDbRead, getDbWrite } from "@/lib/db";
import { isE2EMode } from "@/lib/e2e-mode";
import {
  AUTH_CLI_RATE_LIMIT,
  inMemoryRateLimiter,
} from "@/lib/rate-limit";

/**
 * Resolve the public-facing origin.
 *
 * Uses NEXTAUTH_URL when available (the canonical public URL configured at
 * deploy time). Falls back to the request URL origin for local development.
 *
 * We intentionally do NOT trust X-Forwarded-Host / X-Forwarded-Proto from the
 * request — those headers are attacker-controllable and were a security issue.
 */
export function getPublicOrigin(_request: Request): string {
  if (process.env.NEXTAUTH_URL) {
    return process.env.NEXTAUTH_URL.replace(/\/+$/, "");
  }

  return new URL(_request.url).origin;
}

export async function GET(request: Request) {
  const url = new URL(request.url);

  // Key issuance is a side effect, so a navigation started by another site
  // must not reach it: a third-party page can navigate the signed-in user
  // here and have the browser carry the session cookie along. The CLI's own
  // flow is a direct navigation (Sec-Fetch-Site: none) or a same-origin
  // one; requests without the header (the CLI's tests) still pass the
  // localhost-callback validation below.
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return NextResponse.json(
      { error: "Cross-site navigation is not allowed" },
      { status: 403 },
    );
  }

  // The L2 runner's route warmup (scripts/e2e-utils.ts) probes every route
  // module to pay Next's compile cost outside the test clock. On this route
  // the probe would also burn one of the ten per-hour auth-cli slots before
  // the real tests run, so inside the isolated E2E environment a marked
  // probe skips the limiter. Outside that environment the marker is just an
  // ordinary request — production never runs with the E2E env vars set.
  const isWarmupProbe =
    isE2EMode() && url.searchParams.get("pew-warmup") === "1";

  // 1. Check authentication
  const authResult = await resolveUser(request);
  if (!authResult) {
    // Redirect to login page, preserving the return URL
    const returnUrl = url.pathname + url.search;
    const origin = getPublicOrigin(request);
    return NextResponse.redirect(
      new URL(`/login?callbackUrl=${encodeURIComponent(returnUrl)}`, origin)
    );
  }

  // Rate limit: 10 CLI auth attempts per hour per user.
  //
  // Keyed by user and checked after authentication. Spending it by client IP
  // before the session check let ten session-less requests from one NAT empty
  // the bucket every legitimate user behind that IP needed for `pew login` —
  // and the answer this route gives an anonymous request is a redirect, which
  // costs nothing. The E2E warmup probe still skips the limiter because in the
  // isolated environment it authenticates as a real test user.
  if (!isWarmupProbe) {
    const rl = inMemoryRateLimiter.check(
      `auth-cli:${authResult.userId}`,
      AUTH_CLI_RATE_LIMIT,
    );
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please try again later." },
        { status: 429, headers: { "Retry-After": String(rl.retryAfter) } },
      );
    }
  }

  // 2. Validate callback parameter
  const callback = url.searchParams.get("callback");
  const state = url.searchParams.get("state");
  if (!callback) {
    return NextResponse.json(
      { error: "Missing callback parameter" },
      { status: 400 }
    );
  }

  let callbackUrl: URL;
  try {
    callbackUrl = new URL(callback);
  } catch {
    return NextResponse.json(
      { error: "Invalid callback URL" },
      { status: 400 }
    );
  }

  // Security: only allow localhost callbacks
  if (
    callbackUrl.hostname !== "localhost" &&
    callbackUrl.hostname !== "127.0.0.1"
  ) {
    return NextResponse.json(
      { error: "callback must be a localhost URL" },
      { status: 400 }
    );
  }

  // 3. Get or generate api_key
  const dbRead = await getDbRead();
  const dbWrite = await getDbWrite();
  const userId = authResult.userId;
  const email = authResult.email ?? "";

  try {
    let apiKey = await dbRead.getUserApiKey(userId);

    if (!apiKey) {
      // Conditional update, same contract as /api/auth/code/verify: two
      // concurrent `pew login` redirects both read null, and an unconditional
      // UPDATE let the loser overwrite the winner's key while still handing
      // its now-nonexistent key to the CLI (every later call 401s).
      const newKey = generateApiKey();
      const updateResult = await dbWrite.execute(
        "UPDATE users SET api_key = ?, updated_at = datetime('now') WHERE id = ? AND api_key IS NULL",
        [newKey, userId]
      );
      if (updateResult.changes === 1) {
        apiKey = newKey;
      } else {
        apiKey = await dbRead.getUserApiKey(userId);
        if (!apiKey) {
          throw new Error("Failed to generate API key");
        }
      }
    }

    // 4. Redirect back to CLI with api_key + state
    const redirectUrl = new URL(callbackUrl.toString());
    redirectUrl.searchParams.set("api_key", apiKey);
    redirectUrl.searchParams.set("email", email);
    if (state) {
      redirectUrl.searchParams.set("state", state);
    }

    // The Location carries the fresh API key; mark the redirect like every
    // other credential response (private, no-store) rather than relying on
    // 307 being absent from the heuristic-cacheable list.
    return NextResponse.redirect(redirectUrl.toString(), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (err) {
    console.error("CLI auth error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

/** Generate a random API key: pk_ prefix + 32 hex chars */
function generateApiKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    ""
  );
  return `pk_${hex}`;
}
