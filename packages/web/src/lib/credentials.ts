/**
 * Email + password credentials: scrypt hashing and (Task 3) registration.
 *
 * Reasons this is its own module rather than folded into auth.ts:
 *   - lib/invite.ts's gate keys off the `accounts` table, which credentials
 *     users never populate; the credential path needs its own gate (see
 *     lib/invite.ts comment and spec §4.4).
 *   - scrypt params and the storage format are security-critical and want
 *     their own tests.
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import type { ScryptOptions } from "node:crypto";
import { getD1Client } from "./d1";
import { getDbRead, getDbWrite } from "./db";
import { validateInviteCode } from "./invite";
import { isAdmin } from "./admin";

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (err, key) =>
      err ? reject(err) : resolve(key)
    );
  });
}

// N=32768 with r=8 needs 128*N*r + 128*r*p = 33,555,456 bytes of memory, which
// is just over Node's default maxmem (32 MiB) and throws "Invalid scrypt
// params". Pass maxmem explicitly.
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 } as const;

/**
 * Login-path CPU guard. Each scrypt derivation costs ~33 MiB and tens of
 * milliseconds; scryptSync would block the single web process outright
 * (verified: 64.5 ms per call), and rotating emails defeats the per-email
 * limiter, so an unauthenticated attacker could stall every dashboard/API
 * request with a handful of concurrent login POSTs. The async form runs on
 * the libuv threadpool, and this cap bounds how much derivation work can be
 * queued at once — excess attempts fail closed (login rejected) instead of
 * piling up.
 */
const MAX_CONCURRENT_SCRYPT = 8;
let scryptInFlight = 0;
// Test-only: force the derivation slot to appear exhausted so the callers'
// slot-exhaustion branches are reachable without queueing 8 real scrypt runs.
let forceSlotExhausted = false;
export function setScryptSlotForced(value: boolean): void { forceSlotExhausted = value; }

/**
 * The message every registration/reset path uses when no derivation slot is
 * free. The routes match on this exact string to answer 503 + Retry-After
 * instead of a 4xx blaming the caller's input.
 */
export const DERIVATION_BUSY_ERROR = "Too many concurrent requests";

/**
 * The message the registration paths use when the address already exists.
 * Matching the raw SQLite text at the route would repeat the bug this list
 * exists to prevent (any internal error passing a substring check), so the
 * cause is named here, at the statement that knows it.
 */
export const EMAIL_ALREADY_REGISTERED = "This email address is already registered";

/** Test-only introspection: current number of in-flight derivations. */
export function scryptInFlightCount(): number {
  return scryptInFlight;
}

/** Bound the in-flight derivations and await the result on the threadpool. */
export function deriveScrypt(password: string, salt: Buffer, keylen: number, params: { N: number; r: number; p: number; maxmem: number }): Promise<Buffer | null> {
  if (forceSlotExhausted || scryptInFlight >= MAX_CONCURRENT_SCRYPT) return Promise.resolve(null);
  scryptInFlight++;
  return (async () => {
    try {
      return (await scryptAsync(password, salt, keylen, params)) as Buffer;
    } finally {
      scryptInFlight--;
    }
  })();
}

/**
 * Hash a password for storage. Returns null when the global derivation slot
 * is exhausted so the caller can reject without blocking the event loop.
 */
export async function hashPassword(password: string): Promise<string | null> {
  const salt = randomBytes(16);
  const hash = await deriveScrypt(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  });
  if (!hash) return null;
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, nRaw, rRaw, pRaw, saltB64, hashB64] = parts;
  if (!nRaw || !rRaw || !pRaw || !saltB64 || !hashB64) return false;
  const N = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(saltB64, "base64");
    expected = Buffer.from(hashB64, "base64");
  } catch {
    return false;
  }
  let actual: Buffer | null;
  try {
    actual = await deriveScrypt(password, salt, expected.length, {
      N,
      r,
      p,
      maxmem: SCRYPT.maxmem,
    });
  } catch {
    return false;
  }
  if (!actual) return false;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Wasted scrypt work for a nonexistent user, so login latency does not reveal
 * whether an email is registered.
 */
export async function verifyPasswordDummy(password: string): Promise<void> {
  const salt = randomBytes(16);
  await deriveScrypt(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem,
  }).catch(() => null);
}

// ---------------------------------------------------------------------------
// Registration and lookup
// ---------------------------------------------------------------------------

export interface CredentialUser {
  id: string;
  email: string;
  password_hash: string | null;
  name: string;
  is_public: number;
  is_admin: number;
}

