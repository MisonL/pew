-- Grok session keys now carry a `grok:` prefix, like every other source.
-- Rows uploaded by older versions are stored under the bare <sid> key; the
-- session pages and season statistics count rows, not distinct logical
-- sessions, so leaving both spellings in place double-counts a session the
-- first time it changes after the upgrade. Fold the old key into the new one,
-- keeping whichever row has the LATER snapshot:
--   - a bare row whose prefixed counterpart is at least as new is deleted
--     (the prefixed row is the snapshot to keep);
--   - every other bare row — no counterpart, or one that is OLDER, as happens
--     when an old client keeps writing bare keys during a mixed-version
--     rollout — is renamed in place. OR REPLACE covers the older-counterpart
--     case without tripping UNIQUE(user_id, session_key), including when an
--     old client inserts a bare row while this file is being applied.
-- Idempotent: after the first run no bare row remains.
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

UPDATE OR REPLACE session_records
SET session_key = 'grok:' || session_key
WHERE source = 'grok'
  AND session_key NOT LIKE 'grok:%';
