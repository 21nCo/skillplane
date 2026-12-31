export const atomicRateLimitMigration = "0059_control_atomic_kv.sql";

export async function readRateLimitWindows(client, fingerprint) {
  const { rows } = await client.query(`
    SELECT (extract(epoch FROM api_rate_limits.expires_at) * 1000000)::bigint::text AS expires_us,
           to_jsonb(expected)::text AS row_json
      FROM api_rate_limits
     CROSS JOIN LATERAL (
       SELECT 'ratelimit-epoch:' || bucket_hash || ':epoch:' ||
                (extract(epoch FROM (expires_at - window_started_at)) * 500)::bigint || ':' ||
                floor(extract(epoch FROM window_started_at) /
                  (extract(epoch FROM (expires_at - window_started_at)) / 2))::bigint AS key,
              request_count::text AS value,
              (extract(epoch FROM expires_at) * 1000)::bigint + 1000 AS expires_at,
              1 AS cas_applied
     ) expected
     WHERE api_rate_limits.expires_at > window_started_at
     ORDER BY api_rate_limits.expires_at, bucket_hash COLLATE "C", window_started_at
  `);
  return rows.map(({ expires_us, row_json }) => ({
    expiresUs: expires_us,
    fingerprint: fingerprint(row_json),
  }));
}

// 0059 copies exactly the suffix of valid windows expiring after one instant
// between the migration transaction start and the first observation after it.
export function assertRateLimitBackfill(windows, actual, startUs, endUs) {
  const split = windows.length - actual.length;
  const omitted = windows[split - 1];
  const copied = windows[split];
  if (
    split < 0 ||
    BigInt(startUs) > BigInt(endUs) ||
    (omitted && BigInt(omitted.expiresUs) > BigInt(endUs)) ||
    (copied && BigInt(copied.expiresUs) <= BigInt(startUs)) ||
    (omitted && copied && omitted.expiresUs === copied.expiresUs)
  ) {
    throw new Error("TOPOLOGY_COMPARISON_DIFFERENCE:sf_kv.expires_at");
  }
  const expected = windows
    .slice(split)
    .map((row) => row.fingerprint)
    .sort();
  if ([...actual].sort().some((row, index) => row !== expected[index])) {
    throw new Error(
      "TOPOLOGY_COMPARISON_DIFFERENCE:sf_kv.key,value,expires_at,cas_applied",
    );
  }
}

