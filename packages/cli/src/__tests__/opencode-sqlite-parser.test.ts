import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseOpenCodeSqlite,
  processOpenCodeMessages,
  type MessageRow,
  type QueryMessagesFn,
} from "../parsers/opencode-sqlite.js";

/** Helper: build a data JSON blob for an assistant message */
function assistantData(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    role: "assistant",
    modelID: "claude-opus-4.6",
    providerID: "github-copilot",
    time: {
      created: 1771120749059,
      completed: 1771120822000,
    },
    tokens: {
      total: 15404,
      input: 14967,
      output: 437,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    ...overrides,
  });
}

/** Helper: build a MessageRow */
function msgRow(
  id: string,
  sessionId: string,
  timeCreated: number,
  data: string,
  role?: string | null,
): MessageRow {
  // If role not explicitly provided, extract from data JSON
  const resolvedRole = role !== undefined ? role : (() => {
    try { return (JSON.parse(data) as Record<string, unknown>).role as string ?? null; } catch { return null; }
  })();
  return { id, session_id: sessionId, time_created: timeCreated, role: resolvedRole, data };
}

/**
 * Create a mock queryMessages function from an array of MessageRow.
 * Filters rows where time_created > lastTimeCreated, ordered by time_created.
 */
function mockQuery(rows: MessageRow[]): QueryMessagesFn {
  return (lastTimeCreated: number) =>
    rows
      .filter((r) => r.time_created > lastTimeCreated)
      .sort((a, b) => a.time_created - b.time_created);
}

