BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE workspaces DROP COLUMN signup_from;
COMMIT;
