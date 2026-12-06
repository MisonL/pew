/**
 * Sessions domain RPC handlers for worker-read.
 *
 * Handles session-related read queries.
 */

import type { D1Database } from "@cloudflare/workers-types";
import { isInvertedWindow, isValidOptionalFilter, normalizeWindowDate, normalizeWindowDateUpper } from "./filters";
import { clampedLimit, clampedOffset } from "./pagination";

/** A userId is bound straight into SQL: it must be a string, not just truthy. */
export function isValidUserId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Optional window filters: absent is fine, but a present value must be a
 * date string — a number would bind against the TEXT column and match
 * nothing, silently emptying the window. Returns the bound in the canonical
 * form the SQL compares against, `undefined` when absent, or `null` when the
 * caller sent something that is not a window at all.
 */
function optionalWindow(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  return normalizeWindowDate(value);
}

/** optionalWindow for the upper bound: a bare day covers through its end. */
function optionalWindowUpper(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  return normalizeWindowDateUpper(value);
}

/** An inverted optional window is the caller's date error, not an empty set. */
function invertedWindowGuard(fromDate: string | undefined, toDate: string | undefined): Response | null {
  if (fromDate !== undefined && toDate !== undefined && isInvertedWindow(fromDate, toDate)) {
    return Response.json({ error: "fromDate must not be after toDate" }, { status: 400 });
  }
  return null;
}

/** Upper bound for an explicit `sessions.getRecords` limit. */
const GET_SESSION_RECORDS_MAX_LIMIT = 5000;

// ---------------------------------------------------------------------------
// Response Types
// ---------------------------------------------------------------------------

interface SessionRow {
  id: string;
  user_id: string;
  source: string;
  session_key: string;
  started_at: string;
  last_message_at: string;
  duration_seconds: number;
  total_messages: number;
  kind: string | null;
}

interface SessionStatsRow {
  total_sessions: number;
  total_duration_seconds: number;
  avg_duration_seconds: number;
  avg_messages: number;
}

/** Session record for /api/sessions */
interface SessionRecordRow {
  session_key: string;
  source: string;
  kind: string;
  started_at: string;
  last_message_at: string;
  duration_seconds: number;
  user_messages: number;
  assistant_messages: number;
  total_messages: number;
  project_ref: string | null;
  model: string | null;
}

// ---------------------------------------------------------------------------
// RPC Request Types
// ---------------------------------------------------------------------------

export interface ListSessionsRequest {
  method: "sessions.list";
  userId: string;
  source?: string;
  fromDate?: string;
  toDate?: string;
  limit?: number;
  offset?: number;
}

export interface GetSessionStatsRequest {
  method: "sessions.getStats";
  userId: string;
  fromDate?: string;
  toDate?: string;
}

export interface CountSessionsRequest {
  method: "sessions.count";
  userId: string;
  source?: string;
  fromDate?: string;
  toDate?: string;
}

export interface GetSessionRecordsRequest {
  method: "sessions.getRecords";
  userId: string;
  fromDate: string;
  toDate: string;
  source?: string;
  kind?: string;
  /**
   * Row cap. The dashboard asks for 1000 to summarise a whole month, so an
   * omitted limit means "all rows in the window" rather than a small default —
   * silently truncating would make the summary disagree with the list.
   */
  limit?: number;
}

export type SessionsRpcRequest =
  | ListSessionsRequest
  | GetSessionStatsRequest
  | CountSessionsRequest
  | GetSessionRecordsRequest;

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleListSessions(
  req: ListSessionsRequest,
  db: D1Database
): Promise<Response> {
  const fromDate = optionalWindow(req.fromDate);
  const toDate = optionalWindowUpper(req.toDate);
  if (!isValidUserId(req.userId) || !isValidOptionalFilter(req.source)) {
    return Response.json({ error: "userId is required" }, { status: 400 });
  }
  if (fromDate === null || toDate === null) {
    return Response.json({ error: "fromDate and toDate must be valid dates" }, { status: 400 });
  }
  const inverted = invertedWindowGuard(fromDate, toDate);
  if (inverted) return inverted;

  // clampedLimit truncates and lower-clamps: SQLite reads a negative LIMIT as
  // "no limit" and rejects a fractional one with "datatype mismatch".
  const limit = clampedLimit(req.limit, 50, 250);
  const offset = clampedOffset(req.offset);

  const conditions = ["user_id = ?"];
  const params: unknown[] = [req.userId];

  if (req.source) {
    conditions.push("source = ?");
    params.push(req.source);
  }

  if (fromDate !== undefined) {
    conditions.push("started_at >= ?");
    params.push(fromDate);
  }

  if (toDate !== undefined) {
    conditions.push("started_at < ?");
    params.push(toDate);
  }

  // started_at is second-precision and not unique; the id tiebreaker keeps
  // OFFSET pagination from repeating or skipping rows across pages.
  const sql = `SELECT id, user_id, source, session_key, started_at, last_message_at,
                      duration_seconds, total_messages, kind
               FROM session_records
               WHERE ${conditions.join(" AND ")}
               ORDER BY started_at DESC, id DESC
               LIMIT ? OFFSET ?`;

  params.push(limit, offset);

  const results = await db.prepare(sql).bind(...params).all<SessionRow>();

  return Response.json({ result: results.results });
}

