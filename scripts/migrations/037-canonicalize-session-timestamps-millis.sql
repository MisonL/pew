-- The first released run of 036 rewrote offset timestamps to the
-- milliseconds-less shape "2026-03-14T23:30:00Z", while every row the app
-- writes is Date#toISOString, "2026-03-14T23:30:00.000Z". The readers compare
-- started_at as TEXT, and the two shapes order inconsistently within the
-- same second ("...00Z" > "...00.500Z" though 00Z is the earlier instant), so
-- a row exactly on a window edge can land on the wrong side. 036 itself now
-- emits the canonical shape for fresh installs; this migration normalizes
-- rows the earlier run already rewrote. Idempotent — the rewritten value
-- carries a fractional part and no longer matches the exact GLOB shape.
UPDATE session_records
SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', started_at)
WHERE started_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z';

UPDATE session_records
SET last_message_at = strftime('%Y-%m-%dT%H:%M:%fZ', last_message_at)
WHERE last_message_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z';
