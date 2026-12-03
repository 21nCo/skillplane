-- skillplane:roles=combined,control
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE workspaces
  ADD COLUMN signup_from text
  CONSTRAINT workspaces_signup_from_check CHECK (
    signup_from IS NULL
    OR (
      kind = 'personal'
      AND char_length(signup_from) <= 40
      AND signup_from ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    )
  );
SET LOCAL statement_timeout TO DEFAULT;
SET LOCAL lock_timeout TO DEFAULT;
