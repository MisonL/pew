/**
 * Simple rate limiting utilities.
 *
 * Tracks request counts in memory within sliding time windows.
 * No external dependencies (Redis, etc.) required.
 */

import { getD1Client } from "@/lib/d1";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RateLimitConfig {
  /** Maximum requests allowed within the window */
  maxRequests: number;
  /** Time window in seconds */
  windowSeconds: number;
}

export interface RateLimitResult {
  /** Whether the request is allowed */
  allowed: boolean;
  /** Requests made in current window */
  current: number;
  /** Maximum allowed requests */
  limit: number;
  /** Seconds until window resets (approximate) */
  retryAfter: number;
}

// ---------------------------------------------------------------------------
// In-Memory Sliding-Window Rate Limiter
// ---------------------------------------------------------------------------

/**
 * Simple in-memory rate limiter using a sliding window of timestamps.
 * Suitable for single-instance deployments (e.g. Cloudflare Workers, single Node process).
 * State is lost on restart — this is acceptable for brute-force mitigation.
 *
 * Memory hygiene: an opportunistic sweep runs at most once per
 * {@link SWEEP_INTERVAL_MS} during `check()` calls. The sweep walks every
 * tracked key, prunes timestamps older than the longest window currently in
 * use, and removes keys whose timestamp arrays end up empty. This bounds
 * long-running memory growth without introducing timers (Workers-friendly).
 */
const SWEEP_INTERVAL_MS = 60_000;

class InMemoryRateLimiter {
  private windows = new Map<string, number[]>();
  private lastSweepAt = 0;
  /** Track the largest window we've ever seen so the sweep cutoff is safe. */
  private maxWindowMs = 0;

  /** Clear all tracked windows (useful for testing). */
  reset(): void {
    this.windows.clear();
    this.lastSweepAt = 0;
    this.maxWindowMs = 0;
  }

  /** Number of tracked keys. Exposed for tests / observability. */
  size(): number {
    return this.windows.size;
  }

  /**
   * Check (and record) a request.
   * @param key   - Unique key (e.g. "team-join:<userId>")
   * @param config - max requests + window size
   */
  check(key: string, config: RateLimitConfig): RateLimitResult {
    const now = Date.now();
    const windowMs = config.windowSeconds * 1000;
    const cutoff = now - windowMs;

    if (windowMs > this.maxWindowMs) {
      this.maxWindowMs = windowMs;
    }

    // Get existing timestamps and prune expired ones
    const timestamps = (this.windows.get(key) ?? []).filter((t) => t > cutoff);

    const allowed = timestamps.length < config.maxRequests;
    if (allowed) {
      timestamps.push(now);
    }

    if (timestamps.length === 0) {
      // Abandoned key after pruning — drop instead of storing []
      this.windows.delete(key);
    } else {
      this.windows.set(key, timestamps);
    }

    this.maybeSweep(now);

    return {
      allowed,
      current: timestamps.length,
      limit: config.maxRequests,
      retryAfter: allowed
        ? 0
        : Math.ceil(((timestamps[0] ?? now) + windowMs - now) / 1000),
    };
  }

  /**
   * Sweep all tracked keys at most once per {@link SWEEP_INTERVAL_MS}, dropping
   * entries whose timestamps are all older than the largest window seen.
   * This catches keys that are touched once and then never again (the source
   * of unbounded growth).
   */
  private maybeSweep(now: number): void {
    if (now - this.lastSweepAt < SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = now;

    const cutoff = now - this.maxWindowMs;
    for (const [key, timestamps] of this.windows) {
      const live = timestamps.filter((t) => t > cutoff);
      if (live.length === 0) {
        this.windows.delete(key);
      } else if (live.length !== timestamps.length) {
        this.windows.set(key, live);
      }
    }
  }
}

/** Singleton in-memory rate limiter */
export const inMemoryRateLimiter = new InMemoryRateLimiter();

// ---------------------------------------------------------------------------
// Default Configurations
// ---------------------------------------------------------------------------

/** Rate limit for team join attempts: 5 per minute per user */
export const TEAM_JOIN_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 5,
  windowSeconds: 60,
};