/**
 * Look up a credentials user by email, including the password hash.
 *
 * Reads directly through the D1 REST client (lib/d1.ts) rather than the read
 * Worker's users.getByEmail RPC: that RPC returns a fixed UserAuth projection
 * with no password_hash, and widening it would mean editing lib/rpc-types.ts,
 * worker-read, and lib/db.ts — three upstream files, out of scope (spec §4.4).
 */
export async function findCredentialUser(email: string): Promise<CredentialUser | null> {
  const { results } = await getD1Client().query<CredentialUser>(
    `SELECT id, email, password_hash, name, is_public, is_admin
     FROM users WHERE email = ?`,
    [email]
  );
  return results[0] ?? null;
}

/**
 * Create a credentials user, consuming an invite code atomically.
 *
 * Mirrors lib/invite.ts's consume pattern (UPDATE ... WHERE used_by IS NULL,
 * then check changes): the invite is burned in the same flow that creates the
 * user, so a code cannot be reused by two concurrent registrations.
 *
 * Invite codes are created by an admin AFTER the first /setup, so this path is
 * never used to bootstrap — bootstrapAdmin() does that.
 *
 * The admin's "require_invite_code" setting governs this path too. Reading it
 * only in the OAuth gate (lib/invite.ts) left the two halves disagreeing: an
 * admin who turned invitations off was told "anyone can register" while
 * credential signups still demanded a code, and a code typed in that state was
 * burned for nothing. `inviteCode` is therefore optional when the setting is
 * "false".
 */
export async function registerWithInvite(input: {
  email: string;
  name: string | null;
  password: string;
  inviteCode: string;
}): Promise<{ userId: string }> {
  const { email, name, password, inviteCode } = input;

  const dbRead = await getDbRead();
  const requireInvite = (await dbRead.getAppSetting("require_invite_code")) !== "false";

  // Invite format comes first so an anonymous caller without a code gets the
  // same "invite required" answer for every address. Checking the admin list
  // first answered "This email address is reserved" only for ADMIN_EMAILS
  // addresses — a free oracle for the administrator's address (the message is
  // on the route's allowlist and surfaces as a 400).
  if (requireInvite && !validateInviteCode(inviteCode)) {
    throw new Error("A valid invite code is required to register");
  }
  if (inviteCode && !validateInviteCode(inviteCode)) {
    throw new Error("A valid invite code is required to register");
  }

  // Admin status is a string match on ADMIN_EMAILS (lib/admin.ts), and this
  // path does not verify that the caller owns the address — OAuth does. An
  // invite holder could otherwise register `admin@example.com` before the real
  // owner's first Google login and inherit admin. Bootstrap is exempt: it is
  // the first user and becomes admin by design.
  if (isAdmin(email)) throw new Error("This email address is reserved");

  const dbWrite = await getDbWrite();
  const userId = crypto.randomUUID();

  // Derive before consuming the invite: the insert used to compute the hash
  // synchronously inside its parameter list (65 ms of event-loop block), and
  // a hash failure here must not burn a code.
  const passwordHash = await hashPassword(password);
  if (!passwordHash) throw new Error(DERIVATION_BUSY_ERROR);

  if (requireInvite) {
    // Consume the invite first: if this returns changes === 0 the code was
    // invalid or already used, and we must not create the user.
    const consumed = await dbWrite.execute(
      `UPDATE invite_codes
       SET used_by = ?, used_at = datetime('now')
       WHERE code = ? AND used_by IS NULL`,
      [userId, inviteCode]
    );
    if (consumed.changes === 0) {
      throw new Error("Invalid or already used invite code");
    }
  }

  try {
    await dbWrite.execute(
      `INSERT INTO users (id, email, name, password_hash, is_public, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, datetime('now'), datetime('now'))`,
      [userId, email, name ?? null, passwordHash]
    );
  } catch (err) {
    // The user INSERT failed (e.g. duplicate email): release the invite so it
    // is not burned. Best-effort — the admin can also issue a fresh code.
    if (requireInvite) {
      try {
        await dbWrite.execute(
          `UPDATE invite_codes SET used_by = NULL, used_at = NULL
           WHERE code = ? AND used_by = ?`,
          [inviteCode, userId]
        );
      } catch {
        // Ignore: the original error is what matters.
      }
    }
    // Name the cause without leaking whether the address exists to an
    // anonymous caller: the message is the same shape the invite pre-check
    // uses, and the route maps it to 409. Registration for an existing email
    // is a common, non-faulty outcome — 500 pointed operators at a server
    // bug and polluted error monitoring.
    if (/UNIQUE constraint failed.*users\.email/i.test(err instanceof Error ? err.message : "")) {
      throw new Error(EMAIL_ALREADY_REGISTERED);
    }
    throw err;
  }

  return { userId };
}

