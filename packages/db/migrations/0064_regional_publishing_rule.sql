-- skillplane:roles=combined,regional
SELECT set_config('skillplane.migration_0064_lock_timeout', current_setting('lock_timeout'), true);
SELECT set_config('skillplane.migration_0064_statement_timeout', current_setting('statement_timeout'), true);
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE workspace_publishing_rules (
  workspace_id text PRIMARY KEY,
  credential_ids text[] NOT NULL,
  max_bump text NOT NULL,
  daily_limit integer,
  new_skill_policy jsonb NOT NULL,
  updated_at timestamptz NOT NULL,
  updated_by text NOT NULL,
  CONSTRAINT workspace_publishing_rules_credentials_check
    CHECK (cardinality(credential_ids) BETWEEN 1 AND 50),
  CONSTRAINT workspace_publishing_rules_max_bump_check
    CHECK (max_bump IN ('patch', 'minor', 'major')),
  CONSTRAINT workspace_publishing_rules_daily_limit_check
    CHECK (daily_limit BETWEEN 1 AND 10000),
  CONSTRAINT workspace_publishing_rules_new_skill_policy_check
    CHECK (jsonb_typeof(new_skill_policy) = 'object')
);

ALTER TABLE amendment_reviews
  ADD COLUMN decision_detail jsonb,
  ADD CONSTRAINT amendment_reviews_decision_detail_object
    CHECK (jsonb_typeof(decision_detail) = 'object');

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['workspace_publishing_rules']
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON %I '
      || 'FOR EACH ROW EXECUTE FUNCTION skillplane_fence_workspace_migration_write()',
      table_name || '_migration_fence', table_name
    );
    IF to_regclass('topology_cutover_state') IS NOT NULL THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON %I '
        || 'FOR EACH ROW EXECUTE FUNCTION skillplane_fence_legacy_workspace_write()',
        'fence_legacy_workspace_write_' || table_name, table_name
      );
    END IF;
  END LOOP;
END $$;

SELECT set_config('lock_timeout', current_setting('skillplane.migration_0064_lock_timeout'), true);
SELECT set_config('statement_timeout', current_setting('skillplane.migration_0064_statement_timeout'), true);