// The migrations audited for this comparison. A new or edited file requires
// an explicit audit before the command can compare a newer release.
export const topologyMigrationAudit = {
  "0020_global_control_plane_regional_cells.sql": [
    "d9bf462de4048b7314096062d655f2b8909319316355a46cf7f3db63d7c6fd66",
    "authfn_region_profiles workspace_placements resource_routing_directory permission_directory_records workspace_routing_nonces public_skill_projections workspace_migration_runs control_plane_audit_events control_plane_outbox regional_projection_outbox skills skill_versions skill_version_files skill_contexts context_knowledge_revisions context_notes context_note_revisions amendment_reviews audit_events analytics_daily analytics_daily_summary analytics_daily_dimensions analytics_rollup_runs idempotency_records",
  ],
  "0021_authfn_identity_placement.sql": [
    "a63a60e589fcb0768846b14fd5a512a7be2caaf3a740e5c7c0026bad163c258d",
    "authfn_identity_placements",
  ],
  "0022_global_public_stats_projection.sql": [
    "4ae9f12ba8d86b93c06157d1c2bfc51ce22c72f8749a5717a56b362b1ab5c5ea",
    "public_stats_counters public_stats_projection_events",
  ],
  "0023_control_initial_workspace_placements.sql": [
    "a1bab2eb825be4c4c277c661e08b7fade3a0d67e81ce5ab43179d67e4f3c84f7",
    "workspace_placements",
  ],
  "0024_regional_workspace_migration_cleanup.sql": [
    "fedf31c3d504f0723ec42b19f67d6bc2cc65904726d37556270eab7a64898eab",
    "regional_projection_outbox",
  ],
  "0025_control_projection_ordering.sql": [
    "e68d5e0c384cee8dda6e9e08fd38bd2fbfac2c83cb78c9103c9d004bab41bfb9",
    "public_skill_projections",
  ],
  "0026_control_topology_cutover_fence.sql": [
    "00bd6e74471614c431ae9330b2cdab64ea3331beed1e8a8afd5df8c7dbd6f349",
    "topology_cutover_state",
  ],
  "0027_control_projection_workspace_slug.sql": [
    "b9b437e5f2b96c90b2cca8c97a10ce9d98bcb5b88d7c8bc958a1706165085a01",
    "public_skill_projections",
  ],
  "0028_regional_published_row_updates.sql": [
    "7db9a1590f8e103c09104af362ae706fc25910637562f61a827850b5b6e676d2",
    "skill_versions",
  ],
  "0029_regional_workspace_migration_fence.sql": [
    "81759e98c56b8280c16d26b86705218b2c332d8eecbb8becca86e29db5f01767",
    "regional_workspace_migration_fences",
  ],
  "0030_regional_workspace_migration_outbox_drain.sql": [
    "2a905a8d653d3568d3c5feff331a4316a383902d7723e6576a2753e77a058aee",
    "regional_projection_outbox regional_workspace_migration_fences",
  ],
  "0031_datafn_internal_workspace_migration_fence.sql": [
    "8b9b3be04022593c74a7495cde2b1ce225026957c3f0118ffda0e28bd3d1698e",
    "regional_workspace_migration_fences",
  ],
  "0032_control_public_skill_heads.sql": [
    "168a6776d36a4081c84eca6e559e5756ab6cf2f68ab861ff8e1f13ea08b23591",
    "public_skill_projection_heads",
  ],
  "0033_regional_projection_sequences.sql": [
    "d3e6608b550b5691ebbab4c425928a36ab1ada173207802a936ff263d9173f34",
    "regional_projection_sequences regional_workspace_migration_fences",
  ],
  "0034_control_public_stats_checkpoints.sql": [
    "28bc86afc5de9238fd06c0ec04078f23d9f22b38824a1948e641a3e9e925e1c7",
    "public_stats_projection_checkpoints public_stats_projection_events",
  ],
  "0035_control_cutover_workspace_creation_fence.sql": [
    "9fbd16b6ea8d04509b8a52a20d75ab2fc1caea1e4ce8767e2a3e84ad9bdcc5d6",
    "workspaces",
  ],
  "0036_control_steady_state_workspace_placement.sql": [
    "fe5d1b6a0adea8b731cedff3f916477c60ad8ca17a7e7e79c3d792c890caea55",
    "workspaces",
  ],
  "0037_regional_workspace_generation_fence.sql": [
    "955d31a97c468538f8e1d7cae9a1e0bd46d738b311a6ec67b9b971fb4349fcc7",
    "regional_workspace_migration_fences",
  ],
  "0038_multi_region_safety_hardening.sql": [
    "19ace30edd973f2ab1781bfed7ee2ebf80e11fcf35fa50e9318fc01ae9ae5f2a",
    "workspace_regions workspace_placements public_skill_projection_heads workspaces",
  ],
  "0039_regional_generation_safety_hardening.sql": [
    "7af53c3807e3da8cb2ad6e89aaa0b13c928391fa1b7f306a6cddce1794dd25fe",
    "regional_projection_outbox regional_workspace_migration_fences",
  ],
  "0040_control_plane_safety_followup.sql": [
    "0424967954820ef1facc3fb5a8df4c1b521abeea524dc3df88c9236a313781d8",
    "public_skill_projection_heads",
  ],
  "0041_regional_fence_lock_followup.sql": [
    "8be2bf6ec956089818fb8345f9ff2ccbce3b9844155c58529c03ec7856714e28",
    "regional_workspace_migration_fences",
  ],
  "0042_control_outbox_cutover_fence_followup.sql": [
    "d3d9c8bb363c0eb26ced1a9daa13e95e68b5f8767c5063cfaedcfa294757e6ba",
    "control_plane_outbox",
  ],
  "0043_control_placement_region_integrity_followup.sql": [
    "e018ccc5c56eff432246686ea6a24b85cbda5c79bbe49fedb753159e1ce79979",
    "workspace_placements workspace_regions",
  ],
  "0044_regional_remove_control_seed.sql": [
    "651af1585ec265b174155a87c10a884e7e1005b2cbeea5f07dc430790e87307b",
    "public_stats_counters",
  ],
  "0045_control_upgrade_fence_reconciliation.sql": [
    "b2e0ae9274cfd2c1e9d74a48bd061be64c1e9adc9816aa23751b966c30ae8cda",
    "regional_workspace_migration_fences",
  ],
  "0046_control_audit_read_retention.sql": [
    "41bc207a98599dfe0f1858438443e467bc031d5ba20b94ceb3420b5b373c5e38",
    "control_plane_audit_events",
  ],
  "0047_control_audit_retention_order.sql": [
    "5eff8573608f26f835cd10c3ce0d9b6bafa510d7516c1a44aa4d1f7303b94643",
    "control_plane_audit_events",
  ],
  "0048_regional_skill_composition.sql": [
    "c0008f633a7c315d9beb5166bc6d479daf51885e0dc704106e870b64df7badf6",
    "skill_version_compositions skill_version_dependencies skill_version_lifecycle skill_verification_runs skill_verification_claim_results",
  ],
  "0049_control_public_skill_lifecycle.sql": [
    "be64652b593804c59b17f05787c949f1aa9eea39def7425b3100fce9bdd875ac",
    "public_skill_version_lifecycle",
  ],
  "0050_regional_verification_immutability.sql": [
    "b788f27c388c87303979154343f767dd65f9f3918bcb29f719cb51b049002e4e",
    "skill_verification_runs skill_verification_claim_results",
  ],
  "0051_control_composition_visibility.sql": [
    "b4b428b9384b6b2b188b028d48adfc534ac837522eda98ffa3470c4436c00743",
    "public_skill_version_lifecycle",
  ],
  "0052_regional_skill_groups.sql": [
    "ff7706f2af7b107733c78280ec02e6f905e6214cee1afdd95f78a5b5ff14f5b9",
    "skill_groups skill_group_skills skill_group_members",
  ],
  "0053_regional_git_sources.sql": [
    "352c51bb8a73e9df30b2966e4e37e02db862851c3eab39cd3594423c20ea0be9",
    "skill_sources skill_source_runs skill_source_bindings skill_version_git_provenance",
  ],
  "0054_regional_artifact_kind.sql": [
    "cd831c25242d24f4ac6ba883bc2d9ea4cdebf6eeae51f44318e93477f7272501",
    "skills public_stats_counters",
  ],
  "0055_regional_background_jobs.sql": [
    "5f3ee92704a65e7f06958b1ae650b66b9c33c142519a5033d268f623abcaafba",
    "background_jobs",
  ],
  "0056_regional_github_installations.sql": [
    "84948772b7d832da247b2ffba30aa94ac2ab7e0e4d1c4f1d2ce0db4288ca444a",
    "github_installations github_installation_states skill_sources",
  ],
  "0057_control_authfn_otp_email_index.sql": [
    "26e6c4ae84cc0bea908b482a84f1ac9afc570168bf42d6f50aca9d99036de0ea",
    "authfn_otp_challenges",
  ],
  "0058_control_signup_from.sql": [
    "6fd09d31c63ef569ff3c7a8d8a1cf6b72c25b0abde966827c744d85c27a396ae",
    "workspaces",
  ],
  "0059_control_atomic_kv.sql": [
    "56e25ee95450f0f4c07c01a496068138861f263bdca3f32b56fa12d961dceb32",
    "sf_kv api_rate_limits",
  ],
  "0060_regional_git_binding_status.sql": [
    "501b4bd2d0dbb8af1d04bb3d3495309d36ff1a4f0da2aa782b13ad7cfacb4275",
    "skill_source_bindings",
  ],
  "0061_control_entry_from.sql": [
    "e67dccd6fe3a186957fcb01c15f195e961ce1335bdd3e9f098d0bfb4fc5a09ab",
    "workspaces",
  ],
  "0062_control_oauth_provider.sql": [
    "04f9af9934b3ae67a18d94594680792ff89fc09a35d4ddb0a4619ba1ddd0ec03",
    "authfn_oauth_provider_grants authfn_oauth_provider_codes authfn_oauth_provider_tokens authfn_oauth_provider_consents authfn_oauth_provider_disconnects authfn_oauth_provider_clients authfn_oauth_provider_document_clients authfn_oauth_provider_registration_events authfn_oauth_provider_device_codes authfn_oauth_provider_events oauth_consent_requests",
  ],
  "0063_control_oauth_cutover.sql": [
    "808b386c03f66d93607f7ce456dc295656f40b25d7609712bd6a2bc79cbbe3e5",
    "authfn_oauth_clients authfn_oauth_authorization_requests authfn_oauth_consents authfn_oauth_authorization_codes authfn_oauth_refresh_tokens authfn_oauth_access_tokens",
  ],
  "0064_regional_publishing_rule.sql": [
    "eafb5080cd9254e6a7c1568a7a3a03d09fd0902881aa4c3427376e43e9993e31",
    "workspace_publishing_rules amendment_reviews",
  ],
  "0065_control_policy_scope.sql": [
    "80760062ea48552ed4fca289a03ba11eda823d6d4a4f29026187e20e7e976d8a",
    "service_principals",
  ],
  "0066_regional_outdated_reviews.sql": [
    "d2797e57e65d4388b129bcbc6088db47f96fa80913002539b638b5fd25ecaee4",
    "regional_workspace_migration_fences skill_versions amendment_reviews",
  ],
  "0067_regional_review_notices.sql": [
    "21030b880eb72d9a78efff7cda81dab215989e38f921ba0c29272f836bea442b",
    "workspace_review_notices review_notice_deliveries",
  ],
  "0068_control_kept_topology_tables.sql": [
    "ad19d62936412cea17ac882772bf2f4e78f23d5ced588d78ec0cbc92e7a2bcba",
    "topology_cutover_state",
  ],
  "0069_control_kv_expiry_index.sql": [
    "8a7b023e62c1dd073d7bbc34b9a6135915e2058811574866abeb7aa61ea7ae0b",
    "sf_kv",
  ],
};

