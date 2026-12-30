BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
LOCK TABLE skills, skill_versions, amendment_reviews IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  workspace text;
  fence regional_workspace_migration_fences%ROWTYPE;
  cutover_state text;
  legacy_writable boolean;
  previous_epoch text := COALESCE(current_setting('skillplane.workspace_routing_epoch', true), '');
  marked integer;
  restored integer;
  total integer := 0;
BEGIN
  SELECT count(*) INTO marked FROM amendment_reviews
   WHERE decision_detail ? 'outdatedBy0066';
  IF to_regclass('topology_cutover_state') IS NOT NULL THEN
    SELECT state INTO cutover_state FROM topology_cutover_state
     WHERE id = 'legacy-to-cells' FOR SHARE;
  END IF;

  FOR workspace IN
    SELECT DISTINCT workspace_id FROM amendment_reviews
     WHERE decision_detail ? 'outdatedBy0066'
     ORDER BY workspace_id
  LOOP
    IF cutover_state IS NOT NULL AND cutover_state <> 'inactive' THEN
      SELECT region_id = 'legacy' AND state = 'active' INTO legacy_writable
        FROM workspace_placements WHERE workspace_id = workspace FOR SHARE;
      CONTINUE WHEN legacy_writable IS DISTINCT FROM true;
    END IF;

    INSERT INTO regional_workspace_migration_fences (workspace_id, source_epoch, active_epoch)
    VALUES (workspace, 0, 1) ON CONFLICT (workspace_id) DO NOTHING;
    SELECT * INTO STRICT fence FROM regional_workspace_migration_fences
     WHERE workspace_id = workspace FOR SHARE;
    CONTINUE WHEN fence.source_epoch > 0;
    PERFORM set_config('skillplane.workspace_routing_epoch', fence.active_epoch::text, true);

    WITH marked_reviews AS (
      SELECT review.id, review.proposed_version_id, review.reviewed_at,
             review.decision_detail -> 'outdatedBy0066' AS marker,
             review.decision_detail - 'outdatedBy0066' AS previous_detail,
             to_jsonb(review) AS current_review
        FROM amendment_reviews review
       WHERE review.workspace_id = workspace AND review.status = 'superseded'
         AND review.reviewed_by_actor_type = 'system'
         AND review.reviewed_by_actor_id = 'migration:0066'
         AND review.reviewed_at = review.updated_at
         AND review.decision_detail ? 'outdatedBy0066'
    ), previous_reviews AS (
      SELECT id, proposed_version_id, marker,
             CASE WHEN previous_detail = '{}'::jsonb AND marker->'detailWasNull' = 'true'::jsonb
               THEN NULL ELSE previous_detail END AS decision_detail,
             current_review || jsonb_build_object(
               'status', 'pending', 'reviewed_at', NULL::timestamptz,
               'reviewed_by_actor_type', NULL::text, 'reviewed_by_actor_id', NULL::text,
               'decision_reason', marker->'decisionReason',
               'updated_at', marker->'updatedAt'
             ) AS previous_review
        FROM marked_reviews
       WHERE to_jsonb(reviewed_at) = marker->'markedAt'
         AND current_review->'decision_reason' = marker->'markedReason'
    ), restorable AS (
      SELECT previous_reviews.*
        FROM previous_reviews
        JOIN skill_versions version ON version.id = previous_reviews.proposed_version_id
          AND version.workspace_id = workspace AND version.status = 'rejected'
       WHERE encode(sha256(convert_to(to_jsonb(version)::text, 'UTF8')), 'hex')
             = marker->>'versionFingerprint'
         AND encode(sha256(convert_to((previous_review || jsonb_build_object(
               'decision_detail', decision_detail
             ))::text, 'UTF8')), 'hex') = marker->>'reviewFingerprint'
    ), restored_versions AS (
      UPDATE skill_versions version
         SET status = 'pending_review'
        FROM restorable
       WHERE version.id = restorable.proposed_version_id
       RETURNING version.id
    )
    UPDATE amendment_reviews review
       SET status = 'pending',
           reviewed_at = NULL, reviewed_by_actor_type = NULL, reviewed_by_actor_id = NULL,
           updated_at = (restorable.marker->>'updatedAt')::timestamptz,
           decision_reason = restorable.marker->>'decisionReason',
           decision_detail = restorable.decision_detail
      FROM restorable JOIN restored_versions ON restored_versions.id = restorable.proposed_version_id
     WHERE review.id = restorable.id;
    GET DIAGNOSTICS restored = ROW_COUNT;
    total := total + restored;
  END LOOP;
  PERFORM set_config('skillplane.workspace_routing_epoch', previous_epoch, true);
  RAISE NOTICE '0066 restored % outdated reviews, skipped %', total, marked - total;
END $$;

DELETE FROM skillplane_schema_migrations WHERE id = '0066_regional_outdated_reviews.sql';
COMMIT;
