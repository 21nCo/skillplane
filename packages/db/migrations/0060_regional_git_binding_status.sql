-- skillplane:roles=combined,regional
-- A queued exclusive lock can block new reads while waiting on older ones.
SELECT set_config('skillplane.migration_0060_lock_timeout',
                  current_setting('lock_timeout'), true);
SELECT set_config('skillplane.migration_0060_statement_timeout',
                  current_setting('statement_timeout'), true);
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE skill_source_bindings
  ADD CONSTRAINT skill_source_bindings_status_check
  CHECK (status IN ('bound', 'imported', 'pending_review', 'unchanged',
                    'missing', 'conflict', 'invalid', 'disconnected'));

-- Restore the caller's settings for the rest of the migration transaction.
SELECT set_config('lock_timeout',
                  current_setting('skillplane.migration_0060_lock_timeout'), true);
SELECT set_config('statement_timeout',
                  current_setting('skillplane.migration_0060_statement_timeout'), true);