// Full column sets of tables created by the audited migrations. The move
// carries the pre-existing column sets and verifies the additions separately.
export const addedTableColumns = {
  authfn_identity_placements:
    "epoch identity_key moving_to_region_id previous_region_id region_id state updated_at",
  authfn_oauth_provider_clients: "created_at id name redirect_uris",
  authfn_oauth_provider_codes:
    "claim_id client_id code_challenge code_hash consumed_at created_at expires_at grant_id id redirect_uri resource scopes user_id",
  authfn_oauth_provider_consents:
    "client_id created_at generation id resource scopes user_id",
  authfn_oauth_provider_device_codes:
    "claim_id client_id consumed_at created_at decided_at decision decision_claim_id device_code_hash expires_at grant_id id interval poll_claim prune_key resource scopes user_code_hash user_id",
  authfn_oauth_provider_disconnects:
    "client_id created_at generation id resource updated_at user_id",
  authfn_oauth_provider_document_clients: "claim_id fetched_at id name redirect_uris",
  authfn_oauth_provider_events:
    "claim_id client_id committed_at created_at grant_id id kind occurred_at resource token_kind user_id witness_field witness_id witness_model",
  authfn_oauth_provider_grants:
    "claim_id client_id created_at id resource revoked_at revoked_reason scopes updated_at user_id",
  authfn_oauth_provider_registration_events: "created_at id ip_key kind window_id",
  authfn_oauth_provider_tokens:
    "claim_id client_id created_at expires_at grant_id id issuing_claim_id kind placement_retired_index_id resource revoked_at rotated_at scopes source_id token_hash user_id",
  authfn_region_profiles: "authority created_at domain id region_id updated_at user_id",
  background_jobs:
    "attempts completed_at created_at id idempotency_key kind last_error lease_expires_at lease_owner payload run_after state updated_at workspace_id",
  control_plane_audit_events:
    "action actor_id actor_type channel event_type id metadata occurred_at outcome request_id resource_id resource_type retention_class user_id workspace_id",
  control_plane_outbox:
    "created_at event_type id payload processed_at sequence workspace_id",
  github_installation_states: "consumed_at expires_at nonce workspace_id",
  github_installations:
    "account_login account_type bound_by checked_at created_at installation_id removed_at repository_selection suspended_at updated_at workspace_id",
  oauth_consent_requests:
    "consumed_at created_at expires_at id params request_hash user_id",
  permission_directory_records: "expires_at indexes key updated_at value",
  public_skill_projection_heads:
    "current_version_id projection_sequence skill_id state updated_at workspace_id",
  public_skill_projections:
    "digest document object_key projection_sequence published_at search_text semantic_version skill_id skill_slug state unpublished_at updated_at version_id workspace_id workspace_slug",
  public_skill_version_lifecycle:
    "deprecated_at reason revoked_at updated_at version_id withdrawn_sequence workspace_id",
  public_stats_projection_checkpoints: "fencing_epoch sequence updated_at workspace_id",
  public_stats_projection_events:
    "applied_at event_id event_type fencing_epoch sequence workspace_id",
  regional_projection_outbox:
    "attempts claim_token claimed_at created_at event_type fencing_epoch id last_error payload processed_at sequence workspace_id",
  regional_projection_sequences: "last_sequence updated_at workspace_id",
  regional_workspace_migration_fences:
    "active_epoch fenced_at source_epoch workspace_id",
  resource_routing_directory: "resource_id resource_type state updated_at workspace_id",
  review_notice_deliveries: "batch_id created_at review_id sent_at state workspace_id",
  sf_kv: "cas_applied expires_at key value",
  skill_group_members: "created_at group_id user_id workspace_id",
  skill_group_skills: "created_at group_id skill_id workspace_id",
  skill_groups:
    "archived_at created_at creation_hash description id name revision updated_at workspace_id",
  skill_source_bindings:
    "base_version_id disconnected_at id last_commit_sha last_digest last_version_id skill_id skill_path source_id status updated_at workspace_id",
  skill_source_runs:
    "applied_at applied_revision commit_sha created_at failure_message id plan results source_id source_revision status workspace_id",
  skill_sources:
    "archived_at created_at creation_hash github_installation_id id ref ref_policy repository_url revision skill_path sync_expires_at sync_token updated_at workspace_id",
  skill_verification_claim_results:
    "evidence explanation namespaced_claim_id originating_version_id run_id status workspace_id",
  skill_verification_runs:
    "agent closure_digest commit_sha completed_at environment evidence_manifest_digest executor_actor_id expires_at id model plan repository started_at status verifier_actor_id verifier_actor_type version_id workspace_id",
  skill_version_compositions:
    "dependency_closure_digest dependency_lock format_version version_id workspace_id",
  skill_version_dependencies:
    "alias child_version_id edge node ordinal parent_version_id root_version_id workspace_id",
  skill_version_git_provenance:
    "bundle_digest commit_sha imported_at repository_url run_id skill_path source_id version_id workspace_id",
  skill_version_lifecycle: "deprecated_at reason revoked_at version_id workspace_id",
  topology_cutover_state:
    "completed_at database_fingerprints id kept_tables kept_tables_comparison kept_tables_removed_at source_commit started_at state target_region_id updated_at",
  workspace_migration_runs:
    "completed_at evidence final_epoch id phase recovery_fence source_epoch source_region_id started_at status target_region_id updated_at workspace_id",
  workspace_placements:
    "cache_expires_at created_at destination_ref epoch migration moving_to_region_id previous_region_id region_id state updated_at workspace_id",
  workspace_publishing_rules:
    "credential_ids daily_limit max_bump new_skill_policy updated_at updated_by workspace_id",
  workspace_regions: "enabled region_id updated_at",
  workspace_review_notices:
    "active_since member_ids recipients updated_at updated_by workspace_id",
  workspace_routing_nonces: "expires_at nonce",
};