// ---------------------------------------------------------------------------
// Password reset (admin-initiated; no email capability)
// ---------------------------------------------------------------------------

/** How long an admin-issued reset token stays valid. */
export const RESET_TOKEN_TTL_MINUTES = 60;

/**
 * Create a single-use password-reset token for a user, returning the opaque
 * token the admin hands over out of band (there is no SMTP — spec §4.4).
 *
 * Any outstanding tokens for the user are invalidated first so only the most
 * recent is usable.
 */
export async function createPasswordReset(userId: string): Promise<string> {
  const dbWrite = await getDbWrite();
  const token = randomBytes(32).toString("base64url");
  // Delete-then-insert together. Atomic on the self-hosted rqlite adapter, not
  // documented for the hosted D1 REST batch (see lib/d1.ts); if it ever splits,
  // the user simply has no valid token and requests another reset — no
  // security-relevant state is left inconsistent.
  await dbWrite.batch([
    { sql: "DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL", params: [userId] },
    {
      sql: `INSERT INTO password_resets (token, user_id, expires_at)
            VALUES (?, ?, datetime('now', ?))`,
      params: [token, userId, `+${RESET_TOKEN_TTL_MINUTES} minutes`],
    },
  ]);
  return token;
}

/**
 * Consume a reset token and set a new password. Returns the affected user id,
 * or null if the token is unknown, already used, or expired.
 *
 * Throws DERIVATION_BUSY_ERROR when no derivation slot is free. It
 * must not fold that into the null return: null means "this token is bad", and
 * the route turns it into 400 Invalid-or-expired — which would tell a user
 * holding a good, unburned token to throw it away.
 */
export async function consumePasswordReset(
  token: string,
  newPassword: string
): Promise<{ userId: string } | null> {
  const { results } = await getD1Client().query<{ user_id: string; expires_at: string }>(
    // Compare expiry SQL-side: expires_at is SQLite 'YYYY-MM-DD HH:MM:SS' (UTC,
    // written via datetime('now', ...)). JS Date parses the space-separated
    // form as LOCAL time, which would skew the window on any non-UTC host.
    `SELECT user_id, expires_at FROM password_resets
     WHERE token = ? AND used_at IS NULL AND expires_at > datetime('now')`,
    [token]
  );
  const row = results[0];
  if (!row) return null;

  const dbWrite = await getDbWrite();
  const now = new Date().toISOString();
  // The gate below compares the row's used_at to the marker THIS transaction
  // wrote, so the marker has to be unique per request. A bare millisecond
  // timestamp is not: two consumers inside the same millisecond both match,
  // and the loser — which claimed 0 rows, returns null, and tells the user
  // "invalid or expired" — would still overwrite the winner's password. The
  // random suffix removes that; only the claim gate reads this column.
  const claimMarker = `${now}#${randomBytes(6).toString("hex")}`;
  // Derive before the claim so the batch's second statement can reference the
  // result; the old code derived synchronously inside the parameter list. A
  // failed derivation throws rather than returning null — see the docstring.
  const passwordHash = await hashPassword(newPassword);
  if (!passwordHash) throw new Error(DERIVATION_BUSY_ERROR);
  // Claim and write together. A 0-row UPDATE is NOT an error, so "claim then
  // write" alone would let a concurrent consumer still set the password; the
  // password write is therefore gated on the claim with an EXISTS subquery
  // inside the same statement — a lost claim makes it match 0 rows too. The
  // self-hosted rqlite adapter runs this batch in one transaction
  // (`?transaction=true`); the hosted D1 REST batch is not documented as atomic
  // (see lib/d1.ts), so a partial failure can leave the token claimed but the
  // password unchanged. That is recoverable — the user requests a fresh reset
  // token — and does not bypass the claim gate, which is what prevents a lost
  // concurrent claimant from writing.
  //
  // The gate matches used_at = ? (the timestamp THIS transaction writes), not
  // a mere EXISTS: a concurrent loser's claim hits 0 rows but its EXISTS would
  // still see the winner's used_at, letting the loser overwrite the winner's
  // password while reporting failure. Binding the gate to our own `now` closes
  // that replay: only the transaction that performed the claim can pass.
  const claim = await dbWrite.batch([
    {
      sql: "UPDATE password_resets SET used_at = ? WHERE token = ? AND used_at IS NULL",
      params: [claimMarker, token],
    },
    {
      // api_key is revoked with the password: it is a long-lived Bearer
      // credential that no other code path rotates, so leaving it valid would
      // let a stolen CLI key survive the very reset meant to lock the
      // attacker out (verified review 2026-10-21). The CLI must re-login.
      sql: `UPDATE users SET password_hash = ?, api_key = NULL, updated_at = datetime('now')
            WHERE id = ? AND EXISTS (
              SELECT 1 FROM password_resets
              WHERE token = ? AND used_at = ?
            )`,
      params: [passwordHash, row.user_id, token, claimMarker],
    },
    {
      // One-time CLI login codes stay valid for five minutes, and the verify
      // route mints a fresh API key whenever the user has none — which is
      // exactly the state this reset just created. Without this statement a
      // code stolen before the reset would revive the credential the reset
      // was meant to kill. Unused codes only: consumed ones are already spent.
      sql: "UPDATE auth_codes SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL",
      params: [row.user_id],
    },
  ]);
  const claimChanges = claim[0]?.meta?.changes ?? 0;
  if (claimChanges === 0) return null;

  return { userId: row.user_id };
}

