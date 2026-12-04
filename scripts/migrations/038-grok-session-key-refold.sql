-- Re-run of 035's three self-checking fold statements. 035 can finish
-- while a bare grok row and its prefixed counterpart still coexist: an old
-- client that keeps writing the bare key can insert (or upsert) a bare
-- snapshot after 035's statements already read the pair, and statement 3
-- only renames a bare row whose prefixed key is unoccupied. The pair is
-- then stranded — the prefixed row stays stale, the newer snapshot sits
-- under the bare key, and the session pages (which count rows) list the
-- same session twice. 035 is recorded as applied and never re-runs, so the
-- fold is repeated here once as its own migration. Every statement
-- re-checks the time ordering inside itself and deletes nothing it has not
-- proven older, exactly as in 035; running it on an already-folded database
-- is a no-op.
--
--   1. A prefixed grok row OLDER than its bare counterpart is dropped so
--      the bare (newer) row can take the prefixed spelling.
--   2. A bare row whose prefixed grok counterpart is at least as new is
--      dropped (the prefixed row is the snapshot to keep).
--   3. Every remaining bare row with no row at all at its prefixed key is
--      renamed in place; another source's occupant keeps it bare.
DELETE FROM session_records
WHERE source = 'grok'
  AND session_key LIKE 'grok:%'
  AND EXISTS (
    SELECT 1 FROM session_records AS bare
    WHERE bare.source = 'grok'
      AND bare.session_key NOT LIKE 'grok:%'
      AND bare.user_id = session_records.user_id
      AND 'grok:' || bare.session_key = session_records.session_key
      AND julianday(bare.snapshot_at) > julianday(session_records.snapshot_at)
  );

DELETE FROM session_records
WHERE source = 'grok'
  AND session_key NOT LIKE 'grok:%'
  AND EXISTS (
    SELECT 1 FROM session_records AS prefixed
    WHERE prefixed.user_id = session_records.user_id
      AND prefixed.source = 'grok'
      AND prefixed.session_key = 'grok:' || session_records.session_key
      AND julianday(prefixed.snapshot_at) >= julianday(session_records.snapshot_at)
  );

UPDATE session_records
SET session_key = 'grok:' || session_key
WHERE source = 'grok'
  AND session_key NOT LIKE 'grok:%'
  AND NOT EXISTS (
    SELECT 1 FROM session_records AS occupant
    WHERE occupant.user_id = session_records.user_id
      AND occupant.session_key = 'grok:' || session_records.session_key
  );
