BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE workspace_publishing_rules, amendment_reviews IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM workspace_publishing_rules)
     OR EXISTS (SELECT 1 FROM amendment_reviews WHERE decision_detail IS NOT NULL) THEN
    RAISE EXCEPTION 'publishing rules or review decision details exist; 0064 cannot be rolled back';
  END IF;
END $$;
ALTER TABLE amendment_reviews DROP COLUMN decision_detail;
DROP TABLE workspace_publishing_rules;

DELETE FROM skillplane_schema_migrations WHERE id = '0064_regional_publishing_rule.sql';
COMMIT;
