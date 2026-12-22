-- skillplane:roles=combined,control
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE workspaces
  ADD COLUMN entry_from text
  CONSTRAINT workspaces_entry_from_check CHECK (
    entry_from IS NULL
    OR (
      kind = 'personal'
      AND char_length(entry_from) <= 40
      AND entry_from ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    )
  );
SET LOCAL statement_timeout TO DEFAULT;
SET LOCAL lock_timeout TO DEFAULT;
