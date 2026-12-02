-- Grok session keys now carry a `grok:` prefix, like every other source.
-- Rows uploaded by older versions are stored under the bare <sid> key. The
-- session pages and season statistics count rows, not distinct logical
-- sessions, so leaving both spellings in place double-counts a session the
-- first time it changes after the upgrade. Fold the old key into the new one,
-- keeping whichever row has the LATER snapshot.
--
-- Every statement re-checks the time ordering inside itself, and no statement
-- deletes a row it has not proven older. The earlier UPDATE OR REPLACE form
-- silently destroyed whatever occupied the UNIQUE(user_id, session_key) slot:
-- another source whose key happened to spell `grok:<sid>` lost its row, and a
-- bare row inserted by a mixed-version client between statements could replace
-- a NEWER prefixed snapshot.
--
--   1. A prefixed grok row that is OLDER than its bare counterpart is dropped
--      so the bare row can take the prefixed spelling.
--   2. A bare row whose prefixed grok counterpart is at least as new is
--      dropped (the prefixed row is the snapshot to keep).
--   3. Every remaining bare row with no row at all at its prefixed key is
--      renamed in place. A bare row whose prefixed key belongs to another
--      source stays bare — sources are isolated, and the Worker refuses to
--      mix them anyway.
-- Idempotent: after the first run no foldable bare row remains.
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
