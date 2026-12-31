BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE workspace_review_notices, review_notice_deliveries IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM workspace_review_notices)
     OR EXISTS (SELECT 1 FROM review_notice_deliveries) THEN
    RAISE EXCEPTION 'review notice settings or deliveries exist; 0067 cannot be rolled back';
  END IF;
END $$;
DROP TABLE review_notice_deliveries, workspace_review_notices;

DELETE FROM skillplane_schema_migrations WHERE id = '0067_regional_review_notices.sql';
COMMIT;
