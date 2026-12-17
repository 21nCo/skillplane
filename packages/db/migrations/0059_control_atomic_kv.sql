-- skillplane:roles=combined,control
-- Fail and roll back rather than hold up live quota writes indefinitely.
SELECT set_config('skillplane.migration_0059_lock_timeout',
                  current_setting('lock_timeout'), true);
SELECT set_config('skillplane.migration_0059_statement_timeout',
                  current_setting('statement_timeout'), true);
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS sf_kv (
  key TEXT COLLATE "C" PRIMARY KEY,
  value TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT,
  cas_applied INTEGER NOT NULL DEFAULT 1
);

-- Keep pre-deploy OTP and API windows, including requests from older Workers,
-- on the same counter. The legacy OAuth caller still uses api_rate_limits.
-- This lock makes the backfill and compatibility trigger one atomic change.
LOCK TABLE api_rate_limits IN SHARE ROW EXCLUSIVE MODE;

-- The migration owner and Hyperdrive runtime role may differ. Preserve the
-- existing rate-limit table's data privileges before enabling the bridge.
DO $$
DECLARE
  permission record;
BEGIN
  FOR permission IN
    SELECT grant_entry.grantee,
           string_agg(grant_entry.privilege_type, ', ') AS privileges
      FROM pg_class AS relation,
           LATERAL aclexplode(COALESCE(relation.relacl,
             acldefault('r', relation.relowner))) AS grant_entry
     WHERE relation.oid = 'api_rate_limits'::regclass
       AND grant_entry.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
     GROUP BY grant_entry.grantee
  LOOP
    EXECUTE format('GRANT %s ON TABLE sf_kv TO %s', permission.privileges,
      CASE WHEN permission.grantee = 0 THEN 'PUBLIC'
           ELSE quote_ident(pg_get_userbyid(permission.grantee)) END);
  END LOOP;

  -- Keep column grants on their original principals (including writer groups),
  -- so revoking group membership also revokes access to the atomic counters.
  FOR permission IN
    WITH required(column_name, privilege) AS (VALUES
      ('bucket_hash', 'INSERT'), ('window_started_at', 'INSERT'),
      ('request_count', 'INSERT'), ('expires_at', 'INSERT'),
      ('bucket_hash', 'SELECT'), ('window_started_at', 'SELECT'),
      ('request_count', 'SELECT'), ('request_count', 'UPDATE')
    )
    , principals AS (
      SELECT DISTINCT grant_entry.grantee FROM pg_attribute AS attribute,
        LATERAL aclexplode(attribute.attacl) AS grant_entry
       WHERE attribute.attrelid = 'api_rate_limits'::regclass
    )
    SELECT principals.grantee FROM principals WHERE NOT EXISTS (
      SELECT 1 FROM required
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_class AS relation
         JOIN pg_attribute AS attribute ON attribute.attrelid = relation.oid
           AND attribute.attname = required.column_name,
         LATERAL aclexplode(COALESCE(relation.relacl, acldefault('r', relation.relowner)) ||
                            COALESCE(attribute.attacl, '{}'::aclitem[])) AS grant_entry
          WHERE relation.oid = 'api_rate_limits'::regclass
            AND grant_entry.grantee = principals.grantee
            AND grant_entry.privilege_type = required.privilege
       )
    )
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE sf_kv TO %s',
      CASE WHEN permission.grantee = 0 THEN 'PUBLIC'
           ELSE quote_ident(pg_get_userbyid(permission.grantee)) END);
  END LOOP;

  -- Do not silently strand a runtime whose column privileges are split across
  -- groups. Require an explicitly managed writer group before this migration
  -- commits; table-level split grants already carry through the ACL copy above.
  FOR permission IN
    WITH required(column_name, privilege) AS (VALUES
      ('bucket_hash', 'INSERT'), ('window_started_at', 'INSERT'),
      ('request_count', 'INSERT'), ('expires_at', 'INSERT'),
      ('bucket_hash', 'SELECT'), ('window_started_at', 'SELECT'),
      ('request_count', 'SELECT'), ('request_count', 'UPDATE')
    )
    SELECT role.oid, role.rolname FROM pg_roles AS role
     WHERE NOT EXISTS (
       SELECT 1 FROM required
        WHERE NOT has_column_privilege(role.oid, 'api_rate_limits'::regclass,
                                       column_name, privilege)
     ) AND NOT (
       has_table_privilege(role.oid, 'sf_kv', 'SELECT') AND
       has_table_privilege(role.oid, 'sf_kv', 'INSERT') AND
       has_table_privilege(role.oid, 'sf_kv', 'UPDATE')
     )
  LOOP
    RAISE EXCEPTION 'ATOMIC_RATE_LIMIT_ROLE_GRANTS_REQUIRED:%', permission.rolname
      USING HINT = 'Use an explicit writer role with the complete legacy rate-limit grants, then retry the migration.';
  END LOOP;