export const addedColumns = {
  amendment_reviews: { decision_detail: null },
  public_skill_version_lifecycle: { withdrawn_sequence: null },
  skills: { kind: "skill" },
  workspaces: { signup_from: null, entry_from: null },
  authfn_oauth_clients: { revoked_at: null },
};

export const oauthCutoverColumns = {
  authfn_oauth_clients: "revoked_at",
  authfn_oauth_consents: "revoked_at",
  authfn_oauth_access_tokens: "revoked_at",
  authfn_oauth_refresh_tokens: "revoked_at",
  authfn_oauth_authorization_requests: "consumed_at",
  authfn_oauth_authorization_codes: "consumed_at",
};

export function assertAuditedMigrations(migrations) {
  const audited = migrations.filter(({ id }) => id.slice(0, 4) >= "0020");
  if (audited.length !== Object.keys(topologyMigrationAudit).length) {
    throw new Error("TOPOLOGY_COMPARISON_MIGRATIONS_NOT_AUDITED");
  }
  for (const { id, sha256, sql } of audited) {
    const entry = topologyMigrationAudit[id];
    if (entry?.[0] !== sha256) {
      throw new Error("TOPOLOGY_COMPARISON_MIGRATIONS_NOT_AUDITED");
    }
    const declared = new Set(entry[1].split(" "));
    for (const match of sql.matchAll(
      /^\s*(?:CREATE TABLE(?: IF NOT EXISTS)?|ALTER TABLE|INSERT INTO|UPDATE|DELETE FROM) ([a-z_]+)\b/gimu,
    )) {
      if (!declared.has(match[1])) {
        throw new Error(`TOPOLOGY_COMPARISON_MIGRATION_TABLE_NOT_AUDITED:${match[1]}`);
      }
    }
  }
}