async function handleGetSessionStats(
  req: GetSessionStatsRequest,
  db: D1Database
): Promise<Response> {
  const fromDate = optionalWindow(req.fromDate);
  const toDate = optionalWindowUpper(req.toDate);
  if (!isValidUserId(req.userId)) {
    return Response.json({ error: "userId is required" }, { status: 400 });
  }
  if (fromDate === null || toDate === null) {
    return Response.json({ error: "fromDate and toDate must be valid dates" }, { status: 400 });
  }
  const inverted = invertedWindowGuard(fromDate, toDate);
  if (inverted) return inverted;

  const conditions = ["user_id = ?"];
  const params: unknown[] = [req.userId];

  if (fromDate !== undefined) {
    conditions.push("started_at >= ?");
    params.push(fromDate);
  }

  if (toDate !== undefined) {
    conditions.push("started_at < ?");
    params.push(toDate);
  }

  const sql = `SELECT
                COUNT(*) AS total_sessions,
                COALESCE(SUM(duration_seconds), 0) AS total_duration_seconds,
                COALESCE(AVG(duration_seconds), 0) AS avg_duration_seconds,
                COALESCE(AVG(total_messages), 0) AS avg_messages
               FROM session_records
               WHERE ${conditions.join(" AND ")}`;

  const result = await db.prepare(sql).bind(...params).first<SessionStatsRow>();

  return Response.json({ result: result });
}

async function handleCountSessions(
  req: CountSessionsRequest,
  db: D1Database
): Promise<Response> {
  const fromDate = optionalWindow(req.fromDate);
  const toDate = optionalWindowUpper(req.toDate);
  if (!isValidUserId(req.userId) || !isValidOptionalFilter(req.source)) {
    return Response.json({ error: "userId is required" }, { status: 400 });
  }
  if (fromDate === null || toDate === null) {
    return Response.json({ error: "fromDate and toDate must be valid dates" }, { status: 400 });
  }
  const inverted = invertedWindowGuard(fromDate, toDate);
  if (inverted) return inverted;

  const conditions = ["user_id = ?"];
  const params: unknown[] = [req.userId];

  if (req.source) {
    conditions.push("source = ?");
    params.push(req.source);
  }

  if (fromDate !== undefined) {
    conditions.push("started_at >= ?");
    params.push(fromDate);
  }

  if (toDate !== undefined) {
    conditions.push("started_at < ?");
    params.push(toDate);
  }

  const sql = `SELECT COUNT(*) AS count FROM session_records WHERE ${conditions.join(" AND ")}`;

  const result = await db.prepare(sql).bind(...params).first<{ count: number }>();

  return Response.json({ result: result?.count ?? 0 });
}

async function handleGetSessionRecords(
  req: GetSessionRecordsRequest,
  db: D1Database
): Promise<Response> {
  const fromDate = normalizeWindowDate(req.fromDate);
  const toDate = normalizeWindowDateUpper(req.toDate);
  if (!isValidUserId(req.userId) || fromDate === null || toDate === null ||
      !isValidOptionalFilter(req.source) || !isValidOptionalFilter(req.kind)) {
    return Response.json(
      { error: "userId, fromDate, and toDate are required" },
      { status: 400 }
    );
  }

  if (isInvertedWindow(fromDate, toDate)) {
    return Response.json(
      { error: "fromDate must not be after toDate" },
      { status: 400 }
    );
  }

  const conditions = [
    "sr.user_id = ?",
    "sr.started_at >= ?",
    "sr.started_at < ?",
  ];
  const params: unknown[] = [
    req.userId,
    fromDate,
    toDate,
  ];

  if (req.source) {
    conditions.push("sr.source = ?");
    params.push(req.source);
  }

  if (req.kind) {
    conditions.push("sr.kind = ?");
    params.push(req.kind);
  }

  // Omitting the limit keeps the previous "everything in the window" behavior
  // the dashboard depends on for whole-month summaries. Anything supplied is
  // clamped: SQLite reads a negative LIMIT as "no limit", so the old `> 0`
  // guard turned a request for fewer rows into an unbounded response.
  // A non-numeric value becomes 0 (no rows) rather than a NaN bound, which
  // SQLite rejects with "datatype mismatch".
  const limit = req.limit === undefined
    ? undefined
    : clampedLimit(req.limit, 0, GET_SESSION_RECORDS_MAX_LIMIT);

  const sql = `
    SELECT
      sr.session_key,
      sr.source,
      sr.kind,
      sr.started_at,
      sr.last_message_at,
      sr.duration_seconds,
      sr.user_messages,
      sr.assistant_messages,
      sr.total_messages,
      sr.project_ref,
      sr.model
    FROM session_records sr
    WHERE ${conditions.join(" AND ")}
    ORDER BY sr.started_at DESC, sr.id DESC${limit === undefined ? "" : "\n    LIMIT ?"}
  `;

  const results = await db.prepare(sql).bind(...params, ...(limit === undefined ? [] : [limit])).all<SessionRecordRow>();

  return Response.json({ result: results.results });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function handleSessionsRpc(
  request: SessionsRpcRequest,
  db: D1Database
): Promise<Response> {
  switch (request.method) {
    case "sessions.list":
      return handleListSessions(request, db);
    case "sessions.getStats":
      return handleGetSessionStats(request, db);
    case "sessions.count":
      return handleCountSessions(request, db);
    case "sessions.getRecords":
      return handleGetSessionRecords(request, db);
    default:
      return Response.json(
        { error: `Unknown sessions method: ${(request as { method: string }).method}` },
        { status: 400 }
      );
  }
}
