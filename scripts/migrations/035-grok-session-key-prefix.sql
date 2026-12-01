-- Grok session keys now carry a `grok:` prefix, like every other source.
-- Rows uploaded by older versions are stored under the bare <sid> key; the
-- session pages and season statistics count rows, not distinct logical
-- sessions, so leaving both spellings in place double-counts a session the
-- first time it changes after the upgrade. Fold the old key into the new one:
-- a bare row whose prefixed counterpart already exists keeps the later
-- snapshot (the prefixed row), and a bare row without a counterpart is
-- renamed in place. Idempotent: after the first run no bare row remains.

DELETE FROM session_records
WHERE source = 'grok'
  AND session_key NOT LIKE 'grok:%'
  AND EXISTS (
    SELECT 1 FROM session_records AS prefixed
    WHERE prefixed.user_id = session_records.user_id
      AND prefixed.source = 'grok'
      AND prefixed.session_key = 'grok:' || session_records.session_key
  );

UPDATE session_records
SET session_key = 'grok:' || session_key
WHERE source = 'grok'
  AND session_key NOT LIKE 'grok:%';
