import {
  pgTable,
  text,
  bigint,
  integer,
  timestamp,
  jsonb,
  uniqueIndex,
  foreignKey,
  index,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { skills, skillVersions } from "./domain.js";
const utc = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
export const skillSources = pgTable(
  "skill_sources",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    repositoryUrl: text("repository_url").notNull(),
    ref: text("ref").notNull(),
    refPolicy: text("ref_policy").notNull(),
    skillPath: text("skill_path"),
    revision: integer("revision").notNull().default(1),
    archivedAt: utc("archived_at"),
    syncToken: text("sync_token"),
    syncExpiresAt: utc("sync_expires_at"),
    creationHash: text("creation_hash").notNull(),
    createdAt: utc("created_at").notNull().defaultNow(),
    updatedAt: utc("updated_at").notNull().defaultNow(),
    githubInstallationId: bigint("github_installation_id", { mode: "number" }),
  },
  (t) => [
    uniqueIndex("skill_sources_workspace_id_unique").on(t.workspaceId, t.id),
    check("skill_sources_ref_policy_check", sql`${t.refPolicy} IN ('track','pin')`),
    check(
      "skill_sources_github_installation_id_check",
      sql`${t.githubInstallationId} > 0`,
    ),
    index("skill_sources_github_installation_idx")
      .on(t.workspaceId, t.githubInstallationId)
      .where(sql`${t.githubInstallationId} IS NOT NULL`),
  ],
);
export const skillSourceRuns = pgTable(
  "skill_source_runs",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    sourceId: text("source_id").notNull(),
    sourceRevision: integer("source_revision").notNull(),
    commitSha: text("commit_sha").notNull(),
    plan: jsonb("plan").notNull(),
    results: jsonb("results").notNull().default([]),
    failureMessage: text("failure_message"),
    appliedRevision: integer("applied_revision"),
    status: text("status").notNull().default("preview"),
    createdAt: utc("created_at").notNull().defaultNow(),
    appliedAt: utc("applied_at"),
  },
  (t) => [
    uniqueIndex("skill_source_runs_workspace_id_unique").on(t.workspaceId, t.id),
    // Provenance references a run together with the source that owns it.
    uniqueIndex("skill_source_runs_workspace_id_source_unique").on(
      t.workspaceId,
      t.id,
      t.sourceId,
    ),
    foreignKey({
      columns: [t.workspaceId, t.sourceId],
      foreignColumns: [skillSources.workspaceId, skillSources.id],
    }),
    index("skill_source_runs_recent_idx").on(
      t.workspaceId,
      t.sourceId,
      t.createdAt.desc(),
    ),
    check("skill_source_runs_plan_check", sql`jsonb_typeof(${t.plan}) = 'array'`),
    check(
      "skill_source_runs_plan_size_check",
      sql`jsonb_array_length(${t.plan}) <= 64`,
    ),
    check(
      "skill_source_runs_status_check",
      sql`${t.status} IN ('preview','partial','complete')`,
    ),
    check("skill_source_runs_commit_sha_check", sql`${t.commitSha} ~ '^[a-f0-9]{40}$'`),
  ],
);
export const skillSourceBindings = pgTable(
  "skill_source_bindings",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    sourceId: text("source_id").notNull(),
    skillPath: text("skill_path").notNull(),
    skillId: text("skill_id").notNull(),
    lastCommitSha: text("last_commit_sha"),
    lastDigest: text("last_digest"),
    lastVersionId: text("last_version_id"),
    baseVersionId: text("base_version_id"),
    disconnectedAt: utc("disconnected_at"),
    status: text("status").notNull().default("bound"),
    updatedAt: utc("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "skill_source_bindings_status_check",
      sql`${t.status} IN ('bound', 'imported', 'pending_review', 'unchanged', 'missing', 'conflict', 'invalid', 'disconnected')`,
    ),
    uniqueIndex("skill_source_bindings_workspace_skill_unique")
      .on(t.workspaceId, t.skillId)
      .where(sql`${t.disconnectedAt} IS NULL`),
    // Disconnected rows are retained mapping history; one path is active at a time.
    uniqueIndex("skill_source_bindings_active_path_unique")
      .on(t.sourceId, t.skillPath)
      .where(sql`${t.disconnectedAt} IS NULL`),
    foreignKey({
      columns: [t.workspaceId, t.sourceId],
      foreignColumns: [skillSources.workspaceId, skillSources.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.skillId],
      foreignColumns: [skills.workspaceId, skills.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.lastVersionId],
      foreignColumns: [skillVersions.workspaceId, skillVersions.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.baseVersionId],
      foreignColumns: [skillVersions.workspaceId, skillVersions.id],
    }),
  ],
);
export const skillVersionGitProvenance = pgTable(
  "skill_version_git_provenance",
  {
    versionId: text("version_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    sourceId: text("source_id").notNull(),
    runId: text("run_id").notNull(),
    repositoryUrl: text("repository_url").notNull(),
    commitSha: text("commit_sha").notNull(),
    skillPath: text("skill_path").notNull(),
    bundleDigest: text("bundle_digest").notNull(),
    importedAt: utc("imported_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("skill_version_git_provenance_run_skill_unique").on(
      t.runId,
      t.skillPath,
    ),
    foreignKey({
      columns: [t.workspaceId, t.sourceId],
      foreignColumns: [skillSources.workspaceId, skillSources.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.runId, t.sourceId],
      foreignColumns: [
        skillSourceRuns.workspaceId,
        skillSourceRuns.id,
        skillSourceRuns.sourceId,
      ],
    }),
    foreignKey({
      columns: [t.workspaceId, t.versionId],
      foreignColumns: [skillVersions.workspaceId, skillVersions.id],
    }),
    check(
      "skill_version_git_provenance_commit_sha_check",
      sql`${t.commitSha} ~ '^[a-f0-9]{40}$'`,
    ),
  ],
);
export const gitSourceSchema = {
  skill_sources: skillSources,
  skill_source_runs: skillSourceRuns,
  skill_source_bindings: skillSourceBindings,
  skill_version_git_provenance: skillVersionGitProvenance,
};
