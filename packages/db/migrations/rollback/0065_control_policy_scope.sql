BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE service_principals IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM service_principals WHERE 'skills:policy' = ANY(scopes)) THEN
    RAISE EXCEPTION 'a service principal still holds skills:policy; 0065 cannot be rolled back';
  END IF;
END $$;
ALTER TABLE service_principals
  DROP CONSTRAINT service_principals_scopes_allowed,
  ADD CONSTRAINT service_principals_scopes_allowed CHECK (
    scopes <@ ARRAY[
      'skills:read', 'skills:write', 'skills:amend',
      'contexts:read', 'contexts:write',
      'members:read', 'members:write',
      'analytics:read', 'audit:read'
    ]::text[]
  );

DELETE FROM skillplane_schema_migrations WHERE id = '0065_control_policy_scope.sql';
COMMIT;
