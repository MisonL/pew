/**
 * Grok CLI unified.jsonl token parser.
 *
 * True source: ~/.grok/logs/unified.jsonl events with
 * msg === "shell.turn.inference_done".
 *
 * xAI field nesting (verified against real logs):
 *   - prompt_tokens includes cached_prompt_tokens
 *   - completion_tokens includes reasoning_tokens
 * Store all four fields as disjoint for SUM total_tokens / estimateCost.
 */

import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Source, TokenDelta } from "@pew/core";
import type { ParsedDelta } from "./claude.js";
import { isAllZero, toNonNegInt } from "../utils/token-delta.js";
import { clampedJsonlEndOffset, jsonlStreamBound } from "../utils/jsonl-offset.js";
import { inclusiveAccounting } from "../utils/accounting.js";
import { parseSourceInstant } from "../utils/time.js";

/** Result of parsing the Grok unified log */
export interface GrokFileResult {
  deltas: ParsedDelta[];
  endOffset: number;
  /** inference_done events carrying real usage but no ts: they cannot be
   * bucketed, and unlike the cumulative sources no later event inherits
   * them — counted so the sync warns instead of dropping silently. */
  skippedNoTimestamp: number;
}

export type GrokTurnTimeline = Array<{ ts: string; modelId: string }>;

/**
 * Normalize Grok inference_done ctx to TokenDelta.
 *
 * Disjoint convention (same as Claude/Codex after normalize):
 *   inputTokens           = max(0, prompt - cached)
 *   cachedInputTokens     = cached
 *   outputTokens          = max(0, completion - reasoning)
 *   reasoningOutputTokens = reasoning
 */
export function normalizeGrokUsage(ctx: Record<string, unknown>): TokenDelta {
  const prompt = toNonNegInt(ctx.prompt_tokens);
  const cached = toNonNegInt(ctx.cached_prompt_tokens);
  const completion = toNonNegInt(ctx.completion_tokens);
  const reasoning = toNonNegInt(ctx.reasoning_tokens);
  return {
    inputTokens: Math.max(0, prompt - cached),
    cachedInputTokens: cached,
    outputTokens: Math.max(0, completion - reasoning),
    reasoningOutputTokens: reasoning,
  };
}

/**
 * Pick model for an inference event: last turn_started with ts ≤ event.ts.
 *
 * Compared by instant (epoch), not as ISO text: the log's own timestamps can
 * carry a UTC offset, and "2026-11-20T15:00:00+08:00" sorts after
 * "2026-11-20T09:00:00Z" as a string although it is the earlier moment. Under
 * a text comparison an event could match no turn at all, and the usage then
 * fell back to the primary model or grok-unknown — the wrong model owned the
 * bucket. Instants are read by parseSourceInstant (zone-less means UTC),
 * matching the bucket derivation; Date.parse read zone-less values in the
 * host zone, so the pick flipped between machines. An unparseable value
 * matches nothing.
 */
export function pickModelFromTimeline(
  timeline: GrokTurnTimeline | undefined,
  eventTs: string,
): string | null {
  if (!timeline || timeline.length === 0) return null;
  const eventAt = parseSourceInstant(eventTs);
  if (eventAt === null) return null;
  let chosen: string | null = null;
  for (const entry of timeline) {
    const at = parseSourceInstant(entry.ts);
    if (at !== null && at <= eventAt) {
      chosen = entry.modelId;
    } else {
      break;
    }
  }
  return chosen;
}

/**
 * Resolve model for one inference_done event.
 */
export function resolveGrokModel(opts: {
  sid: string;
  eventTs: string;
  sidTurnTimeline: Map<string, GrokTurnTimeline>;
  sidPrimaryModel: Map<string, string>;
}): string {
  const timeline = opts.sidTurnTimeline.get(opts.sid);
  const fromTimeline = pickModelFromTimeline(timeline, opts.eventTs);
  if (fromTimeline) return fromTimeline;
  const primary = opts.sidPrimaryModel.get(opts.sid);
  if (primary) return primary;
  return "grok-unknown";
}

/**
 * Parse Grok unified.jsonl incrementally from a byte offset.
 *
 * Streamed by chunk (never loads the whole unread tail into one buffer).
 * Pinned to the `stat()` snapshot: bytes appended mid-parse stay unread, so
 * the cursor this run produces can never run ahead of the size the caller
 * fingerprinted before calling us (`offset <= size` always holds on disk).
 * Partial-line safe: endOffset stops after the last complete `\n`. A trailing
 * unterminated line is left unread for the next sync.
 */
