/**
 * Usage domain RPC handlers for worker-read.
 *
 * Handles all usage-related read queries with typed interfaces.
 */

import type { D1Database, D1Result } from "@cloudflare/workers-types";
import { displayCounters, type AccountedCounts } from "@pew/core";
import { ACCOUNTED_USAGE_SQL } from "./accounting";
import { isInvertedWindow, isValidGranularity, isValidOptionalFilter, normalizeWindowDate, normalizeWindowDateUpper } from "./filters";
import { isValidUserId } from "./sessions";
import { mergeUsageRows } from "./usage-aggregation";

/**
 * Replace the annotation with the counters a display-side caller derives from
 * it. The annotations are ~99.9% of a large response (measured: 140 MB of a
 * by-device timeline against a few KB of counters) and the callers that ask
 * for this shape drop them immediately after projecting.
 */
function projectCounters<T extends AccountedCounts>(row: T): Omit<T, "accounting"> {
  const { accounting: _annotations, ...rest } = row;
  return { ...rest, ...displayCounters(row) };
}

// ---------------------------------------------------------------------------
// Response Types
// ---------------------------------------------------------------------------

interface UsageRow {
  accounting_json?: string;
  source: string;
  model: string;
  hour_start: string;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
  evidence_tokens?: number;
  approximate_tokens?: number;
}

interface DeviceSummaryRow {
  accounting_json?: string;
  device_id: string;
  alias: string | null;
  first_seen: string;
  last_seen: string;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  reasoning_output_tokens: number;
  sources: string;
  models: string;
}

interface CostDetailRow {
  accounting_json?: string;
  device_id: string;
  source: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  reasoning_output_tokens: number;
}

interface TimelineRow {
  accounting_json?: string;
  date: string;
  device_id: string;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  reasoning_output_tokens: number;
}

interface HourlyProfileRow {
  hour: number;
  is_weekend: number;
  total_tokens: number;
}

interface SessionUsageSummaryRow {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
}

interface SessionUsageSlotRow {
  day_of_week: number;
  hour: number;
  is_half: number;
  hour_start: string;
  total_tokens: number;
}

// ---------------------------------------------------------------------------

export interface GetUsageRequest {
  includeReportedCosts?: boolean;
  /**
   * Default true. `false` drops the per-row annotations from the response but
   * keeps the display split: the read Worker projects each merged row through
   * displayCounters() and returns the result as `display`. The details still
   * have to be read, because the projection is defined over them.
   */
  includeAccounting?: boolean;
  /**
   * Return counters already projected through displayCounters() and no
   * annotations. Overwrites the counter fields in place rather than adding a
   * `display` object, for callers that want the row shape unchanged.
   */
  projectAccounting?: boolean;
  method: "usage.get";
  userId: string;
  fromDate: string;
  toDate: string;
  source?: string;
  deviceId?: string;
  granularity?: "half-hour" | "day";
  tzOffset?: number;
}

/**
 * The counters-only aggregate behind `/api/usage?summaryOnly=1`: pages that
 * render a handful of totals were downloading the whole per-bucket record set
 * (annotations included) to reduce it to five numbers.
 */
export interface GetUsageTotalsRequest {
  method: "usage.getTotals";
  userId: string;
  fromDate: string;
  toDate: string;
  source?: string;
  deviceId?: string;
}

export interface UsageTotals {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
  evidence_tokens: number;
  approximate_tokens: number;
}

export interface GetDeviceUsageBundleRequest {
  method: "usage.getDeviceUsageBundle";
  userId: string;
  fromDate: string;
  toDate: string;
  granularity?: "half-hour" | "day";
  tzOffset?: number;
  /** See GetUsageRequest.projectAccounting. */
  projectAccounting?: boolean;
}

export interface GetHourlyProfileRequest {
  method: "usage.getHourlyProfile";
  userId: string;
  fromDate: string;
  toDate: string;
  source?: string;
  deviceId?: string;
  tzOffset?: number;
}

export interface GetSessionUsageProfileRequest {
  method: "usage.getSessionUsageProfile";
  userId: string;
  fromDate: string;
  toDate: string;
  tzOffset?: number;
}

