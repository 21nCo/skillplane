-- skillplane:roles=combined,control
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