describe("processOpenCodeMessages", () => {
  it("should parse assistant messages", () => {
    const rows: MessageRow[] = [
      msgRow("msg_001", "ses_001", 1771120749059, assistantData()),
      msgRow("msg_002", "ses_001", 1771120822000, assistantData({
        modelID: "gemini-2.5-pro",
        tokens: {
          total: 5000,
          input: 4000,
          output: 1000,
          reasoning: 0,
          cache: { read: 500, write: 100 },
        },
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(2);
    expect(result.deltas[0].source).toBe("opencode");
    expect(result.deltas[0].model).toBe("claude-opus-4.6");
    expect(result.deltas[0].tokens.inputTokens).toBe(14967);
    expect(result.deltas[0].tokens.outputTokens).toBe(437);
    expect(result.deltas[1].model).toBe("gemini-2.5-pro");
    expect(result.deltas[1].tokens.inputTokens).toBe(4100); // 4000 + 100 cache.write
    expect(result.deltas[1].tokens.cachedInputTokens).toBe(500);
    expect(result.maxTimeCreated).toBe(1771120822000);
  });

  it("should skip non-assistant messages", () => {
    const rows: MessageRow[] = [
      msgRow("msg_user", "ses_001", 1771120749059, JSON.stringify({
        role: "user",
        time: { created: 1771120749059 },
      })),
      msgRow("msg_asst", "ses_001", 1771120822000, assistantData()),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0].source).toBe("opencode");
  });

  it("should return empty deltas for empty input", () => {
    const result = processOpenCodeMessages([]);

    expect(result.deltas).toHaveLength(0);
    expect(result.maxTimeCreated).toBe(0);
  });

  it("should handle corrupted data JSON gracefully", () => {
    const rows: MessageRow[] = [
      msgRow("msg_bad", "ses_001", 1771120749059, "{{corrupted}}"),
      msgRow("msg_good", "ses_001", 1771120822000, assistantData()),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(1);
    expect(result.maxTimeCreated).toBe(1771120822000);
  });

  it("counts a null data blob as corrupt instead of silently skipping it", () => {
    // JSON.parse("null") succeeds, so the corrupt-row probe treated a row
    // whose blob is a literal null as valid JSON and moved on with no
    // visible loss.
    const rows: MessageRow[] = [
      msgRow("msg_null", "ses_001", 1771120749059, "null"),
    ];
    const result = processOpenCodeMessages(rows);
    expect(result.deltas).toHaveLength(0);
    expect(result.skippedCorrupt).toBe(1);
  });

  it("should skip messages with zero tokens", () => {
    const rows: MessageRow[] = [
      msgRow("msg_zero", "ses_001", 1771120749059, assistantData({
        tokens: {
          total: 0,
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(0);
  });

  it("should skip messages with missing tokens", () => {
    const rows: MessageRow[] = [
      msgRow("msg_notokens", "ses_001", 1771120749059, JSON.stringify({
        role: "assistant",
        modelID: "test-model",
        time: { completed: 1771120749059 },
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(0);
  });

  it("should skip messages with missing time fields", () => {
    const rows: MessageRow[] = [
      msgRow("msg_notime", "ses_001", 1771120749059, JSON.stringify({
        role: "assistant",
        modelID: "test-model",
        time: {},
        tokens: {
          total: 100,
          input: 80,
          output: 20,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(0);
  });

  it("should stop holding back an in-flight message once it is old", () => {
    const created = 1771120749059;
    const rows: MessageRow[] = [
      msgRow("msg_stuck", "ses_001", created, JSON.stringify({
        role: "assistant",
        modelID: "test-model",
        time: { created },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })),
    ];

    // A generation that died is not pending forever, and this keeps a future
    // OpenCode that stops writing time.completed from zeroing this source.
    const result = processOpenCodeMessages(rows, false, created + 7 * 60 * 60 * 1000);

    expect(result.pendingIds).toEqual([]);
    expect(result.deltas).toHaveLength(0);
  });

  it("should emit usage written without time.completed once the row is old", () => {
    const created = 1771120749059;
    const rows: MessageRow[] = [
      msgRow("msg_unmarked", "ses_001", created, JSON.stringify({
        role: "assistant",
        modelID: "test-model",
        time: { created },
        tokens: { input: 80, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      })),
    ];

    const result = processOpenCodeMessages(rows, false, created + 7 * 60 * 60 * 1000);

    expect(result.pendingIds).toEqual([]);
    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0].tokens.inputTokens).toBe(80);
  });

  it("should hold back a message inserted but not yet written (no tokens, no completed)", () => {
    const created = Date.now() - 1_000;
    const rows: MessageRow[] = [
      msgRow("msg_inflight", "ses_001", created, JSON.stringify({
        role: "assistant",
        modelID: "test-model",
        time: { created },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(0);
    expect(result.pendingIds).toEqual(["msg_inflight"]);
    // The key is still registered so the JSON-source dedup stays consistent.
    expect(result.messageKeys).toEqual(new Set(["ses_001|msg_inflight"]));
    // ...and the watermark still advances past the row.
    expect(result.maxTimeCreated).toBe(created);
  });

  it("reports rows whose data blob is not valid JSON instead of silently skipping them", () => {
    // The watermark advances past these rows, so an unreported loss is
    // permanent. A corrupt blob also yields role=NULL from the SQL
    // pre-extraction, so both shapes have to be counted.
    const rows: MessageRow[] = [
      msgRow("msg_corrupt", "ses_001", 1771120749059, "{not json", null),
      { id: "msg_trunc", session_id: "ses_001", time_created: 1771120750000, role: "assistant", data: '{"role":"assistant"' },
      msgRow("msg_ok", "ses_001", 1771120751000, assistantData()),
    ];
    const result = processOpenCodeMessages(rows);
    expect(result.skippedCorrupt).toBe(2);
    expect(result.deltas).toHaveLength(1);
  });

  it("should not mark a completed zero-token message pending", () => {
    const rows: MessageRow[] = [
      msgRow("msg_done", "ses_001", 1771120749059, assistantData({
        tokens: {
          total: 0,
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(0);
    expect(result.pendingIds).toEqual([]);
  });

  it("should hold back a message whose tokens are not final yet (no completed)", () => {
    const created = Date.now() - 1_000;
    const rows: MessageRow[] = [
      msgRow("msg_midstep", "ses_001", created, JSON.stringify({
        role: "assistant",
        modelID: "test-model",
        time: { created },
        tokens: {
          total: 100,
          input: 80,
          output: 20,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      })),
    ];

    // Each step overwrites `tokens` with that step's usage, so reading
    // mid-generation would count only the last step's slice.
    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toEqual([]);
    expect(result.pendingIds).toEqual(["msg_midstep"]);
  });

  it("should populate messageKeys for dedup", () => {
    const rows: MessageRow[] = [
      msgRow("msg_001", "ses_001", 1771120749059, assistantData()),
      msgRow("msg_002", "ses_002", 1771120822000, assistantData()),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.messageKeys).toEqual(
      new Set(["ses_001|msg_001", "ses_002|msg_002"]),
    );
  });

  it("should handle reasoning tokens", () => {
    const rows: MessageRow[] = [
      msgRow("msg_think", "ses_001", 1771120749059, assistantData({
        tokens: {
          total: 1000,
          input: 500,
          output: 300,
          reasoning: 200,
          cache: { read: 0, write: 0 },
        },
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0].tokens.reasoningOutputTokens).toBe(200);
  });

  it("should fallback model from modelID to model field", () => {
    const rows: MessageRow[] = [
      msgRow("msg_model", "ses_001", 1771120749059, assistantData({
        modelID: undefined,
        model: "gpt-4o",
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0].model).toBe("gpt-4o");
  });

  it("should use 'unknown' when both modelID and model are missing", () => {
    const rows: MessageRow[] = [
      msgRow("msg_nomodel", "ses_001", 1771120749059, JSON.stringify({
        role: "assistant",
        time: { completed: 1771120822000 },
        tokens: {
          total: 100,
          input: 80,
          output: 20,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0].model).toBe("unknown");
  });

  it("should handle epoch seconds in time fields (coercion)", () => {
    const rows: MessageRow[] = [
      msgRow("msg_epoch", "ses_001", 1771120749059, assistantData({
        time: { created: 1771120749, completed: 1771120822 },
      })),
    ];

    const result = processOpenCodeMessages(rows);

    expect(result.deltas).toHaveLength(1);
    const ts = new Date(result.deltas[0].timestamp).getTime();
    expect(ts).toBe(1771120822000);
  });

  it("counts token-bearing rows whose times cannot be read instead of dropping them silently", () => {
    const rows: MessageRow[] = [
      msgRow("msg_user", "ses_001", 9999999999999, JSON.stringify({
        role: "user",
        time: { created: 9999999999999 },
      })),
      msgRow("msg_asst", "ses_001", 1771120822000, assistantData()),
    ];

    const result = processOpenCodeMessages(rows);

    // max should include non-assistant rows for cursor tracking
    expect(result.maxTimeCreated).toBe(9999999999999);
  });
});

describe("parseOpenCodeSqlite (integration)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "pew-opencode-sqlite-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("should return empty deltas when database does not exist", async () => {
    const result = await parseOpenCodeSqlite({
      dbPath: join(tempDir, "nonexistent.db"),
      lastTimeCreated: 0,
    });

    expect(result.deltas).toHaveLength(0);
    expect(result.maxTimeCreated).toBe(0);
    expect(result.inode).toBe(0);
  });

  it("should return inode and use queryMessages", async () => {
    // Create a dummy file to get an inode
    const dbPath = join(tempDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const rows: MessageRow[] = [
      msgRow("msg_001", "ses_001", 1771120749059, assistantData()),
    ];

    const result = await parseOpenCodeSqlite({
      dbPath,
      lastTimeCreated: 0,
      queryMessages: mockQuery(rows),
    });

    expect(result.inode).toBeGreaterThan(0);
    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0].source).toBe("opencode");
  });

  it("should use incremental cursor via queryMessages", async () => {
    const dbPath = join(tempDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const rows: MessageRow[] = [
      msgRow("msg_old", "ses_001", 1000000, assistantData()),
      msgRow("msg_new", "ses_001", 2000000, assistantData({
        tokens: {
          total: 100,
          input: 80,
          output: 20,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      })),
    ];

    const result = await parseOpenCodeSqlite({
      dbPath,
      lastTimeCreated: 1000000,
      queryMessages: mockQuery(rows),
    });

    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0].tokens.inputTokens).toBe(80);
    expect(result.maxTimeCreated).toBe(2000000);
  });

  it("should return empty when queryMessages is not provided", async () => {
    const dbPath = join(tempDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const result = await parseOpenCodeSqlite({
      dbPath,
      lastTimeCreated: 0,
      // no queryMessages
    });

    expect(result.deltas).toHaveLength(0);
  });

  it("should handle queryMessages throwing", async () => {
    const dbPath = join(tempDir, "opencode.db");
    await writeFile(dbPath, "dummy");

    const result = await parseOpenCodeSqlite({
      dbPath,
      lastTimeCreated: 0,
      queryMessages: () => {
        throw new Error("DB corrupted");
      },
    });

    expect(result.deltas).toHaveLength(0);
    expect(result.inode).toBe(0);
  });
});