export async function parseGrokLogFile(opts: {
  filePath: string;
  startOffset: number;
  endBound?: number;
  sidTurnTimeline?: Map<string, GrokTurnTimeline>;
  sidPrimaryModel?: Map<string, string>;
  includeAccounting?: boolean;
}): Promise<GrokFileResult> {
  const {
    filePath,
    startOffset,
    sidTurnTimeline = new Map(),
    sidPrimaryModel = new Map(),
  } = opts;
  const deltas: ParsedDelta[] = [];
  let skippedNoTimestamp = 0;

  const st = await stat(filePath).catch(() => null);
  if (!st?.isFile()) return { deltas, endOffset: startOffset, skippedNoTimestamp };
  const bound = jsonlStreamBound(st.size, opts.endBound);
  if (startOffset >= bound) return { deltas, endOffset: bound, skippedNoTimestamp };

  // `end` is inclusive — pin the read to the snapshot bound.
  const stream = createReadStream(filePath, { start: startOffset, end: bound - 1 });
  // Carry incomplete trailing bytes across chunks (Uint8Array avoids Buffer generics)
  let pending: Uint8Array = new Uint8Array(0);
  // Bytes of complete lines (ending in \n) consumed relative to startOffset
  let completeBytes = 0;

  try {
    for await (const chunk of stream) {
      const piece: Uint8Array = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk as string);
      if (pending.length === 0) {
        pending = piece;
      } else {
        const merged = new Uint8Array(pending.length + piece.length);
        merged.set(pending, 0);
        merged.set(piece, pending.length);
        pending = merged;
      }

      let offset = 0;
      while (offset < pending.length) {
        const nl = pending.indexOf(0x0a, offset);
        if (nl === -1) break;

        const lineBuf = pending.subarray(offset, nl);
        const lineBytes = nl - offset + 1; // include \n
        completeBytes += lineBytes;
        offset = nl + 1;

        if (lineBuf.length === 0) continue;
        const line = Buffer.from(lineBuf).toString("utf8");

        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          // Malformed but terminated line — skip and advance past it
          continue;
        }
        // JSON.parse("null") succeeds; a literal null line would otherwise
        // throw on the property reads below, outside this catch.
        if (obj === null || typeof obj !== "object") continue;

        if (obj.msg !== "shell.turn.inference_done") continue;

        const sid = typeof obj.sid === "string" ? obj.sid : "";
        const ctx =
          obj.ctx && typeof obj.ctx === "object"
            ? (obj.ctx as Record<string, unknown>)
            : null;
        if (!ctx) continue;

        // Require at least one token field present (missing both → skip)
        if (
          ctx.prompt_tokens === undefined &&
          ctx.completion_tokens === undefined
        ) {
          continue;
        }

        const tokens = normalizeGrokUsage(ctx);
        if (isAllZero(tokens)) continue;
        const ts = typeof obj.ts === "string" ? obj.ts : null;
        if (!ts) { skippedNoTimestamp++; continue; }

        const model = resolveGrokModel({
          sid,
          eventTs: ts,
          sidTurnTimeline,
          sidPrimaryModel,
        });

        deltas.push({
          source: "grok" as Source,
          model,
          timestamp: ts,
          tokens,
          ...(opts.includeAccounting ? { accounting: inclusiveAccounting(tokens, {
            input: ctx.prompt_tokens, read: ctx.cached_prompt_tokens,
            write: ctx.cache_write_tokens ?? ctx.cache_write_input_tokens,
            output: ctx.completion_tokens, reasoning: ctx.reasoning_tokens,
          }, { origin: "grok:inference", model, provider: "xai", rawTotal: ctx.total_tokens }) } : {}),
        });
      }

      // Keep only the trailing partial line
      pending = offset === 0 ? pending : pending.subarray(offset);
    }
  } finally {
    stream.destroy();
  }

  // Trailing partial line is NOT counted in endOffset
  return { deltas, endOffset: clampedJsonlEndOffset(startOffset, bound, completeBytes), skippedNoTimestamp };
}

// ---------------------------------------------------------------------------
// Model map builders (used by the token driver)
// ---------------------------------------------------------------------------

