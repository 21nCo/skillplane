-- Roll back the application code that writes entry_from before applying this script.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE workspaces DROP COLUMN entry_from;
DELETE FROM skillplane_schema_migrations WHERE id = '0061_control_entry_from.sql';
COMMIT;
