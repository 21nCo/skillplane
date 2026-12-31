-- skillplane:roles=combined,control
-- skillplane:build-concurrently
-- The clean-up of expired request-limit counters looks for rows by expiry time.
-- The migrator builds this index concurrently when the table already exists, so
-- it must stay the only statement in this file.
CREATE INDEX sf_kv_expires_at_idx ON sf_kv (expires_at);