/** Rate limit for auth code generation: 10 per hour per signed-in user */
export const AUTH_CODE_GENERATE_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 10,
  windowSeconds: 3600, // 1 hour
};

/** Rate limit for auth code verification: 5 per minute per IP */
export const AUTH_CODE_VERIFY_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 5,
  windowSeconds: 60,
};

/**
 * Rate limit for the public invite-code check: 5 per minute per IP.
 *
 * Same bucket as `code/verify`: both answer "does this code exist and is it
 * unused?" for an unauthenticated caller, and this one neither consumes nor
 * invalidates the code on failure. Enumeration is infeasible (31^8 codes) but
 * the endpoint is otherwise an unauthenticated read amplifier with no ceiling.
 */
export const AUTH_VERIFY_INVITE_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 5,
  windowSeconds: 60,
};

/** Rate limit for CLI auth callback: 10 per hour per signed-in user (skipped for the E2E warmup probe) */
export const AUTH_CLI_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 10,
  windowSeconds: 3600, // 1 hour
};

/** Rate limit for ingest endpoint: 300 per minute per user (or per IP if unauthenticated) */
/**
 * Public leaderboard reads. Every distinct filter combination mints its own
 * cache key after a full scan, and the endpoint is reachable without auth, so
 * an unauthenticated loop over random filters grows the shared KV table and
 * forces a scan per request. 60/min is well above a human page-browsing rate
 * (the L3 suite makes ~24 calls for a whole run) and far below what makes
 * cache-key churn cheap.
 */
export const LEADERBOARD_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 60,
  windowSeconds: 60,
};

/**
 * Public login-page flags (`/api/auth/login-options`). Unauthenticated and
 * behind no cache: each call runs COUNT(*) over users.
 */
export const LOGIN_OPTIONS_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 60,
  windowSeconds: 60,
};

/**
 * Public season list (`/api/seasons`). Unauthenticated joined reads; the
 * page view kicks one call, so 60/min per IP is far above browsing and
 * below anything that makes repeated scans cheap.
 */
export const SEASONS_LIST_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 60,
  windowSeconds: 60,
};

/**
 * Unauthenticated health checks (`/api/live`). The route answers without
 * login and opens a DB read client plus a ping per call, so one client can
 * occupy the single web process from outside the login wall. 60/min is one a
 * second: far above any monitor cadence and well below a useful flood.
 */
export const LIVE_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 60,
  windowSeconds: 60,
};

/**
 * Public profile reads (`/api/users/[slug]`). The route answers anonymously
 * and its body is bounded by the profile's history rather than a query range,
 * so an unauthenticated loop repeats the whole read and no range cap shrinks
 * it.
 *
 * 240/min rather than the leaderboard's 60: one profile page view issues three
 * calls to this route (the light header, the selected range and the 365-day
 * heatmap, `use-user-profile` at `profile-content.tsx:161/164`), and the key
 * is the client IP without the slug — so 60 would throttle a NAT'd office at
 * around twenty page views a minute. Four requests a second still bounds the
 * amplification this exists for.
 */
export const PUBLIC_PROFILE_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 240,
  windowSeconds: 60,
};

/**
 * Public pricing catalogue (`/api/pricing`). No auth, ~0.5 MB of JSON per
 * response, and every dashboard page load fetches it (`usePricingMap`), so an
 * anonymous loop otherwise repeats the serialization for free.
 *
 * 240/min rather than the leaderboard's 60: the caller is the whole office
 * behind one NAT address (each page view issues one call), and the L3 browser
 * suite loads dozens of dashboard pages a minute from a single loopback
 * address. The limit exists to bound a flood of 0.5 MB bodies, not to shape
 * normal browsing — four a second leaves both use cases untouched.
 */
export const PRICING_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 240,
  windowSeconds: 60,
};

export const INGEST_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 300,
  windowSeconds: 60,
};

/** Rate limit for credential registration: 20 per hour per IP */
export const AUTH_REGISTER_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 20,
  windowSeconds: 3600, // 1 hour
};

