/**
 * OpenClaw session collector.
 *
 * Full-scans an OpenClaw JSONL file and produces a single SessionSnapshot.
 * OpenClaw is automated (kind: "automated"), has no user messages,
 * and counts all line types in totalMessages.
 */

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { SessionSnapshot, Source } from "@pew/core";
import { hashProjectRef } from "../utils/hash-project-ref.js";
import {
  durationSeconds,
  type InstantBounds,
  trackInstant,
} from "../utils/session-time.js";

/**
 * Extract agent name from an OpenClaw file path.
 *
 * Expected pattern: .../agents/{agentName}/sessions/*.jsonl
 * Returns null if the path doesn't match.
 */
function extractAgentName(filePath: string): string | null {
  const parts = filePath.split("/");
  const agentsIdx = parts.lastIndexOf("agents");
  if (agentsIdx < 0 || agentsIdx + 2 >= parts.length) return null;
  // Check that the part after agent name is "sessions"
  if (parts[agentsIdx + 2] !== "sessions") return null;
  return parts[agentsIdx + 1] || null;
}

/**
 * Collect session snapshots from an OpenClaw JSONL session file.
 *
 * Reads every line, counts by type:
 * - `type: "message"` → assistantMessages
 * - All valid lines → totalMessages
 * - userMessages always 0 (no user messages observable in OpenClaw)
 *
 * Returns 0 or 1 SessionSnapshot.
 */
export async function collectOpenClawSessions(
  filePath: string,
): Promise<SessionSnapshot[]> {
  const st = await stat(filePath).catch(() => null);
  if (!st?.isFile() || st.size === 0) return [];

  let assistantMessages = 0;
  let totalMessages = 0;
  const timestamps: InstantBounds = { min: null, max: null };
  let lastModel: string | null = null;

  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      if (!line) continue;

      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      // JSON.parse("null") succeeds; a literal null line would otherwise throw
      // on the property reads below, outside this catch.
      if (obj === null || typeof obj !== "object") continue;

      totalMessages++;

      // Track type
      const type = typeof obj.type === "string" ? obj.type : null;
      if (type === "message") {
        assistantMessages++;

        // Extract model from message.model
        const msg = obj.message as Record<string, unknown> | undefined;
        if (msg && typeof msg === "object") {
          const model =
            typeof msg.model === "string" ? msg.model.trim() : null;
          if (model) {
            lastModel = model;
          }
        }
      }

      // Track timestamps
      const timestamp =
        typeof obj.timestamp === "string" ? obj.timestamp : null;
      if (timestamp) {
        trackInstant(timestamps, timestamp);
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  // No valid timestamps → can't produce a snapshot
  if (!timestamps.min) return [];

  const startedAt = timestamps.min;
  const lastMessageAt = timestamps.max ?? timestamps.min;

  // Session key: sha256 of absolute path (OpenClaw has no native session ID)
  const hash = createHash("sha256")
    .update(resolve(filePath))
    .digest("hex")
    .slice(0, 16);
  const sessionKey = `openclaw:${hash}`;

  // Project ref: hash of agent name from path (privacy-safe)
  const projectRef = hashProjectRef(extractAgentName(filePath));

  return [
    {
      sessionKey,
      source: "openclaw" as Source,
      kind: "automated",
      startedAt,
      lastMessageAt,
      durationSeconds: durationSeconds(startedAt, lastMessageAt),
      userMessages: 0,
      assistantMessages,
      totalMessages,
      projectRef,
      model: lastModel,
      snapshotAt: new Date().toISOString(),
    },
  ];
}
