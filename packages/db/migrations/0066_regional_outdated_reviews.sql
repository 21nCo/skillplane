-- skillplane:roles=combined,regional
SELECT set_config('skillplane.migration_0066_lock_timeout', current_setting('lock_timeout'), true);
SELECT set_config('skillplane.migration_0066_statement_timeout', current_setting('statement_timeout'), true);
SELECT set_config('skillplane.migration_0066_timezone', current_setting('TimeZone'), true);
SELECT set_config('skillplane.migration_0066_datestyle', current_setting('DateStyle'), true);
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';

LOCK TABLE skills, skill_versions, amendment_reviews IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  workspace text;
  review_ids text[];
  fence regional_workspace_migration_fences%ROWTYPE;
  cutover_state text;
  legacy_writable boolean;
  previous_epoch text := COALESCE(current_setting('skillplane.workspace_routing_epoch', true), '');
  marked integer;
  total integer := 0;
BEGIN
  IF to_regclass('topology_cutover_state') IS NOT NULL THEN
    SELECT state INTO cutover_state FROM topology_cutover_state
     WHERE id = 'legacy-to-cells' FOR SHARE;
  END IF;

  -- decide() can approve only while the candidate's base is the current published version.
  -- Every publication path only sets a higher version, so a base below it cannot become current again.
  -- Versions are compared as numbers; one with a suffix gives null, so the change keeps waiting.
  FOR workspace, review_ids IN
    SELECT review.workspace_id, array_agg(review.id)
      FROM amendment_reviews review
      JOIN skill_versions version ON version.id = review.proposed_version_id
        AND version.skill_id = review.skill_id AND version.workspace_id = review.workspace_id
      JOIN skills skill ON skill.id = review.skill_id AND skill.workspace_id = review.workspace_id
      JOIN skill_versions base ON base.id = version.base_version_id
        AND base.skill_id = skill.id AND base.workspace_id = skill.workspace_id
      JOIN skill_versions head ON head.id = skill.current_published_version_id
        AND head.skill_id = skill.id AND head.workspace_id = skill.workspace_id
     WHERE review.status = 'pending' AND version.status = 'pending_review'
       AND base.status = 'published' AND base.published_at IS NOT NULL
       AND head.status = 'published'
       AND CASE WHEN base.semantic_version ~ '^[0-9]+[.][0-9]+[.][0-9]+$'
             THEN string_to_array(base.semantic_version, '.')::numeric[] END
         < CASE WHEN head.semantic_version ~ '^[0-9]+[.][0-9]+[.][0-9]+$'
             THEN string_to_array(head.semantic_version, '.')::numeric[] END
       AND NOT COALESCE(review.decision_detail ? 'outdatedBy0066', false)
     GROUP BY review.workspace_id
     ORDER BY review.workspace_id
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

    WITH candidates AS (
      SELECT review.id, review.proposed_version_id,
             format('Superseded by version %s (%s)', head.semantic_version, head.id) AS reason
        FROM amendment_reviews review
        JOIN skills skill ON skill.id = review.skill_id
        JOIN skill_versions head ON head.id = skill.current_published_version_id
       WHERE review.id = ANY(review_ids)
    ), marked_versions AS (
      UPDATE skill_versions version
         SET status = 'rejected'
        FROM candidates
       WHERE version.id = candidates.proposed_version_id
       RETURNING version.id, encode(sha256(convert_to(to_jsonb(version)::text, 'UTF8')), 'hex')
         AS fingerprint
    )
    UPDATE amendment_reviews review
       SET status = 'superseded',
           reviewed_at = now(), updated_at = now(),
           reviewed_by_actor_type = 'system', reviewed_by_actor_id = 'migration:0066',
           decision_reason = candidates.reason,
           decision_detail = COALESCE(review.decision_detail, '{}'::jsonb) ||
             jsonb_build_object('outdatedBy0066', jsonb_build_object(
               'updatedAt', review.updated_at,
               'markedAt', now(),
               'markedReason', candidates.reason,
               'decisionReason', review.decision_reason,
               'detailWasNull', review.decision_detail IS NULL,
               'versionFingerprint', marked_versions.fingerprint,
               'reviewFingerprint', encode(sha256(convert_to(to_jsonb(review)::text, 'UTF8')), 'hex')
             ))
      FROM candidates JOIN marked_versions ON marked_versions.id = candidates.proposed_version_id
     WHERE review.id = candidates.id;
    GET DIAGNOSTICS marked = ROW_COUNT;
    total := total + marked;
  END LOOP;
  PERFORM set_config('skillplane.workspace_routing_epoch', previous_epoch, true);
  RAISE NOTICE '0066 marked % outdated reviews', total;
END $$;

SELECT set_config('lock_timeout', current_setting('skillplane.migration_0066_lock_timeout'), true);
SELECT set_config('statement_timeout', current_setting('skillplane.migration_0066_statement_timeout'), true);
SELECT set_config('TimeZone', current_setting('skillplane.migration_0066_timezone'), true);
SELECT set_config('DateStyle', current_setting('skillplane.migration_0066_datestyle'), true);