/** Rate limit for password-reset consumption: 20 per hour per IP */
export const AUTH_RESET_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 20,
  windowSeconds: 3600, // 1 hour
};

// ---------------------------------------------------------------------------
// Client IP extraction
// ---------------------------------------------------------------------------

/**
 * Best-effort extraction of the client IP from a Request.
 *
 * Order of precedence:
 * 1. `x-forwarded-for` (LAST entry: the one our own proxy appended. First
 *    entry is client-controlled and, behind a plain `reverse_proxy` front
 *    that appends rather than overwrites, an attacker can inject arbitrary
 *    first entries to get a fresh per-IP bucket per request)
 * 2. `x-real-ip` (overwrite-style headers from the documented proxy config)
 * 3. `cf-connecting-ip` (Cloudflare)
 *
 * Falls back to "unknown" so rate limiting still applies as a global bucket
 * for requests where no proxy header is present.
 */
export function getClientIp(request: Request): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const last = xff.split(",").map((s) => s.trim()).filter(Boolean).pop();
    if (last) return last;
  }

  const realIp = request.headers.get("x-real-ip");
  if (realIp) return realIp.trim();

  const cf = request.headers.get("cf-connecting-ip");
  if (cf) return cf.trim();

  return "unknown";
}

// ---------------------------------------------------------------------------
// rqlite-Backed Login Rate Limiter (Plan 3 §3.2)
// ---------------------------------------------------------------------------

/**
 * Table-level cleanup horizon: the largest window any consumer of this SHARED
 * table may use, plus margin. Per-process maxWindowMs is wrong here — a peer
 * that has only ever seen the 60s login window would delete rows another
 * consumer is still counting (3600s auth-code windows would vanish).
 */
export const RQLITE_RATE_LIMIT_WINDOW_SECONDS = 3600;

/** IPv6 privacy extensions rotate addresses per connection; collapse to /64. */
export function ipv6PrefixKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  // Expand the compressed form to exactly 8 groups before truncating, so
  // "::1" expands to "0:0:0:0:...:1" rather than collapsing every
  // "::"-leading address into one bucket.
  const head: string[] = [];
  const tail: string[] = [];
  let atTail = false;
  for (const part of ip.split(":")) {
    if (part === "") {
      if (!atTail) {
        atTail = true;
        if (head.length === 0) head.push("0"); // leading "::"
      }
      continue;
    }
    (atTail ? tail : head).push(part);
  }
  if (!atTail) return `${head.slice(0, 4).join(":")}::/64`; // uncompressed form
  const tailCount = 8 - head.length - tail.length;
  // More than 15 colons or an address split across the 8-group boundary is
  // not an IPv6 literal (a forwarded header carries attacker bytes). Return
  // the raw string unchanged instead of padding with a negative count, which
  // threw RangeError out of the request handler.
  if (tailCount < 0) return ip;
  const groups = [...head, ...Array(tailCount).fill("0"), ...tail];
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/**
 * The rate-limit bucket for an IP string that came from a request header.
 *
 * Folds IPv6 to /64 (privacy extensions rotate the low bits per connection,
 * so the raw address hands every request its own bucket) and clamps the
 * length: an arbitrary forwarded-header value would otherwise become an
 * attacker-chosen Map key (and, on the rqlite backend, an attacker-chosen
 * row). Every unauthenticated endpoint must key through this, not through
 * `getClientIp` directly.
 */
export function boundedIpKey(ip: string): string {
  return ipv6PrefixKey(ip).slice(0, 64);
}

/** {@link boundedIpKey} for a Request. */
export function clientIpKey(request: Request): string {
  return boundedIpKey(getClientIp(request));
}

/**
 * One atomic statement decides allow/deny: the INSERT happens only while the
 * window count is below the cap, so a single leader-side statement is the
 * whole decision (no COUNT-then-INSERT race across replicas). Window math is
 * SQL-side — app-side ISO strings do not compare against SQLite's
 * 'YYYY-MM-DD HH:MM:SS' format (space < 'T', verified).
 */
