-- skillplane:roles=combined,control
SELECT set_config('skillplane.migration_0065_lock_timeout', current_setting('lock_timeout'), true);
SELECT set_config('skillplane.migration_0065_statement_timeout', current_setting('statement_timeout'), true);
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE service_principals
  DROP CONSTRAINT service_principals_scopes_allowed,
  ADD CONSTRAINT service_principals_scopes_allowed CHECK (
    scopes <@ ARRAY[
      'skills:read', 'skills:write', 'skills:amend',
      'contexts:read', 'contexts:write',
      'members:read', 'members:write',
      'analytics:read', 'audit:read', 'skills:policy'
    ]::text[]
  );

SELECT set_config('lock_timeout', current_setting('skillplane.migration_0065_lock_timeout'), true);
SELECT set_config('statement_timeout', current_setting('skillplane.migration_0065_statement_timeout'), true);