export type UsageRpcRequest =
  | GetUsageRequest
  | GetUsageTotalsRequest
  | GetDeviceUsageBundleRequest
  | GetHourlyProfileRequest
  | GetSessionUsageProfileRequest;

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleGetUsage(
  req: GetUsageRequest,
  db: D1Database
): Promise<Response> {
  // Reject non-string/structurally invalid bounds before they reach a D1
  // bind (a number compares as a different SQLite type and silently empties
  // the filter), then canonicalize a bare day to the instant SQL compares.
  const fromDate = normalizeWindowDate(req.fromDate);
  const toDate = normalizeWindowDateUpper(req.toDate);
  if (!isValidUserId(req.userId) || fromDate === null || toDate === null ||
      !isValidOptionalFilter(req.source) ||
      !isValidOptionalFilter(req.deviceId)) {
    return Response.json(
      { error: "userId, fromDate, and toDate are required; filters must be strings" },
      { status: 400 }
    );
  }

  if (isInvertedWindow(fromDate, toDate)) {
    return Response.json(
      { error: "fromDate must not be after toDate" },
      { status: 400 }
    );
  }

  if (req.granularity !== undefined && !isValidGranularity(req.granularity)) {
    return Response.json(
      { error: "granularity must be day or half-hour" },
      { status: 400 }
    );
  }

  const granularity = req.granularity ?? "half-hour";
  const rawTz = req.tzOffset ?? 0;
  const tzOffset =
    Number.isInteger(rawTz) && Math.abs(rawTz) <= 840 ? rawTz : 0;

  let timeColumn: string;
  let groupBy: string;
  const prependParams: unknown[] = [];

  if (granularity === "day") {
    if (tzOffset !== 0) {
      const offsetStr = String(-tzOffset);
      // Note: GROUP BY doesn't support parameterized ?, so we inline the offset
      // The offset is validated (integer, abs <= 840) so this is safe
      timeColumn =
        "date(datetime(hour_start, ? || ' minutes')) AS hour_start";
      groupBy =
        `date(datetime(hour_start, '${offsetStr} minutes')), source, model`;
      prependParams.push(offsetStr);
    } else {
      timeColumn = "date(hour_start) AS hour_start";
      groupBy = "date(hour_start), source, model";
    }
  } else {
    timeColumn = "hour_start";
    groupBy = "hour_start, source, model";
  }

  const conditions: string[] = [];
  const params: unknown[] = [req.userId, fromDate, toDate];

  if (req.source) {
    conditions.push("source = ?");
    params.push(req.source);
  }

  if (req.deviceId) {
    conditions.push("device_id = ?");
    params.push(req.deviceId);
  }

  // A single accounted shape. The details join is always paid because the
  // display projection is defined over the annotations: `includeAccounting:
  // false` only changes what leaves the Worker (merged rows with a precomputed
  // `display` object, no raw evidence), not what is read.
  const sql = `
    SELECT
      source,
      model,
      ${timeColumn},
      SUM(input_tokens) AS input_tokens,
      SUM(cached_input_tokens) AS cached_input_tokens,
      SUM(output_tokens) AS output_tokens,
      SUM(reasoning_output_tokens) AS reasoning_output_tokens,
      SUM(total_tokens) AS total_tokens,
      SUM(evidence_tokens) AS evidence_tokens,
      SUM(approximate_tokens) AS approximate_tokens,
      accounting_json, COUNT(*) AS accounting_count
    FROM (${ACCOUNTED_USAGE_SQL})
    ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
    GROUP BY ${groupBy}, accounting_json
    ORDER BY hour_start ASC, source, model, accounting_json
  `;

  const stmt = db.prepare(sql);
  const results = await stmt
    .bind(...prependParams, ...params)
    .all<UsageRow>();

  const rows = mergeUsageRows(
    results.results,
    ["hour_start", "source", "model"],
    req.includeReportedCosts === true,
    req.includeAccounting === false ? "display-only" : "compact",
  );
  rows.sort(
    (a, b) =>
      a.hour_start.localeCompare(b.hour_start) ||
      a.source.localeCompare(b.source) ||
      a.model.localeCompare(b.model),
  );
  return Response.json({ result: req.projectAccounting ? rows.map(projectCounters) : rows });
}