class RqliteRateLimiter {
  async check(key: string, config: RateLimitConfig): Promise<RateLimitResult> {
    try {
      const db = getD1Client();
      // d1.ts query signature: query<T>(sql, params: unknown[]) - params as
      // one array arg, NOT rest args. Same for execute(sql, params).
      const { meta } = await db.query(
        `INSERT INTO rate_limit_hits(key, hit_at)
         SELECT ?, datetime('now')
         WHERE (SELECT COUNT(*) FROM rate_limit_hits
                WHERE key = ? AND hit_at > datetime('now', ?)) < ?`,
        [key, key, `-${config.windowSeconds} seconds`, config.maxRequests]
      );
      if ((meta?.changes ?? 0) === 0) {
        // Over-limit: the DB is healthy, the bucket is full. Not an error.
        return { allowed: false, current: config.maxRequests, limit: config.maxRequests, retryAfter: config.windowSeconds };
      }
      // Mirror the accepted attempt into the in-memory bucket WITHOUT
      // consulting it: when the DB later degrades, the fallback bucket already
      // carries these counts instead of starting fresh — otherwise a partial
      // outage would hand every active key a whole additional allowance
      // exactly when guessing is most attractive. (The mirror's own result is
      // irrelevant here; the DB decided.)
      inMemoryRateLimiter.check(key, config);
      this.maybeCleanup(db);
      return { allowed: true, current: 1, limit: config.maxRequests, retryAfter: 0 };
    } catch (error) {
      // Degraded, not open: the rqlite backend failed (missing 033 migration,
      // leader timeout/election), so fall back to the process-local limiter
      // for this key instead of allowing every attempt. Fail-open turned a
      // partial DB outage into unlimited password guessing with only a
      // console.warn as the signal (verified review 2026-10-21). The
      // in-memory bucket keeps the per-process bound; across replicas it is
      // weaker, but still far better than no limit at all.
      console.warn(`login rate limiter degraded (falling back to in-memory): ${error instanceof Error ? error.message : error}`);
      return inMemoryRateLimiter.check(key, config);
    }
  }

  /** 1/100 sampled DELETE bounded by the table-level constant. */
  private maybeCleanup(db: ReturnType<typeof getD1Client>): void {
    if (Math.random() >= 0.01) return;
    void db.query(
      `DELETE FROM rate_limit_hits WHERE hit_at < datetime('now', ?)`,
      [`-${RQLITE_RATE_LIMIT_WINDOW_SECONDS} seconds`]
    ).catch(() => { /* best effort */ });
  }
}

export const rqliteRateLimiter = new RqliteRateLimiter();

/**
 * Authenticated bulk reads (`/api/usage`, `/api/usage/by-device`,
 * `/api/sessions`). Their responses run from megabytes to a hundred, and the
 * public reads beside them are all rate-limited; these were not. Keyed by
 * USER, not IP: the caller is signed in, a Bearer CLI key can live for months,
 * and one office behind a NAT must not spend another user's budget. High
 * enough that normal page loads and the browser suite never touch it — the
 * limit is here for a leaked or looping credential, not for browsing.
 */
export const AUTHENTICATED_READ_RATE_LIMIT: RateLimitConfig = {
  maxRequests: 600,
  windowSeconds: 60,
};

/**
 * Apply {@link AUTHENTICATED_READ_RATE_LIMIT} to the signed-in user and
 * return a 429 response when the budget is spent, or null to proceed.
 *
 * Runs AFTER authentication on purpose: the key is the user id, so an
 * anonymous flood is answered (and limited) by the auth path itself.
 */
export function checkAuthenticatedReadRateLimit(userId: string): Response | null {
  // No shared bucket for a missing id: `read:user:` would make every such
  // caller spend one budget. The callers resolve the user first; this is a
  // guard against a future one that does not.
  if (!userId) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const result = inMemoryRateLimiter.check(`read:user:${userId}`, AUTHENTICATED_READ_RATE_LIMIT);
  if (result.allowed) return null;
  return Response.json(
    { error: "Too many requests. Please try again later." },
    { status: 429, headers: { "Retry-After": String(result.retryAfter) } },
  );
}
