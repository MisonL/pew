-- Timestamps written before the ingest-side canonicalization (2026-10-26)
-- can carry a UTC offset, e.g. "2026-03-15T07:30:00+08:00" (23:30Z the day
-- before). The session list/stats and the season member statistics compare
-- started_at as TEXT against canonical UTC window bounds, so an offset row
-- sorts into the wrong day and inflates the boundary. Rewrite such rows to
-- the app's canonical form — Date#toISOString, i.e. "...T..:..:..sssZ" —
-- which strftime emits with %f from the original text; keeping the offset
-- value's fractional second matters because same-second rows must sort
-- consistently against newly ingested rows. Idempotent — a canonical row no
-- longer matches. (The first release of this file emitted the milliseconds-
-- less shape; 037 normalizes rows it already rewrote.)
-- The julianday guard keeps a malformed value that happens to match the
-- shape from being overwritten with NULL (the column is NOT NULL).
UPDATE session_records
SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', started_at)
WHERE started_at GLOB '*[+-][0-9][0-9]:[0-9][0-9]'
  AND julianday(started_at) IS NOT NULL;

UPDATE session_records
SET last_message_at = strftime('%Y-%m-%dT%H:%M:%fZ', last_message_at)
WHERE last_message_at GLOB '*[+-][0-9][0-9]:[0-9][0-9]'
  AND julianday(last_message_at) IS NOT NULL;