async function handleGetUsageTotals(
  req: GetUsageTotalsRequest,
  db: D1Database
): Promise<Response> {
  // Reject non-string/structurally invalid bounds before they reach a D1
  // bind (a number compares as a different SQLite type and silently empties
  // the filter), then canonicalize a bare day to the instant SQL compares.
  const fromDate = normalizeWindowDate(req.fromDate);
  const toDate = normalizeWindowDateUpper(req.toDate);
  if (!isValidUserId(req.userId) || fromDate === null || toDate === null ||
      !isValidOptionalFilter(req.source) ||
      !isValidOptionalFilter(req.deviceId)) {
    return Response.json(
      { error: "userId, fromDate, and toDate are required; filters must be strings" },
      { status: 400 }
    );
  }

  if (isInvertedWindow(fromDate, toDate)) {
    return Response.json(
      { error: "fromDate must not be after toDate" },
      { status: 400 }
    );
  }

  const conditions: string[] = [];
  const params: unknown[] = [req.userId, fromDate, toDate];

  if (req.source) {
    conditions.push("source = ?");
    params.push(req.source);
  }

  if (req.deviceId) {
    conditions.push("device_id = ?");
    params.push(req.deviceId);
  }

  // Same filter the record query applies, so a totals-only caller sees the
  // counters it would have summed itself.
  const sql = `
    SELECT
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(reasoning_output_tokens), 0) AS reasoning_output_tokens,
      COALESCE(SUM(total_tokens), 0) AS total_tokens,
      COALESCE(SUM(evidence_tokens), 0) AS evidence_tokens,
      COALESCE(SUM(approximate_tokens), 0) AS approximate_tokens
    FROM usage_bases
    WHERE user_id = ? AND hour_start >= ? AND hour_start < ?
      AND (event_id = '' OR total_tokens > 0)
      ${conditions.length ? `AND ${conditions.join(" AND ")}` : ""}
  `;

  const row = await db.prepare(sql).bind(...params).first<UsageTotals>();
  return Response.json({
    result: row ?? { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0,
      total_tokens: 0, evidence_tokens: 0, approximate_tokens: 0 },
  });
}

