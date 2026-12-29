-- skillplane:roles=combined,control
-- The move to regional cells keeps the old regional tables in the control
-- database until an independent comparison has passed. This records which move
-- kept which tables, so that only those can be removed later.

ALTER TABLE topology_cutover_state
  ADD COLUMN source_commit text,
  ADD COLUMN database_fingerprints jsonb,
  ADD COLUMN kept_tables text[],
  ADD COLUMN kept_tables_removed_at timestamptz,
  ADD COLUMN kept_tables_comparison jsonb,
  ADD CONSTRAINT topology_cutover_kept_tables_recorded CHECK (
    kept_tables IS NULL
    OR (state = 'complete'
        AND completed_at IS NOT NULL
        AND source_commit IS NOT NULL
        AND source_commit ~ '^[0-9a-f]{40}$'
        AND database_fingerprints IS NOT NULL)
  ),
  ADD CONSTRAINT topology_cutover_kept_tables_compared CHECK (
    kept_tables_removed_at IS NULL
    OR (kept_tables IS NOT NULL AND kept_tables_comparison IS NOT NULL)
  );

-- A statement trigger with this function also refuses TRUNCATE and statements
-- that match no row, and it applies to every role, including the table owner.
CREATE FUNCTION skillplane_refuse_kept_table_write()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'table % is kept read-only after the move to regional cells',
    TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

COMMENT ON COLUMN topology_cutover_state.kept_tables IS
  'Exact regional tables the move left in the control database, read-only until removed.';
