import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const utcTimestamp = (name: string) =>
  timestamp(name, { mode: "date", withTimezone: true });

export const authfnUsers = pgTable(
  "authfn_users",
  {
    id: text("id").primaryKey(),
    primaryEmail: text("primary_email"),
    emailVerifiedAt: utcTimestamp("email_verified_at"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (table) => [uniqueIndex("idx_authfn_users_primary_email").on(table.primaryEmail)],
);

export const authfnSessions = pgTable(
  "authfn_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => authfnUsers.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    csrfHash: text("csrf_hash"),
    methods: jsonb("methods").$type<string[]>().notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    expiresAt: utcTimestamp("expires_at").notNull(),
    revokedAt: utcTimestamp("revoked_at"),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
    lastAuthenticatedAt: utcTimestamp("last_authenticated_at"),
  },
  (table) => [
    index("idx_authfn_sessions_expires_at").on(table.expiresAt),
    uniqueIndex("idx_authfn_sessions_token_hash").on(table.tokenHash),
    index("idx_authfn_sessions_user_id_created_at").on(table.userId, table.createdAt),
  ],
);

export const authfnOtpChallenges = pgTable(
  "authfn_otp_challenges",
  {
    id: text("id").primaryKey(),
    purpose: text("purpose").notNull(),
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    attemptCount: integer("attempt_count").notNull(),
    deliveryMetadata: jsonb("delivery_metadata").$type<Record<string, unknown>>(),
    expiresAt: utcTimestamp("expires_at").notNull(),
    consumedAt: utcTimestamp("consumed_at"),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (table) => [
    index("idx_authfn_otp_challenges_email_purpose_created_at").on(
      table.email,
      table.purpose,
      table.createdAt,
    ),
    index("idx_authfn_otp_challenges_email_created_at").on(
      table.email,
      table.createdAt,
      table.id,
    ),
    index("idx_authfn_otp_challenges_expires_at").on(table.expiresAt),
    check(
      "authfn_otp_challenges_purpose",
      sql`${table.purpose} IN ('verify-email', 'sign-in', 'sign-up', 'reset-password')`,
    ),
    check(
      "authfn_otp_challenges_email_normalized",
      sql`${table.email} = lower(${table.email})`,
    ),
    check("authfn_otp_challenges_code_hash", sql`${table.codeHash} ~ '^[0-9a-f]{64}$'`),
    check("authfn_otp_challenges_attempt_count", sql`${table.attemptCount} >= 0`),
    check(
      "authfn_otp_challenges_delivery_metadata_object",
      sql`${table.deliveryMetadata} IS NULL OR jsonb_typeof(${table.deliveryMetadata}) = 'object'`,
    ),
  ],
);

export const authfnApiKeys = pgTable(
  "authfn_api_keys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => authfnUsers.id, {
      onDelete: "cascade",
    }),
    name: text("name"),
    secretHash: text("secret_hash").notNull(),
    scopes: jsonb("scopes").$type<string[]>(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    expiresAt: utcTimestamp("expires_at"),
    revokedAt: utcTimestamp("revoked_at"),
    lastUsedAt: utcTimestamp("last_used_at"),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_authfn_api_keys_secret_hash").on(table.secretHash),
    index("idx_authfn_api_keys_user_id_created_at").on(table.userId, table.createdAt),
    check("authfn_api_keys_secret_hash", sql`${table.secretHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "authfn_api_keys_scopes_array",
      sql`${table.scopes} IS NULL OR jsonb_typeof(${table.scopes}) = 'array'`,
    ),
    check(
      "authfn_api_keys_metadata_object",
      sql`${table.metadata} IS NULL OR jsonb_typeof(${table.metadata}) = 'object'`,
    ),
  ],
);

export const authfnRegionProfiles = pgTable(
  "authfn_region_profiles",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => authfnUsers.id, { onDelete: "cascade" }),
    regionId: text("region_id").notNull(),
    authority: text("authority").notNull(),
    domain: text("domain"),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (table) => [
    index("idx_authfn_region_profiles_region_id").on(table.regionId),
    uniqueIndex("idx_authfn_region_profiles_user_id").on(table.userId),
  ],
);

export const authfnOauthProviderGrants = pgTable(
  "authfn_oauth_provider_grants",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull(),
    userId: text("user_id").notNull(),
    resource: text("resource").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull(),
    revokedAt: utcTimestamp("revoked_at"),
    revokedReason: text("revoked_reason"),
    claimId: text("claim_id"),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (table) => [index("idx_authfn_oauth_provider_grants_user_id").on(table.userId)],
);

export const authfnOauthProviderCodes = pgTable(
  "authfn_oauth_provider_codes",
  {
    id: text("id").primaryKey(),
    codeHash: text("code_hash").notNull(),
    grantId: text("grant_id").notNull(),
    clientId: text("client_id").notNull(),
    userId: text("user_id").notNull(),
    resource: text("resource").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull(),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    expiresAt: utcTimestamp("expires_at").notNull(),
    consumedAt: utcTimestamp("consumed_at"),
    claimId: text("claim_id"),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_authfn_oauth_provider_codes_code_hash").on(table.codeHash),
  ],
);

export const authfnOauthProviderTokens = pgTable(
  "authfn_oauth_provider_tokens",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    tokenHash: text("token_hash").notNull(),
    grantId: text("grant_id").notNull(),
    clientId: text("client_id").notNull(),
    userId: text("user_id").notNull(),
    resource: text("resource").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull(),
    expiresAt: utcTimestamp("expires_at").notNull(),
    rotatedAt: utcTimestamp("rotated_at"),
    revokedAt: utcTimestamp("revoked_at"),
    placementRetiredIndexId: text("placement_retired_index_id"),
    claimId: text("claim_id"),
    sourceId: text("source_id").notNull(),
    issuingClaimId: text("issuing_claim_id").notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_authfn_oauth_provider_tokens_token_hash").on(table.tokenHash),
    index("idx_authfn_oauth_provider_tokens_grant_id").on(table.grantId),
  ],
);

export const authfnOauthProviderConsents = pgTable(
  "authfn_oauth_provider_consents",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    clientId: text("client_id").notNull(),
    resource: text("resource").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull(),
    generation: text("generation").notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (table) => [index("idx_authfn_oauth_provider_consents_user_id").on(table.userId)],
);

export const authfnOauthProviderDisconnects = pgTable(
  "authfn_oauth_provider_disconnects",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    clientId: text("client_id").notNull(),
    resource: text("resource").notNull(),
    generation: text("generation").notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
    updatedAt: utcTimestamp("updated_at").notNull(),
  },
  (table) => [index("idx_authfn_oauth_provider_disconnects_user_id").on(table.userId)],
);

export const authfnOauthProviderClients = pgTable("authfn_oauth_provider_clients", {
  id: text("id").primaryKey(),
  name: text("name"),
  redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
  createdAt: utcTimestamp("created_at").notNull(),
});

export const authfnOauthProviderDocumentClients = pgTable(
  "authfn_oauth_provider_document_clients",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
    fetchedAt: utcTimestamp("fetched_at").notNull(),
    claimId: text("claim_id").notNull(),
  },
);

export const authfnOauthProviderRegistrationEvents = pgTable(
  "authfn_oauth_provider_registration_events",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    windowId: text("window_id").notNull(),
    ipKey: text("ip_key").notNull(),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (table) => [
    index("idx_authfn_oauth_provider_registration_events_window").on(
      table.kind,
      table.windowId,
    ),
  ],
);

export const authfnOauthProviderDeviceCodes = pgTable(
  "authfn_oauth_provider_device_codes",
  {
    id: text("id").primaryKey(),
    deviceCodeHash: text("device_code_hash").notNull(),
    userCodeHash: text("user_code_hash").notNull(),
    clientId: text("client_id").notNull(),
    resource: text("resource").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull(),
    expiresAt: utcTimestamp("expires_at").notNull(),
    pruneKey: text("prune_key").notNull(),
    interval: integer("interval").notNull(),
    pollClaim: text("poll_claim").notNull(),
    decisionClaimId: text("decision_claim_id"),
    decision: text("decision"),
    decidedAt: utcTimestamp("decided_at"),
    userId: text("user_id"),
    grantId: text("grant_id"),
    consumedAt: utcTimestamp("consumed_at"),
    claimId: text("claim_id"),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_authfn_oauth_provider_device_codes_device_code_hash").on(
      table.deviceCodeHash,
    ),
    uniqueIndex("idx_authfn_oauth_provider_device_codes_user_code_hash").on(
      table.userCodeHash,
    ),
    index("idx_authfn_oauth_provider_device_codes_prune_key").on(table.pruneKey),
  ],
);

export const authfnOauthProviderEvents = pgTable(
  "authfn_oauth_provider_events",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    userId: text("user_id").notNull(),
    clientId: text("client_id").notNull(),
    resource: text("resource").notNull(),
    grantId: text("grant_id"),
    tokenKind: text("token_kind"),
    witnessModel: text("witness_model"),
    witnessId: text("witness_id"),
    witnessField: text("witness_field").notNull(),
    claimId: text("claim_id").notNull(),
    occurredAt: utcTimestamp("occurred_at").notNull(),
    committedAt: utcTimestamp("committed_at"),
    createdAt: utcTimestamp("created_at").notNull(),
  },
  (table) => [index("idx_authfn_oauth_provider_events_user_id").on(table.userId)],
);

export const authfnSchema = {
  authfn_users: authfnUsers,
  authfn_sessions: authfnSessions,
  authfn_otp_challenges: authfnOtpChallenges,
  authfn_api_keys: authfnApiKeys,
  authfn_region_profiles: authfnRegionProfiles,
  authfn_oauth_provider_grants: authfnOauthProviderGrants,
  authfn_oauth_provider_codes: authfnOauthProviderCodes,
  authfn_oauth_provider_tokens: authfnOauthProviderTokens,
  authfn_oauth_provider_consents: authfnOauthProviderConsents,
  authfn_oauth_provider_disconnects: authfnOauthProviderDisconnects,
  authfn_oauth_provider_clients: authfnOauthProviderClients,
  authfn_oauth_provider_document_clients: authfnOauthProviderDocumentClients,
  authfn_oauth_provider_registration_events: authfnOauthProviderRegistrationEvents,
  authfn_oauth_provider_device_codes: authfnOauthProviderDeviceCodes,
  authfn_oauth_provider_events: authfnOauthProviderEvents,
};

/** AuthFn's model names for the tables above, as its database adapter asks for them. */
export const authfnModels = {
  users: authfnUsers,
  sessions: authfnSessions,
  otp_challenges: authfnOtpChallenges,
  api_keys: authfnApiKeys,
  region_profiles: authfnRegionProfiles,
  oauth_provider_grants: authfnOauthProviderGrants,
  oauth_provider_codes: authfnOauthProviderCodes,
  oauth_provider_tokens: authfnOauthProviderTokens,
  oauth_provider_consents: authfnOauthProviderConsents,
  oauth_provider_disconnects: authfnOauthProviderDisconnects,
  oauth_provider_clients: authfnOauthProviderClients,
  oauth_provider_document_clients: authfnOauthProviderDocumentClients,
  oauth_provider_registration_events: authfnOauthProviderRegistrationEvents,
  oauth_provider_device_codes: authfnOauthProviderDeviceCodes,
  oauth_provider_events: authfnOauthProviderEvents,
};
