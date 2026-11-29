/**
 * Message for a ledger that cannot be read or validated.
 *
 * Both durable ledgers (evidence, accounting) are deliberately strict: one
 * unreadable line refuses the whole command instead of silently dropping
 * history. The refusal is correct, but the bare "Invalid … ledger" left the
 * operator with no recovery path — `pew reset` keeps both files on purpose, so
 * every later sync/upload failed the same way with no hint of what to touch.
 */
export function ledgerRecoveryMessage(what: "usage evidence" | "accounting"): string {
  return `Invalid ${what} ledger. It is kept across \`pew reset\` on purpose, so the next sync fails the same way. ` +
    "Restore it from a backup first. Moving it aside rebuilds it from the current logs, but the ledger is also " +
    "the watermark for already-accounted usage: the rebuild can re-send usage the server already holds " +
    `(totals may double) and drops pending ${what} records.`;
}
