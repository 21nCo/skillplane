-- skillplane:roles=combined,regional
SELECT set_config('skillplane.migration_0067_lock_timeout', current_setting('lock_timeout'), true);
SELECT set_config('skillplane.migration_0067_statement_timeout', current_setting('statement_timeout'), true);
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE workspace_review_notices (
  workspace_id text PRIMARY KEY,
  recipients text NOT NULL,
  member_ids text[] NOT NULL DEFAULT '{}',
  active_since timestamptz,
  updated_at timestamptz NOT NULL,
  updated_by text NOT NULL,
  CONSTRAINT workspace_review_notices_recipients_check
    CHECK (recipients IN ('owners_and_admins', 'members', 'nobody')),
  CONSTRAINT workspace_review_notices_members_check
    CHECK (CASE WHEN recipients = 'members'
      THEN cardinality(member_ids) BETWEEN 1 AND 50
      ELSE cardinality(member_ids) = 0
    END),
  CONSTRAINT workspace_review_notices_active_since_check
    CHECK (recipients <> 'nobody' OR active_since IS NULL)
);

CREATE TABLE review_notice_deliveries (
  review_id text PRIMARY KEY,
  workspace_id text NOT NULL,
  batch_id text NOT NULL,
  state text NOT NULL,
  created_at timestamptz NOT NULL,
  sent_at timestamptz,
  CONSTRAINT review_notice_deliveries_state_check
    CHECK (state IN ('queued', 'claimed', 'sent', 'skipped'))
);
CREATE INDEX review_notice_deliveries_workspace_batch_idx
  ON review_notice_deliveries (workspace_id, batch_id);

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['workspace_review_notices', 'review_notice_deliveries']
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

SELECT set_config('lock_timeout', current_setting('skillplane.migration_0067_lock_timeout'), true);
SELECT set_config('statement_timeout', current_setting('skillplane.migration_0067_statement_timeout'), true);