async function readJsonFile(path: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    // Missing is normal (a session without signals). A refusal is not: this
    // map is the only model attribution source for those turns, and the
    // token cursor is keyed by unified.jsonl, which a permission fix does
    // not move. Failing the parse keeps that cursor unwritten for a retry.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new Error(`${path} is unreadable; deferring Grok model attribution until it can be read`);
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Parse events.jsonl for turn_started entries → ordered timeline.
 */
export async function parseGrokTurnTimeline(
  eventsPath: string,
): Promise<GrokTurnTimeline> {
  let raw: string;
  try {
    raw = await readFile(eventsPath, "utf8");
  } catch (error) {
    // A session without events.jsonl is normal (the fast path covers it).
    // A refusal must not be read as "no turns": every inference_done of that
    // session would fall back to the primary model and stay there, because
    // the token cursor is keyed by unified.jsonl, which a permission fix
    // does not touch. The caller propagates this as a parse failure so the
    // log offset cursor stays unwritten and the next run re-attributes.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw new Error(`${eventsPath} is unreadable; deferring Grok model attribution until it can be read`);
  }
  const timeline: GrokTurnTimeline = [];
  for (const line of raw.split("\n")) {
    if (!line?.includes("turn_started")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.type !== "turn_started") continue;
    const ts = typeof obj.ts === "string" ? obj.ts : null;
    const modelId = typeof obj.model_id === "string" ? obj.model_id.trim() : null;
    // A ts that is not an instant breaks the sort comparator (which then has
    // no total order) and compares as null in pickModelFromTimeline, whose
    // early break assumes ascending entries. One such row could hide every
    // later turn from the event it belongs to.
    if (!ts || !modelId || parseSourceInstant(ts) === null) continue;
    timeline.push({ ts, modelId });
  }
  // Chronological by instant: the timeline feeds pickModelFromTimeline, whose
  // early-exit assumes entries are ascending, and offset-bearing timestamps do
  // not sort chronologically as text.
  timeline.sort((a, b) => {
    const at = parseSourceInstant(a.ts), bt = parseSourceInstant(b.ts);
    if (at !== bt) return (at as number) < (bt as number) ? -1 : 1;
    return a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0;
  });
  return timeline;
}

/**
 * Build sid → model maps from ~/.grok/sessions.
 *
 * Fast path: signals.json.modelsUsed.length === 1 → no events scan.
 * Slow path: otherwise scan events.jsonl turn_started timeline.
 */
export async function buildGrokModelMaps(
  sessionsDir: string,
): Promise<{
  sidTurnTimeline: Map<string, GrokTurnTimeline>;
  sidPrimaryModel: Map<string, string>;
}> {
  const sidTurnTimeline = new Map<string, GrokTurnTimeline>();
  const sidPrimaryModel = new Map<string, string>();

  let cwdEntries: string[];
  try {
    cwdEntries = await readdir(sessionsDir);
  } catch (error) {
    // A Grok install without a sessions tree is a legitimate shape. A tree
    // that exists but refuses to be read is not: the caller would attribute
    // every inference_done to the primary model or grok-unknown, and because
    // the token cursor is keyed by unified.jsonl (whose mtime a permission
    // fix does not touch), that misattribution would never be corrected.
    // Throwing keeps the log's offset cursor unwritten so the next run
    // rebuilds the map.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { sidTurnTimeline, sidPrimaryModel };
    }
    throw new Error(`${sessionsDir} is unreadable; deferring Grok model attribution until it can be read`);
  }

  for (const cwdEnc of cwdEntries) {
    const cwdPath = join(sessionsDir, cwdEnc);
    let sidEntries: string[];
    try {
      const st = await stat(cwdPath);
      if (!st.isDirectory()) continue;
      sidEntries = await readdir(cwdPath);
    } catch (error) {
      // Same rule as the root: a vanished entry is normal, a refusal means
      // the sessions under this directory would be misattributed with no
      // event ever moving the unified.jsonl cursor.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw new Error(`${cwdPath} is unreadable; deferring Grok model attribution until it can be read`);
    }

    for (const sid of sidEntries) {
      const sessionDir = join(cwdPath, sid);
      try {
        const st = await stat(sessionDir);
        if (!st.isDirectory()) continue;
      } catch {
        continue;
      }

      const signals = await readJsonFile(join(sessionDir, "signals.json"));
      const modelsUsed = signals?.modelsUsed;
      const primary =
        typeof signals?.primaryModelId === "string"
          ? signals.primaryModelId.trim()
          : null;
      if (primary) sidPrimaryModel.set(sid, primary);

      const isFastPath =
        Array.isArray(modelsUsed) &&
        modelsUsed.length === 1 &&
        typeof modelsUsed[0] === "string" &&
        (modelsUsed[0] as string).trim().length > 0;

      if (isFastPath) {
        // Fast path: single model for all inference_done of this sid
        const modelId = (modelsUsed[0] as string).trim();
        sidPrimaryModel.set(sid, modelId);
        // Empty timeline → resolveGrokModel falls through to primary
        continue;
      }

      // Slow path: scan events.jsonl
      const timeline = await parseGrokTurnTimeline(join(sessionDir, "events.jsonl"));
      if (timeline.length > 0) {
        sidTurnTimeline.set(sid, timeline);
      }
    }
  }

  return { sidTurnTimeline, sidPrimaryModel };
}
