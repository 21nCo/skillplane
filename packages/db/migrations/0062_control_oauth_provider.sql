-- skillplane:roles=combined,control
-- Tables of @authfn/oauth-provider, exactly as the released package declares
-- them. The device-code table exists although the device grant is off, because
-- the provider's erasure of a deleted user touches every table it declares.
SELECT set_config('skillplane.migration_0062_lock_timeout',
                  current_setting('lock_timeout'), true);
SELECT set_config('skillplane.migration_0062_statement_timeout',
                  current_setting('statement_timeout'), true);
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE authfn_oauth_provider_grants (
  id text PRIMARY KEY,
  client_id text NOT NULL,
  user_id text NOT NULL,
  resource text NOT NULL,
  scopes jsonb NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  claim_id text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX idx_authfn_oauth_provider_grants_user_id
  ON authfn_oauth_provider_grants (user_id);

CREATE TABLE authfn_oauth_provider_codes (
  id text PRIMARY KEY,
  code_hash text NOT NULL,
  grant_id text NOT NULL,
  client_id text NOT NULL,
  user_id text NOT NULL,
  resource text NOT NULL,
  scopes jsonb NOT NULL,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  claim_id text,
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX idx_authfn_oauth_provider_codes_code_hash
  ON authfn_oauth_provider_codes (code_hash);

CREATE TABLE authfn_oauth_provider_tokens (
  id text PRIMARY KEY,
  kind text NOT NULL,
  token_hash text NOT NULL,
  grant_id text NOT NULL,
  client_id text NOT NULL,
  user_id text NOT NULL,
  resource text NOT NULL,
  scopes jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  rotated_at timestamptz,
  revoked_at timestamptz,
  placement_retired_index_id text,
  claim_id text,
  source_id text NOT NULL,
  issuing_claim_id text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX idx_authfn_oauth_provider_tokens_token_hash
  ON authfn_oauth_provider_tokens (token_hash);
CREATE INDEX idx_authfn_oauth_provider_tokens_grant_id
  ON authfn_oauth_provider_tokens (grant_id);

CREATE TABLE authfn_oauth_provider_consents (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  client_id text NOT NULL,
  resource text NOT NULL,
  scopes jsonb NOT NULL,
  generation text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX idx_authfn_oauth_provider_consents_user_id
  ON authfn_oauth_provider_consents (user_id);

CREATE TABLE authfn_oauth_provider_disconnects (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  client_id text NOT NULL,
  resource text NOT NULL,
  generation text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX idx_authfn_oauth_provider_disconnects_user_id
  ON authfn_oauth_provider_disconnects (user_id);

CREATE TABLE authfn_oauth_provider_clients (
  id text PRIMARY KEY,
  name text,
  redirect_uris jsonb NOT NULL,
  created_at timestamptz NOT NULL
);

CREATE TABLE authfn_oauth_provider_document_clients (
  id text PRIMARY KEY,
  name text,
  redirect_uris jsonb NOT NULL,
  fetched_at timestamptz NOT NULL,
  claim_id text NOT NULL
);

CREATE TABLE authfn_oauth_provider_registration_events (
  id text PRIMARY KEY,
  kind text NOT NULL,
  window_id text NOT NULL,
  ip_key text NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX idx_authfn_oauth_provider_registration_events_window
  ON authfn_oauth_provider_registration_events (kind, window_id);

CREATE TABLE authfn_oauth_provider_device_codes (
  id text PRIMARY KEY,
  device_code_hash text NOT NULL,
  user_code_hash text NOT NULL,
  client_id text NOT NULL,
  resource text NOT NULL,
  scopes jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  prune_key text NOT NULL,
  "interval" integer NOT NULL,
  poll_claim text NOT NULL,
  decision_claim_id text,
  decision text,
  decided_at timestamptz,
  user_id text,
  grant_id text,
  consumed_at timestamptz,
  claim_id text,
  created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX idx_authfn_oauth_provider_device_codes_device_code_hash
  ON authfn_oauth_provider_device_codes (device_code_hash);
CREATE UNIQUE INDEX idx_authfn_oauth_provider_device_codes_user_code_hash
  ON authfn_oauth_provider_device_codes (user_code_hash);
CREATE INDEX idx_authfn_oauth_provider_device_codes_prune_key
  ON authfn_oauth_provider_device_codes (prune_key);

CREATE TABLE authfn_oauth_provider_events (
  id text PRIMARY KEY,
  kind text NOT NULL,
  user_id text NOT NULL,
  client_id text NOT NULL,
  resource text NOT NULL,
  grant_id text,
  token_kind text,
  witness_model text,
  witness_id text,
  witness_field text NOT NULL,
  claim_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  committed_at timestamptz,
  created_at timestamptz NOT NULL
);
CREATE INDEX idx_authfn_oauth_provider_events_user_id
  ON authfn_oauth_provider_events (user_id);

-- Authorization requests waiting for the user's decision on Skillplane's
-- consent page. Each is single-use, and only a keyed hash of its token is kept.
CREATE TABLE oauth_consent_requests (
  id text PRIMARY KEY,
  request_hash text NOT NULL UNIQUE,
  params jsonb NOT NULL,
  user_id text REFERENCES authfn_users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL,
  CONSTRAINT oauth_consent_requests_hash CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT oauth_consent_requests_params CHECK (jsonb_typeof(params) = 'object'),
  CONSTRAINT oauth_consent_requests_expiry CHECK (expires_at > created_at)
);
CREATE INDEX oauth_consent_requests_expiry_idx ON oauth_consent_requests (expires_at);

-- The migration owner and the runtime role may differ, so give the new tables
-- the data privileges the replaced token table already has.
DO $$
DECLARE
  permission record;
  target text;
BEGIN
  FOR permission IN
    SELECT grant_entry.grantee,
           string_agg(grant_entry.privilege_type, ', ') AS privileges
      FROM pg_class AS relation,
           LATERAL aclexplode(COALESCE(relation.relacl,
             acldefault('r', relation.relowner))) AS grant_entry
     WHERE relation.oid = 'authfn_oauth_access_tokens'::regclass
       AND grant_entry.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
     GROUP BY grant_entry.grantee
  LOOP
    FOREACH target IN ARRAY ARRAY[
      'authfn_oauth_provider_grants',
      'authfn_oauth_provider_codes',
      'authfn_oauth_provider_tokens',
      'authfn_oauth_provider_consents',
      'authfn_oauth_provider_disconnects',
      'authfn_oauth_provider_clients',
      'authfn_oauth_provider_document_clients',
      'authfn_oauth_provider_registration_events',
      'authfn_oauth_provider_device_codes',
      'authfn_oauth_provider_events',
      'oauth_consent_requests'
    ] LOOP
      EXECUTE format('GRANT %s ON TABLE %I TO %s', permission.privileges, target,
        CASE WHEN permission.grantee = 0 THEN 'PUBLIC'
             ELSE quote_ident(pg_get_userbyid(permission.grantee)) END);
    END LOOP;
  END LOOP;
END;
$$;

SELECT set_config('lock_timeout',
                  current_setting('skillplane.migration_0062_lock_timeout'), true);
SELECT set_config('statement_timeout',
                  current_setting('skillplane.migration_0062_statement_timeout'), true);
