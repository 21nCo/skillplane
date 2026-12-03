-- Roll back the application code that writes signup_from before applying this script.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE workspaces DROP COLUMN signup_from;
DELETE FROM skillplane_schema_migrations WHERE id = '0058_control_signup_from.sql';
COMMIT;
