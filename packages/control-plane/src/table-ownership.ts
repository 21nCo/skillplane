export const GLOBAL_CONTROL_TABLES = [
  "authfn_users",
  "authfn_sessions",
  "authfn_otp_challenges",
  "authfn_api_keys",
  "authfn_region_profiles",
  "authfn_identity_placements",
  "authfn_oauth_clients",
  "authfn_oauth_client_redirect_uris",
  "authfn_oauth_consents",
  "authfn_oauth_authorization_requests",
  "authfn_oauth_authorization_codes",
  "authfn_oauth_access_tokens",
  "authfn_oauth_refresh_tokens",
  "authfn_oauth_provider_grants",
  "authfn_oauth_provider_codes",
  "authfn_oauth_provider_tokens",
  "authfn_oauth_provider_consents",
  "authfn_oauth_provider_disconnects",
  "authfn_oauth_provider_clients",
  "authfn_oauth_provider_document_clients",
  "authfn_oauth_provider_registration_events",
  "authfn_oauth_provider_device_codes",
  "authfn_oauth_provider_events",
  "oauth_consent_requests",
  "workspaces",
  "workspace_memberships",
  "workspace_invitations",
  "service_principals",
  "workspace_placements",
  "workspace_regions",
  "resource_routing_directory",
  "permission_directory_records",
  "workspace_routing_nonces",
  "public_skill_projections",
  "public_skill_version_lifecycle",
  "public_skill_projection_heads",
  "workspace_migration_runs",
  "topology_cutover_state",
  "control_plane_audit_events",
  "control_plane_outbox",
  "public_stats_counters",
  "public_stats_projection_events",
  "public_stats_projection_checkpoints",
  "api_rate_limits",
  "sf_kv",
] as const;

export const REGIONAL_WORKSPACE_TABLES = [
  "skills",
  "skill_groups",
  "skill_group_skills",
  "skill_group_members",
  "skill_versions",
  "skill_sources",
  "skill_source_runs",
  "skill_source_bindings",
  "skill_version_git_provenance",
  "skill_version_files",
  "skill_version_compositions",
  "skill_version_dependencies",
  "skill_version_lifecycle",
  "skill_verification_runs",
  "skill_verification_claim_results",
  "skill_contexts",
  "context_knowledge_revisions",
  "context_notes",
  "context_note_revisions",
  "amendment_reviews",
  "audit_events",
  "analytics_daily",
  "analytics_daily_summary",
  "analytics_daily_dimensions",
  "analytics_rollup_runs",
  "idempotency_records",
  "regional_projection_sequences",
  "regional_projection_outbox",
  "regional_workspace_migration_fences",
  "background_jobs",
  "workspace_publishing_rules",
  "workspace_review_notices",
  "review_notice_deliveries",
  "github_installations",
  "github_installation_states",
] as const;

export function physicalOwnershipPlan(
  role: "control" | "regional",
  datafnTables: readonly string[],
): {
  readonly unowned: readonly string[];
  readonly expected: readonly string[];
} {
  const staticTables = new Set<string>([
    ...GLOBAL_CONTROL_TABLES,
    ...REGIONAL_WORKSPACE_TABLES,
    "skillplane_schema_migrations",
  ]);
  const dynamic = [...new Set(datafnTables)]
    .filter((table) => !staticTables.has(table))
    .sort();
  return role === "control"
    ? {
        unowned: [...REGIONAL_WORKSPACE_TABLES, ...dynamic],
        expected: [...GLOBAL_CONTROL_TABLES],
      }
    : {
        unowned: [...GLOBAL_CONTROL_TABLES],
        expected: [...REGIONAL_WORKSPACE_TABLES, ...dynamic],
      };
}

export function assertDisjointTableOwnership(): void {
  const global = new Set<string>(GLOBAL_CONTROL_TABLES);
  const overlap = REGIONAL_WORKSPACE_TABLES.filter((table) => global.has(table));
  if (overlap.length > 0) {
    throw new Error(`TABLE_OWNERSHIP_OVERLAP:${overlap.join(",")}`);
  }
}
