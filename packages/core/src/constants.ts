/**
 * Runtime constants derived from core type definitions.
 *
 * These are the single source of truth — route handlers, workers,
 * and CLI validators should import from here instead of maintaining
 * their own copies.
 */

import type { SessionKind, Source } from "./types.js";

// ---------------------------------------------------------------------------
// Source & session kind enums (runtime values matching the type unions)
// ---------------------------------------------------------------------------

/** All supported AI coding tools (runtime array for iteration) */
export const SOURCES: readonly Source[] = Object.freeze([
  "antigravity",
  "claude-code",
  "codex",
  "copilot-cli",
  "grok",
  "hermes",
  "opencode",
  "openclaw",
  "pi",
  "workbuddy",
] as const);

export const RETIRED_SOURCES: readonly Source[] = Object.freeze([
  "gemini-cli", "kosmos", "omp", "pmstudio", "vscode-copilot", "zcode",
]);

/** Historical identities remain readable after collection stops. */
export const VALID_SOURCES: ReadonlySet<string> = new Set<string>([...SOURCES, ...RETIRED_SOURCES]);

/** All session kinds (runtime array) */
export const SESSION_KINDS: readonly SessionKind[] = Object.freeze([
  "human",
  "automated",
] as const);

/** Set form for O(1) membership checks */
export const VALID_SESSION_KINDS: ReadonlySet<string> = new Set<string>(SESSION_KINDS);

// ---------------------------------------------------------------------------
// Ingest limits
// ---------------------------------------------------------------------------

/** Maximum records per ingest API request */
export const MAX_INGEST_BATCH_SIZE = 50;
export const MAX_ACCOUNTING_BATCH_SIZE = 25;
export const MAX_INGEST_BODY_BYTES = 1024 * 1024;
export const MAX_ACCOUNTING_BODY_BYTES = 24 * 1024 * 1024;

/**
 * Body cap for the unauthenticated auth routes (register, reset-password,
 * invite verification, CLI code verification). These bodies are a handful of
 * short strings; 16 KiB is generous for all of them and stops an anonymous
 * caller from making the single web process buffer arbitrary payloads.
 */
export const MAX_AUTH_BODY_BYTES = 16 * 1024;

/**
 * Body cap for the authenticated JSON write routes (settings, devices, teams,
 * season registration, account deletion, admin). Same reasoning as
 * MAX_AUTH_BODY_BYTES: every one of these bodies is a handful of short fields,
 * and an unbounded `request.json()` lets any signed-in caller (or a leaked
 * Bearer key) make the single web process buffer an arbitrary payload.
 */
export const MAX_JSON_BODY_BYTES = 16 * 1024;

/** Maximum string field length (model names, session keys, etc.) */
export const MAX_STRING_LENGTH = 1024;

// D1's 10 GiB ceiling and >16-byte collected rows bound nonduplicating scans:
// (10 GiB / 16) * (4 * 1e9) < 2^63. This is an int64 storage argument only,
// for newly validated rows, not a guarantee for historical data or arbitrary joins.
// Read responses separately reject counts outside JS's safe integer range.
export const MAX_RECORD_TOKENS = 1_000_000_000;
export const MAX_RECORD_MESSAGES = 100_000_000;
export const MAX_SESSION_DURATION_SECONDS = 315_576_000;

// ---------------------------------------------------------------------------
// Version gate
// ---------------------------------------------------------------------------

/**
 * Minimum CLI version allowed to upload data.
 *
 * The server rejects uploads from versions below this threshold with
 * an actionable upgrade message.
 */
export const MIN_CLIENT_VERSION = "3.0.0";

/**
 * Body of a worker-read 500 for a database that predates the migration.
 *
 * The worker must not echo raw SQL errors, but callers need to tell "schema is
 * old" apart from "the read failed". Per-database so re-exports cannot collide.
 */
export const MISSING_TABLE_MARKER = "database schema is out of date";

/**
 * `lastSyncedAt` of a run that published nothing and cannot know the last
 * publication (e.g. an unreadable meta). The zero instant is what every other
 * "never synced" report uses, so the UI shows it as such instead of "now".
 */
export const NEVER_SYNCED_AT = "1970-01-01T00:00:00.000Z";