async function handleGetDeviceUsageBundle(
  req: GetDeviceUsageBundleRequest,
  db: D1Database
): Promise<Response> {
  // Reject non-string/structurally invalid bounds before they reach a D1
  // bind (a number compares as a different SQLite type and silently empties
  // the filter), then canonicalize a bare day to the instant SQL compares.
  const fromDate = normalizeWindowDate(req.fromDate);
  const toDate = normalizeWindowDateUpper(req.toDate);
  if (!isValidUserId(req.userId) || fromDate === null || toDate === null) {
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

  if (req.granularity !== undefined && !isValidGranularity(req.granularity)) {
    return Response.json(
      { error: "granularity must be day or half-hour" },
      { status: 400 }
    );
  }

  const granularity = req.granularity ?? "day";
  const rawTz = req.tzOffset ?? 0;
  const tzOffset =
    Number.isInteger(rawTz) && Math.abs(rawTz) <= 840 ? rawTz : 0;

  let dateExpr: string;
  let groupBy: string;
  const tzParams: unknown[] = [];

  if (granularity === "day") {
    if (tzOffset !== 0) {
      const offsetStr = String(-tzOffset);
      // Note: GROUP BY doesn't support parameterized ?, so we inline the offset
      // The offset is validated (integer, abs <= 840) so this is safe
      dateExpr = "date(datetime(ur.hour_start, ? || ' minutes'))";
      groupBy = `date(datetime(ur.hour_start, '${offsetStr} minutes')), ur.device_id`;
      tzParams.push(offsetStr);
    } else {
      dateExpr = "date(ur.hour_start)";
      groupBy = "date(ur.hour_start), ur.device_id";
    }
  } else {
    dateExpr = "ur.hour_start";
    groupBy = "ur.hour_start, ur.device_id";
  }

  const summaryStmt = db
    .prepare(
      `SELECT
        ur.device_id,
        da.alias,
        -- Epoch-first: pre-canonicalization rows may carry a non-UTC offset
        -- (live.ts already orders by julianday for the same reason), and a
        -- text MIN/MAX would call '...+08:00' later than a newer UTC hour.
        strftime('%Y-%m-%dT%H:%M:%fZ', MIN(julianday(ur.hour_start))) AS first_seen,
        strftime('%Y-%m-%dT%H:%M:%fZ', MAX(julianday(ur.hour_start))) AS last_seen,
        SUM(ur.total_tokens) AS total_tokens,
        SUM(ur.input_tokens) AS input_tokens,
        SUM(ur.output_tokens) AS output_tokens,
        SUM(ur.cached_input_tokens) AS cached_input_tokens,
        SUM(ur.reasoning_output_tokens) AS reasoning_output_tokens,
        ur.accounting_json, COUNT(*) AS accounting_count,
        GROUP_CONCAT(DISTINCT ur.source) AS sources,
        GROUP_CONCAT(DISTINCT ur.model) AS models
      FROM (${ACCOUNTED_USAGE_SQL}) ur
      LEFT JOIN device_aliases da
        ON da.user_id = ur.user_id AND da.device_id = ur.device_id
      GROUP BY ur.device_id, ur.accounting_json`,
    )
    .bind(req.userId, fromDate, toDate);

  const costDetailsStmt = db
    .prepare(
      `SELECT
        ur.device_id,
        ur.source,
        ur.model,
        SUM(ur.input_tokens) AS input_tokens,
        SUM(ur.output_tokens) AS output_tokens,
        SUM(ur.cached_input_tokens) AS cached_input_tokens,
        SUM(ur.reasoning_output_tokens) AS reasoning_output_tokens,
        ur.accounting_json, COUNT(*) AS accounting_count
      FROM (${ACCOUNTED_USAGE_SQL}) ur
      GROUP BY ur.device_id, ur.source, ur.model, ur.accounting_json`,
    )
    .bind(req.userId, fromDate, toDate);

  const timelineStmt = db
    .prepare(
      `SELECT
        ${dateExpr} AS date,
        ur.device_id,
        SUM(ur.total_tokens) AS total_tokens,
        SUM(ur.input_tokens) AS input_tokens,
        SUM(ur.output_tokens) AS output_tokens,
        SUM(ur.cached_input_tokens) AS cached_input_tokens,
        SUM(ur.reasoning_output_tokens) AS reasoning_output_tokens,
        ur.accounting_json, COUNT(*) AS accounting_count
      FROM (${ACCOUNTED_USAGE_SQL}) ur
      GROUP BY ${groupBy}, ur.accounting_json`,
    )
    .bind(...tzParams, req.userId, fromDate, toDate);

  const [summaryRes, costDetailsRes, timelineRes] = (await db.batch([
    summaryStmt,
    costDetailsStmt,
    timelineStmt,
  ])) as [D1Result<DeviceSummaryRow>, D1Result<CostDetailRow>, D1Result<TimelineRow>];

  const summary = mergeUsageRows(summaryRes.results, ["device_id"], false, "display-only").sort(
    (a, b) => b.total_tokens - a.total_tokens || a.device_id.localeCompare(b.device_id),
  );
  const costDetails = mergeUsageRows(costDetailsRes.results, ["device_id", "source", "model"]);
  const timeline = mergeUsageRows(
    timelineRes.results,
    ["date", "device_id"],
    false,
    "display-only",
  ).sort(
    (a, b) => Date.parse(a.date) - Date.parse(b.date) || a.device_id.localeCompare(b.device_id),
  );

  return Response.json({
    result: {
      summary: req.projectAccounting ? summary.map(projectCounters) : summary,
      costDetails,
      timeline: req.projectAccounting ? timeline.map(projectCounters) : timeline,
    },
  });
}

async function handleGetHourlyProfile(
  req: GetHourlyProfileRequest,
  db: D1Database,
): Promise<Response> {
  if (!req.userId || !req.fromDate || !req.toDate) {
    return Response.json({ error: "userId, fromDate, and toDate are required" }, { status: 400 });
  }

  const rawTz = req.tzOffset ?? 0;
  const tzOffset = Number.isFinite(rawTz) && Math.abs(rawTz) <= 840 ? Math.trunc(rawTz) : 0;
  const shifted = tzOffset !== 0 ? `datetime(hour_start, '${-tzOffset} minutes')` : "hour_start";

  const conditions = [
    "user_id = ?",
    "hour_start >= ?",
    "hour_start < ?",
    "(event_id = '' OR total_tokens > 0)",
  ];
  const params: unknown[] = [req.userId, req.fromDate, req.toDate];

  if (req.source) {
    conditions.push("source = ?");
    params.push(req.source);
  }

  if (req.deviceId) {
    conditions.push("device_id = ?");
    params.push(req.deviceId);
  }

  const sql = `
    SELECT
      CAST(strftime('%H', ${shifted}) AS INTEGER) AS hour,
      CASE WHEN strftime('%w', ${shifted}) IN ('0', '6') THEN 1 ELSE 0 END AS is_weekend,
      SUM(total_tokens) AS total_tokens
    FROM usage_bases
    WHERE ${conditions.join(" AND ")}
    GROUP BY hour, is_weekend
    ORDER BY hour ASC, is_weekend ASC
  `;

  const results = await db
    .prepare(sql)
    .bind(...params)
    .all<HourlyProfileRow>();

  return Response.json({ result: results.results });
}

async function handleGetSessionUsageProfile(
  req: GetSessionUsageProfileRequest,
  db: D1Database,
): Promise<Response> {
  if (!req.userId || !req.fromDate || !req.toDate) {
    return Response.json({ error: "userId, fromDate, and toDate are required" }, { status: 400 });
  }

  const rawTz = req.tzOffset ?? 0;
  const tzOffset = Number.isFinite(rawTz) && Math.abs(rawTz) <= 840 ? Math.trunc(rawTz) : 0;
  const shifted = tzOffset !== 0 ? `datetime(hour_start, '${-tzOffset} minutes')` : "hour_start";

  const summaryStmt = db
    .prepare(
      `SELECT
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(reasoning_output_tokens), 0) AS reasoning_output_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens
      FROM usage_bases
      WHERE user_id = ? AND hour_start >= ? AND hour_start < ?
        AND (event_id = '' OR total_tokens > 0)`,
    )
    .bind(req.userId, req.fromDate, req.toDate);

  const slotsStmt = db
    .prepare(
      `SELECT
        CAST(strftime('%w', ${shifted}) AS INTEGER) AS day_of_week,
        CAST(strftime('%H', ${shifted}) AS INTEGER) AS hour,
        CASE WHEN CAST(strftime('%M', ${shifted}) AS INTEGER) >= 30 THEN 1 ELSE 0 END AS is_half,
        MIN(hour_start) AS hour_start,
        SUM(total_tokens) AS total_tokens
      FROM usage_bases
      WHERE user_id = ? AND hour_start >= ? AND hour_start < ?
        AND (event_id = '' OR total_tokens > 0)
      GROUP BY day_of_week, hour, is_half
      ORDER BY day_of_week ASC, hour ASC, is_half ASC`,
    )
    .bind(req.userId, req.fromDate, req.toDate);

  const [summaryRes, slotsRes] = (await db.batch([summaryStmt, slotsStmt])) as [
    D1Result<SessionUsageSummaryRow>,
    D1Result<SessionUsageSlotRow>,
  ];

  const summary = summaryRes.results[0] ?? {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };

  return Response.json({ result: { summary, slots: slotsRes.results } });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function handleUsageRpc(
  request: UsageRpcRequest,
  db: D1Database
): Promise<Response> {
  switch (request.method) {
    case "usage.get":
      return handleGetUsage(request, db);
    case "usage.getTotals":
      return handleGetUsageTotals(request, db);
    case "usage.getDeviceUsageBundle":
      return handleGetDeviceUsageBundle(request, db);
    case "usage.getHourlyProfile":
      return handleGetHourlyProfile(request, db);
    case "usage.getSessionUsageProfile":
      return handleGetSessionUsageProfile(request, db);
    default:
      return Response.json(
        { error: `Unknown usage method: ${(request as { method: string }).method}` },
        { status: 400 }
      );
  }
}
