import { describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./index";
import { accountingFixture } from "../../core/src/__test-helpers__/accounting";

/**
 * A 3am responder reading the ingest log needs to know WHICH request failed;
 * a bare sentence with no route, user or batch size cannot be matched to a
 * caller. These tests pin the triage fields — and equally pin the boundary
 * the retired-source tests established: record contents AND the driver
 * message never reach the log (a D1 error can echo bound values), so the
 * error contributes only its constructor name.
 */

const token = {
  source: "codex", model: "PRIVATE-model", hour_start: "2026-09-01T00:00:00.000Z", input_tokens: 100,
  cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 110,
};
const session = {
  source: "codex", session_key: "codex:synthetic", kind: "human", started_at: "2026-09-01T00:00:00.000Z",
  last_message_at: "2026-09-01T00:01:00.000Z", duration_seconds: 60, user_messages: 1, assistant_messages: 1,
  total_messages: 2, project_ref: null, model: "PRIVATE-model", snapshot_at: "2026-09-01T00:01:00.000Z",
};
const event = {
  ...token, source: "hermes", device_id: "synthetic-device", timestamp: token.hour_start,
  evidence: { eventId: "a".repeat(64), groupId: "b".repeat(64), callType: "approval", origin: "hermes-acp-ledger",
    provider: "PRIVATE-provider", granularity: "call", timePrecision: "exact", intervalStart: null, intervalEnd: null,
    callCount: 1, snapshotSeq: 1 },
};

function failingEnv(): Env {
  return {
    WORKER_SECRET: "test",
    DB: {
      prepare: vi.fn().mockReturnValue({ bind: vi.fn().mockReturnValue({ all: async () => ({ results: [] }) }) }),
      batch: vi.fn().mockRejectedValue(new Error("D1_ERROR: disk I/O error")),
    } as unknown as D1Database,
  };
}

function request(path: string, records: unknown[]) {
  return new Request(`https://synthetic.invalid${path}`, {
    method: "POST",
    headers: { Authorization: "Bearer test" },
    body: JSON.stringify({ userId: "synthetic-user", records }),
  });
}

describe("ingest 500 logging", () => {
  it.each([
    ["/ingest", token],
    ["/ingest/sessions", session],
    ["/ingest/evidence", event],
    ["/ingest/details", accountingFixture()],
  ] as const)("logs route, user and batch size for %s without payload or driver message", async (path, record) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await worker.fetch(request(path, [record]), failingEnv());
      expect(response.status).toBe(500);
      expect(log).toHaveBeenCalledOnce();
      const logged = log.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
      // Triage fields: which route, which user, how many records.
      expect(logged).toContain(path);
      expect(logged).toContain("synthetic-user");
      expect(logged).toContain("records=1");
      // The error contributes only its constructor name.
      expect(logged).toContain("(Error)");
      // Record contents and the driver message must never reach the log.
      expect(logged).not.toContain("PRIVATE");
      expect(logged).not.toContain("D1_ERROR");
    } finally {
      log.mockRestore();
    }
  });
});