END;
$$;

INSERT INTO sf_kv (key, value, expires_at)
SELECT 'ratelimit-epoch:' || bucket_hash || ':epoch:' ||
         (EXTRACT(EPOCH FROM (expires_at - window_started_at)) * 500)::bigint || ':' ||
         FLOOR(EXTRACT(EPOCH FROM window_started_at) /
           (EXTRACT(EPOCH FROM (expires_at - window_started_at)) / 2))::bigint,
       request_count::text,
       (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint + 1000
  FROM api_rate_limits
 WHERE expires_at > statement_timestamp()
   AND expires_at > window_started_at;

CREATE FUNCTION skillplane_bridge_legacy_rate_limit() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  duration_ms bigint := (EXTRACT(EPOCH FROM (NEW.expires_at - NEW.window_started_at)) * 500)::bigint;
  counter_key text;
  increment_by integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- INSERT ... ON CONFLICT invokes both INSERT and UPDATE triggers. Serialize
    -- legacy inserts so only the path that actually writes charges the counter.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'skillplane-rate-limit:' || NEW.bucket_hash || ':' ||
      EXTRACT(EPOCH FROM NEW.window_started_at)::text, 0));
    IF EXISTS (SELECT 1 FROM api_rate_limits
                WHERE bucket_hash = NEW.bucket_hash
                  AND window_started_at = NEW.window_started_at) THEN
      RETURN NEW;
    END IF;
    increment_by := NEW.request_count;
  ELSE
    increment_by := NEW.request_count - OLD.request_count;
  END IF;

  counter_key := 'ratelimit-epoch:' || NEW.bucket_hash || ':epoch:' || duration_ms || ':' ||
    FLOOR(EXTRACT(EPOCH FROM NEW.window_started_at) * 1000 / duration_ms)::bigint;
  INSERT INTO sf_kv (key, value, expires_at)
  VALUES (counter_key, NEW.request_count::text,
          (EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint + duration_ms * 2 + 1000)
  ON CONFLICT (key) DO UPDATE SET
    value = (CASE WHEN sf_kv.expires_at > EXTRACT(EPOCH FROM statement_timestamp()) * 1000
                  THEN sf_kv.value::bigint + increment_by
                  ELSE NEW.request_count END)::text,
    expires_at = GREATEST(sf_kv.expires_at, excluded.expires_at)
  RETURNING value::integer INTO NEW.request_count;
  RETURN NEW;
END;
$$;

CREATE TRIGGER api_rate_limits_atomic_bridge
BEFORE INSERT OR UPDATE ON api_rate_limits
FOR EACH ROW EXECUTE FUNCTION skillplane_bridge_legacy_rate_limit();

-- The migrator applies multiple files and follow-up steps in one transaction.
-- Preserve even transaction-local overrides, which RESET TO DEFAULT would lose.
SELECT set_config('lock_timeout',
                  current_setting('skillplane.migration_0059_lock_timeout'), true);
SELECT set_config('statement_timeout',
                  current_setting('skillplane.migration_0059_statement_timeout'), true);
