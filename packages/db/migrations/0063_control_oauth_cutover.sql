-- skillplane:roles=combined,control
-- MCP sign-in moves to @authfn/oauth-provider. Connections made through the
-- previous authorization server are revoked, not migrated: each client registers
-- again and its user consents again. Revocation cannot be undone. The rows stay
-- as history until the old tables are dropped.
SELECT set_config('skillplane.migration_0063_lock_timeout',
                  current_setting('lock_timeout'), true);
SELECT set_config('skillplane.migration_0063_statement_timeout',
                  current_setting('statement_timeout'), true);
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- The previous server still runs here. It row-locks a request, then a consent,
-- before it writes a code or token, and those writes also lock the client table
-- through their foreign key. Taking both tables in its order waits for what is in
-- flight and holds back the rest, so nothing below can deadlock with it.
LOCK TABLE authfn_oauth_authorization_requests IN EXCLUSIVE MODE;
LOCK TABLE authfn_oauth_consents IN EXCLUSIVE MODE;

ALTER TABLE authfn_oauth_clients ADD COLUMN revoked_at timestamptz;

UPDATE authfn_oauth_authorization_requests SET consumed_at = statement_timestamp()
 WHERE consumed_at IS NULL;
UPDATE authfn_oauth_consents SET revoked_at = statement_timestamp()
 WHERE revoked_at IS NULL;
UPDATE authfn_oauth_authorization_codes SET consumed_at = statement_timestamp()
 WHERE consumed_at IS NULL;
UPDATE authfn_oauth_refresh_tokens SET revoked_at = statement_timestamp()
 WHERE revoked_at IS NULL;
UPDATE authfn_oauth_access_tokens SET revoked_at = statement_timestamp()
 WHERE revoked_at IS NULL;
UPDATE authfn_oauth_clients SET revoked_at = statement_timestamp();

SELECT set_config('lock_timeout',
                  current_setting('skillplane.migration_0063_lock_timeout'), true);
SELECT set_config('statement_timeout',
                  current_setting('skillplane.migration_0063_statement_timeout'), true);
