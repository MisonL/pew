import { describe, expect, it } from "vitest";
import { ledgerRecoveryMessage } from "./ledger-error";

describe("ledgerRecoveryMessage", () => {
  it("names the file and warns that rebuilding replays already-accounted usage", () => {
    // `pew reset` deliberately keeps both durable ledgers, so "Invalid … ledger"
    // alone left every later sync failing with no hint of what to touch. The
    // ledger is also the only watermark for Hermes' frozen allocations, so
    // "move it aside" alone would invite a double count.
    const message = ledgerRecoveryMessage("usage evidence");
    expect(message).toContain("Invalid usage evidence ledger");
    expect(message).toContain("pew reset");
    expect(message).toContain("Restore it from a backup first");
    expect(message).toContain("totals may double");
  });

  it("distinguishes the accounting ledger", () => {
    expect(ledgerRecoveryMessage("accounting")).toMatch(/^Invalid accounting ledger/);
  });
});