/**
 * Short version tag of a user's current password hash, embedded in the JWT so
 * a password change invalidates existing sessions (spec §4.4). Empty string
 * for a user with no password (OAuth-only) — those sessions are not
 * invalidated by a reset they never had.
 */
export async function passwordVersion(userId: string): Promise<string> {
  const { results } = await getD1Client().query<{ password_hash: string | null }>(
    "SELECT password_hash FROM users WHERE id = ?",
    [userId]
  );
  const hash = results[0]?.password_hash;
  return hash ? hash.slice(-8) : "";
}

/**
 * Create the very first user as an administrator.
 *
 * Solves the "no users => no invite codes => no users" deadlock: the first
 * person to hit /setup becomes the admin, and every later registration needs
 * an admin-issued invite.
 *
 * Concurrency-safe on every adapter: the hosted D1 REST batch is not
 * documented as atomic (see lib/d1.ts), so no guard here relies on a rollback.
 * The "users is empty" read is only a fast path; both statements in the batch
 * decide on their own — the admin row is inserted only while no user exists,
 * and the setup claim only while that admin row does. Two simultaneous /setup
 * requests therefore cannot both create an admin, whichever statement order
 * the runtime uses.
 */
export async function bootstrapAdmin(input: {
  email: string;
  name: string | null;
  password: string;
}): Promise<{ userId: string }> {
  const { email, name, password } = input;
  const dbWrite = await getDbWrite();

  // getDbWrite().execute() only returns meta (changes), not rows, so the count
  // read goes through the D1 client directly.
  const { results } = await getD1Client().query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM users"
  );
  if ((results[0]?.n ?? 0) > 0) {
    throw new Error("Instance is already set up");
  }

  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  if (!passwordHash) throw new Error(DERIVATION_BUSY_ERROR);
  // The "users is empty" read above is only a fast path: two racing callers
  // both see it. On the self-hosted adapter the batch is one transaction, so
  // the loser's `instance_setup` collision rolls its `users` row back — but the
  // hosted D1 REST batch is not documented as atomic (lib/d1.ts), and there the
  // loser's `users` insert would commit before the collision, minting a second
  // admin no invite authorized. Both statements therefore decide on their own,
  // like the invite claim does: the admin row is inserted only while no user
  // exists, and the setup claim only while that admin row does. A lost race
  // writes nothing in either order; the winner is whoever the claim names.
  const applied = await dbWrite.batch([
    {
      sql: `INSERT INTO users (id, email, name, password_hash, is_admin, is_public, created_at, updated_at)
            SELECT ?, ?, ?, ?, 1, 1, datetime('now'), datetime('now')
            WHERE NOT EXISTS (SELECT 1 FROM users)`,
      params: [userId, email, name ?? null, passwordHash],
    },
    {
      sql: `INSERT INTO instance_setup (id, admin_user_id, completed_at)
            SELECT 1, ?, datetime('now')
            WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)`,
      params: [userId, userId],
    },
  ]);
  const changes = (applied ?? []).map((r) => r?.meta?.changes ?? 0);
  if (changes.length === 2 && changes[0] === 0) {
    throw new Error("Instance is already set up");
  }

  return { userId };
}