export function cannotCheck(table, reason) {
  return new Error(
    `Cannot be checked (${table}): ${reason}. Start a fresh comparison run from the verified state before the move.`,
  );
}

export function assertWorkspaceMigrationRuns(
  runs,
  placements,
  timeInMove,
  afterRollback,
) {
  const byWorkspace = Map.groupBy(runs, (row) => row.workspace_id);
  const cannot = (reason) => cannotCheck("workspace_migration_runs", reason);
  for (const placement of placements) {
    const rows = byWorkspace.get(placement.workspace_id) ?? [];
    byWorkspace.delete(placement.workspace_id);
    const drills = rows.filter((row) => row.phase === "rollback-drill");
    const completed = rows.filter((row) => row.phase === "complete");
    const failures = rows.filter((row) => row.phase === "rollback");
    if (failures.length > 1 || rows.length !== drills.length + completed.length + failures.length) {
      throw cannot("an extra migration attempt has no independently checkable history");
    }
    if (completed.length !== 1) throw cannot("expected one completed run");
    if (drills.length !== 1) throw cannot("expected one rollback drill");
    const [drill] = drills;
    const [run] = completed;
    const timing = (row) =>
      timeInMove(row.started_at) &&
      timeInMove(row.completed_at) &&
      row.updated_at === row.completed_at &&
      Date.parse(row.started_at) <= Date.parse(row.completed_at);
    const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
    const [failure] = failures;
    const retry = failure && new RegExp(`^workspace-migration:${uuid}$`, "u").test(failure.id) &&
      failure.source_region_id === "legacy" && failure.target_region_id === placement.region_id &&
      failure.status === "failed" && failure.source_epoch === drill.final_epoch &&
      failure.final_epoch === null && failure.recovery_fence === failure.source_epoch &&
      timing(failure) && Date.parse(drill.completed_at) <= Date.parse(failure.started_at) &&
      Date.parse(failure.completed_at) <= Date.parse(run.started_at) &&
      failure.evidence?.errorCode === "DATAFN_MIGRATION_ROLLED_BACK" &&
      failure.evidence.rollbackRequired === true && Object.keys(failure.evidence).length === 2 &&
      BigInt(failure.source_epoch) + 3n <= BigInt(run.source_epoch);

    if (
      !new RegExp(`^rollback-drill:${uuid}$`, "u").test(drill.id) ||
      !new RegExp(`^workspace-migration:${uuid}$`, "u").test(run.id) ||
      drill.status !== "rolled_back" ||
      run.status !== "completed" ||
      drill.source_region_id !== "legacy" ||
      run.source_region_id !== "legacy" ||
      drill.target_region_id !== placement.region_id ||
      run.target_region_id !== placement.region_id ||
      drill.recovery_fence !== drill.final_epoch ||
      run.recovery_fence !== run.source_epoch ||
      (failure ? !retry : drill.final_epoch !== run.source_epoch) ||
      run.final_epoch !== placement.epoch ||
      BigInt(drill.source_epoch) + 3n > BigInt(run.source_epoch) ||
      BigInt(run.source_epoch) + 3n > BigInt(run.final_epoch) ||
      !timing(drill) ||
      !timing(run) ||
      drill.started_at !== drill.completed_at ||
      Date.parse(drill.completed_at) > Date.parse(run.started_at) ||
      drill.evidence?.rollbackTested !== true ||
      Object.keys(drill.evidence).length !== 1 ||
      !afterRollback(run, placement, drill)
    ) {
      throw cannot("the drill or completed run does not match the move evidence");
    }
  }
  if (byWorkspace.size > 0) throw cannot("a run has no matching workspace");
}
