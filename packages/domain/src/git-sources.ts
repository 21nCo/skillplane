import { assertGitSourceLease, PREVIEW_CHANGED } from "./git-provenance.js";
import type { Pool, PoolClient } from "pg";
import { authorize } from "./authorization.js";
import { DomainError } from "./errors.js";
import type { Principal } from "./principal.js";
import { hashIdempotentRequest, validateIdempotencyKey } from "./idempotency.js";
import { withDomainTransaction } from "./transactions.js";
import { insertPrincipalAudit } from "./mutation-audit.js";
import type { SkillService, SkillVisibility } from "./skills.js";
import type { SkillVersionService } from "./skill-versions.js";
import {
  gitSourceConfig,
  PublicGitHubSourceProvider,
  type GitSourceConfig,
  type GitSourceProvider,
} from "./git-source-provider.js";
import { GitHubAuthFailedError, isGitHubAuthFailed } from "./github-app.js";
interface Mutation {
  principal: Principal;
  requestId: string;
  fencingEpoch?: number;
}
interface SourceRow {
  id: string;
  workspace_id: string;
  repository_url: string;
  ref: string;
  ref_policy: "track" | "pin";
  skill_path: string | null;
  revision: number;
  archived_at: Date | null;
  creation_hash: string;
  sync_token: string | null;
  sync_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
  auth_failed: boolean;
  github_installation_id: string | null;
}
// GitHub authentication state of a source, derived from the latest of the
// source's auth_failed, previewed and synced audit events (ordered by when a
// private source's preview or apply asked GitHub, `observedFrom`, else when
// recorded): a revoked-access
// marker (from a preview or apply, or from unbinding the source's GitHub App
// installation) holds until the next successful preview or apply. A source
// whose installation is unbound, removed or suspended is auth_failed anyway.
export type GitSourceAuthStatus = "ok" | "auth_failed";
const SOURCE_COLUMNS = `s.*, (COALESCE((SELECT e.event_type='skill_source.auth_failed' FROM audit_events e WHERE e.workspace_id=s.workspace_id AND e.resource_type='skill_source' AND e.resource_id=s.id AND e.event_type IN ('skill_source.auth_failed','skill_source.previewed','skill_source.synced') ORDER BY COALESCE((e.metadata->>'observedFrom')::timestamptz,e.occurred_at) DESC,e.occurred_at DESC,e.id DESC LIMIT 1),false) OR (s.github_installation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM github_installations g WHERE g.workspace_id=s.workspace_id AND g.installation_id=s.github_installation_id AND g.removed_at IS NULL AND g.suspended_at IS NULL))) AS auth_failed`;
export interface GitSource {
  id: string;
  workspaceId: string;
  repositoryUrl: string;
  ref: string;
  refPolicy: "track" | "pin";
  path: string | null;
  revision: number;
  archivedAt: string | null;
  updatedAt: string;
  authStatus: GitSourceAuthStatus;
  /** The bound GitHub App installation a private source reads through. */
  installationId: number | null;
}
// Active bindings per source; repository-wide discovery is bounded to the same
// count, so a stored plan holds at most twice this many entries.
const MAX_BINDINGS = 32,
  MAX_PLAN_MESSAGE = 500,
  AWAITING_REVIEW = "The imported candidate is awaiting review",
  PUBLISHED_WHILE_PENDING =
    "Upstream matches the published version; the imported candidate is still awaiting review";
// Bindings use the same skill-directory form as source configuration and discovery.
function bindingPath(path: string) {
  const normalized = gitSourceConfig({
    repositoryUrl: "https://github.com/owner/repo",
    path,
  }).path;
  if (normalized === null)
    throw new DomainError("VALIDATION_FAILED", "Binding path is required", 400);
  return normalized;
}
// Absent or null reads a public repository anonymously.
function sourceInstallationId(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new DomainError("VALIDATION_FAILED", "Invalid GitHub App installation", 400, {
      field: "installationId",
    });
  return value;
}
function record(r: SourceRow): GitSource {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    repositoryUrl: r.repository_url,
    ref: r.ref,
    refPolicy: r.ref_policy,
    path: r.skill_path,
    revision: r.revision,
    archivedAt: r.archived_at?.toISOString() ?? null,
    updatedAt: r.updated_at.toISOString(),
    authStatus: r.auth_failed ? "auth_failed" : "ok",
    installationId:
      r.github_installation_id === null ? null : Number(r.github_installation_id),
  };
}
interface Binding {
  id: string;
  skill_path: string;
  skill_id: string;
  last_commit_sha: string | null;
  last_digest: string | null;
  last_version_id: string | null;
  base_version_id: string | null;
  status: string;
  current_published_version_id: string | null;
  archived_at: Date | null;
  slug: string;
  name: string;
  current_digest: string | null;
  visibility: SkillVisibility;
  disconnected_at: Date | null;
}
export interface GitPlanEntry {
  path: string;
  slug: string | null;
  digest: string | null;
  action: "added" | "changed" | "unchanged" | "missing" | "conflict" | "invalid";
  skillId: string | null;
  baseVersionId: string | null;
  bindingVersionId: string | null;
  // A pending imported candidate from this source path with identical content,
  // which apply binds instead of creating another version.
  candidateVersionId?: string | null;
  // The prepared (lock-included) digest that decided this action, when preview
  // could prepare it. Apply re-prepares and imports, reuses or converges only
  // if it still matches; additions resolve their lock at apply.
  preparedDigest?: string | null;
  message: string | null;
}
export interface GitApplyResult {
  path: string;
  status: string;
  skillId: string | null;
  versionId: string | null;
  message: string | null;
}
interface RunRow {
  id: string;
  workspace_id: string;
  source_id: string;
  source_revision: number;
  failure_message: string | null;
  applied_revision: number | null;
  commit_sha: string;
  plan: GitPlanEntry[];
  results: GitApplyResult[];
  status: "preview" | "partial" | "complete";
  created_at: Date;
  applied_at: Date | null;
}
function runRecord(r: RunRow) {
  return {
    id: r.id,
    commitSha: r.commit_sha,
    plan: r.plan,
    results: r.results,
    status: r.status,
    failureMessage: r.failure_message,
    createdAt: r.created_at.toISOString(),
    appliedAt: r.applied_at?.toISOString() ?? null,
  };
}
/**
 * Manages a workspace's Git sources: their settings, the skills bound to their
 * directories, and the previews and applies that import from them.
 */
export class GitSourceService {
  constructor(
    private readonly pool: Pool,
    private readonly skills: SkillService,
    private readonly versions: SkillVersionService,
    private readonly provider: GitSourceProvider = new PublicGitHubSourceProvider(),
    // Reads a private source through its installation; null when the GitHub
    // App is not configured in this deployment.
    private readonly installationProvider:
      ((installationId: number) => GitSourceProvider) | null = null,
  ) {}
  // A source with an installation reads only while that installation is
  // bound to the workspace and neither removed nor suspended on GitHub.
  private async providerFor(s: GitSource): Promise<GitSourceProvider> {
    if (s.installationId === null) return this.provider;
    const bound = await this.pool.query(
      "SELECT 1 FROM github_installations WHERE workspace_id=$1 AND installation_id=$2 AND removed_at IS NULL AND suspended_at IS NULL",
      [s.workspaceId, s.installationId],
    );
    if (!bound.rowCount) throw new GitHubAuthFailedError();
    if (!this.installationProvider)
      throw new DomainError(
        "SERVICE_UNAVAILABLE",
        "The GitHub App is not configured for this deployment",
        503,
      );
    return this.installationProvider(s.installationId);
  }
  private transaction<T>(m: Mutation, fn: (client: PoolClient) => Promise<T>) {
    return withDomainTransaction(this.pool, m.requestId, ({ client }) => fn(client), {
      fencingEpoch: m.fencingEpoch,
    });
  }
  private async audit(
    c: PoolClient,
    m: Mutation,
    id: string,
    event: string,
    metadata: Record<string, unknown> = {},
  ) {
    await insertPrincipalAudit(c, m.principal, {
      eventType: `skill_source.${event}`,
      action: "workspace:update",
      requestId: m.requestId,
      resourceType: "skill_source",
      resourceId: id,
      metadata,
    });
  }
  // Revoked GitHub App access leaves one machine-readable, source-scoped
  // marker in its own transaction, without touching the source row, its
  // bindings, versions or skills. get and list derive authStatus from it (see
  // SOURCE_COLUMNS). A failed
  // marker write never masks the typed auth_failed error. An apply writes it
  // only while it still holds its lease (see apply).
  private authFailedAudit(
    c: PoolClient,
    m: Mutation,
    sourceId: string,
    observedFrom?: string,
  ) {
    return insertPrincipalAudit(c, m.principal, {
      eventType: "skill_source.auth_failed",
      action: "workspace:update",
      outcome: "error",
      requestId: m.requestId,
      resourceType: "skill_source",
      resourceId: sourceId,
      metadata: { reason: "auth_failed", ...(observedFrom ? { observedFrom } : {}) },
    });
  }
  // A preview marks the source only at the revision it started from: once
  // the source changed (an unbind fences it with a new revision), a stale
  // failure must not mark it. A private source's marker carries when its
  // preview asked GitHub (`observedFrom`), so it never outranks a preview
  // that asked later, whichever commits first (see SOURCE_COLUMNS).
  private async markAuthFailed(
    m: Mutation,
    sourceId: string,
    revision: number,
    observedFrom: string | undefined,
  ) {
    await this.transaction(m, async (c) => {
      const current = await c.query(
        "SELECT 1 FROM skill_sources WHERE workspace_id=$1 AND id=$2 AND revision=$3 FOR UPDATE",
        [m.principal.workspaceId, sourceId, revision],
      );
      if (current.rowCount) await this.authFailedAudit(c, m, sourceId, observedFrom);
    }).catch(() => undefined);
  }
  // The database time, taken right before a private source's preview asks
  // GitHub through its installation.
  private async observedFrom(s: GitSource): Promise<string | undefined> {
    if (s.installationId === null) return undefined;
    return (
      await this.pool.query<{ now: string }>("SELECT clock_timestamp()::text AS now")
    ).rows[0]?.now;
  }
  private async row(
    p: Principal,
    id: string,
    c: Pool | PoolClient = this.pool,
    lock = false,
  ) {
    authorize(p, "skills:read");
    const r = await c.query<SourceRow>(
      `SELECT ${SOURCE_COLUMNS} FROM skill_sources s WHERE s.workspace_id=$1 AND s.id=$2 ${lock ? "FOR UPDATE OF s" : ""}`,
      [p.workspaceId, id],
    );
    if (!r.rows[0]) throw new DomainError("NOT_FOUND", "Source was not found", 404);
    return r.rows[0];
  }
  /** Pages sources within the workspace using the last returned source ID as the cursor. */
  async list(p: Principal, cursor: string | null = null) {
    authorize(p, "skills:read");
    if (cursor && cursor.length > 200)
      throw new DomainError("VALIDATION_FAILED", "Invalid source cursor", 400);
    const r = await this.pool.query<SourceRow>(
      `SELECT ${SOURCE_COLUMNS} FROM skill_sources s WHERE s.workspace_id=$1 AND ($2::text IS NULL OR s.id>$2) ORDER BY s.id LIMIT 51`,
      [p.workspaceId, cursor],
    );
    return {
      sources: r.rows.slice(0, 50).map(record),
      nextCursor: r.rows.length > 50 ? (r.rows[49]?.id ?? null) : null,
    };
  }
  /** Returns a workspace source with its retained bindings and recent sync runs. */
  async get(p: Principal, id: string) {
    const source = record(await this.row(p, id));
    const bindings = await this.bindings(p, id, true);
    const runs = await this.pool.query<RunRow>(
      "SELECT * FROM skill_source_runs WHERE workspace_id=$1 AND source_id=$2 ORDER BY created_at DESC,id DESC LIMIT 20",
      [p.workspaceId, id],
    );
    return {
      source,
      bindings: bindings.map((b) => ({
        id: b.id,
        path: b.skill_path,
        skillId: b.skill_id,
        slug: b.slug,
        name: b.name,
        status: b.status,
        disconnectedAt: b.disconnected_at?.toISOString() ?? null,
        lastCommitSha: b.last_commit_sha,
        lastDigest: b.last_digest,
        lastVersionId: b.last_version_id,
      })),
      runs: runs.rows.map(runRecord),
    };
  }
  /** Creates a source with immutable repository and directory scope. */
  async create(
    m: Mutation & { config: Record<string, unknown>; idempotencyKey: string },
  ) {
    authorize(m.principal, "workspace:update");
    const config = gitSourceConfig(m.config),
      installationId = sourceInstallationId(m.config.installationId),
      key = validateIdempotencyKey(m.idempotencyKey),
      // Public sources keep the hash they had before installations existed.
      hash = await hashIdempotentRequest(
        installationId === null ? config : { ...config, installationId },
      ),
      id = `source:${await hashIdempotentRequest({ workspace: m.principal.workspaceId, actor: m.principal.actorId, key })}`;
    return this.transaction(m, async (c) => {
      // A replay returns the stored source even if the installation is gone.
      const replay = await c.query(
        "SELECT 1 FROM skill_sources WHERE workspace_id=$1 AND id=$2",
        [m.principal.workspaceId, id],
      );
      if (installationId !== null && !replay.rowCount) {
        const installation = await c.query<{ account_login: string }>(
          "SELECT account_login FROM github_installations WHERE workspace_id=$1 AND installation_id=$2 AND removed_at IS NULL AND suspended_at IS NULL FOR SHARE",
          [m.principal.workspaceId, installationId],
        );
        const owner = new URL(config.repositoryUrl).pathname.split("/")[1] ?? "";
        if (!installation.rows[0])
          throw new DomainError(
            "VALIDATION_FAILED",
            "Choose a connected, active GitHub App installation",
            400,
            { field: "installationId" },
          );
        if (installation.rows[0].account_login.toLowerCase() !== owner.toLowerCase())
          throw new DomainError(
            "VALIDATION_FAILED",
            "The repository does not belong to the installation's account",
            400,
            { field: "repositoryUrl" },
          );
      }
      const r = await c.query<SourceRow>(
        `WITH s AS (INSERT INTO skill_sources(id,workspace_id,repository_url,ref,ref_policy,skill_path,creation_hash,github_installation_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO UPDATE SET id=skill_sources.id RETURNING *) SELECT ${SOURCE_COLUMNS} FROM s`,
        [
          id,
          m.principal.workspaceId,
          config.repositoryUrl,
          config.ref,
          config.refPolicy,
          config.path,
          hash,
          installationId,
        ],
      );
      const row = r.rows[0];
      if (!row) throw new DomainError("CONFLICT", "Source creation failed", 409);
      if (row.creation_hash !== hash)
        throw new DomainError(
          "IDEMPOTENCY_KEY_REUSED",
          "Creation key was already used",
          409,
        );
      // A creation audit has a deterministic resource ID; only emit once.
      const prior = await c.query(
        "SELECT 1 FROM audit_events WHERE workspace_id=$1 AND resource_id=$2 AND event_type='skill_source.created'",
        [m.principal.workspaceId, id],
      );
      if (!prior.rowCount) await this.audit(c, m, id, "created");
      return record(row);
    });
  }
  /** Changes source settings only at the expected revision and with no active sync. */
  async update(
    m: Mutation & {
      sourceId: string;
      expectedRevision: number;
      config: Record<string, unknown>;
      archived: boolean;
    },
  ) {
    authorize(m.principal, "workspace:update");
    const config = gitSourceConfig(m.config);
    if (!Number.isSafeInteger(m.expectedRevision) || typeof m.archived !== "boolean")
      throw new DomainError(
        "VALIDATION_FAILED",
        "Revision and archived state are required",
        400,
      );
    return this.transaction(m, async (c) => {
      const row = await this.row(m.principal, m.sourceId, c, true);
      if (
        row.revision !== m.expectedRevision ||
        (row.sync_expires_at && row.sync_expires_at > new Date())
      )
        throw new DomainError(
          "CONFLICT",
          "Source changed or sync is running; reload first",
          409,
        );
      if (config.repositoryUrl !== row.repository_url || config.path !== row.skill_path)
        throw new DomainError(
          "CONFLICT",
          "Create a new source to change repository or path scope",
          409,
        );
      const r = await c.query<SourceRow>(
        `WITH s AS (UPDATE skill_sources SET ref=$3,ref_policy=$4,archived_at=CASE WHEN $5::boolean THEN COALESCE(archived_at,now()) ELSE NULL END,revision=revision+1,updated_at=now() WHERE workspace_id=$1 AND id=$2 RETURNING *) SELECT ${SOURCE_COLUMNS} FROM s`,
        [m.principal.workspaceId, m.sourceId, config.ref, config.refPolicy, m.archived],
      );
      await this.audit(c, m, row.id, "updated", { archived: m.archived });
      const updated = r.rows[0];
      if (!updated) throw new DomainError("NOT_FOUND", "Source was not found", 404);
      return record(updated);
    });
  }
  private async bindings(p: Principal, id: string, includeDisconnected = false) {
    return (
      await this.pool.query<Binding>(
        "SELECT b.*,s.slug,s.name,s.visibility,s.current_published_version_id,s.archived_at,v.content_digest AS current_digest FROM skill_source_bindings b JOIN skills s ON s.workspace_id=b.workspace_id AND s.id=b.skill_id LEFT JOIN skill_versions v ON v.workspace_id=s.workspace_id AND v.id=s.current_published_version_id WHERE b.workspace_id=$1 AND b.source_id=$2 AND ($3::boolean OR b.disconnected_at IS NULL) ORDER BY b.skill_path,b.disconnected_at DESC NULLS FIRST,b.id",
        [p.workspaceId, id, includeDisconnected],
      )
    ).rows;
  }
  /** Maps a source directory to an existing skill at its current published base. */
  async bind(m: Mutation & { sourceId: string; path: string; skillId: string }) {
    authorize(m.principal, "workspace:update");
    const path = bindingPath(m.path);
    return this.transaction(m, async (c) => {
      const s = await this.row(m.principal, m.sourceId, c, true);
      if (s.archived_at || (s.sync_expires_at && s.sync_expires_at > new Date()))
        throw new DomainError("CONFLICT", "Source is archived or syncing", 409);
      if (s.skill_path !== null && s.skill_path !== path)
        throw new DomainError(
          "VALIDATION_FAILED",
          "Path does not match this single-skill source",
          400,
        );
      const skill = await c.query<{
        current_published_version_id: string;
        kind: string;
      }>(
        "SELECT current_published_version_id,kind FROM skills WHERE workspace_id=$1 AND id=$2 AND archived_at IS NULL FOR SHARE",
        [m.principal.workspaceId, m.skillId],
      );
      if (!skill.rows[0])
        throw new DomainError("NOT_FOUND", "Workspace skill was not found", 404);
      if (skill.rows[0].kind !== "skill")
        throw new DomainError(
          "SKILL_KIND_UNSUPPORTED",
          "Git sources import skills only and cannot bind an instructions document",
          400,
          { field: "skillId" },
        );
      const old = await c.query<{ skill_id: string }>(
        "SELECT skill_id FROM skill_source_bindings WHERE workspace_id=$1 AND source_id=$2 AND skill_path=$3 AND disconnected_at IS NULL",
        [m.principal.workspaceId, m.sourceId, path],
      );
      if (old.rows[0]) {
        if (old.rows[0].skill_id !== m.skillId)
          throw new DomainError("CONFLICT", "Source path is already bound", 409);
        return { changed: false };
      }
      const count = await c.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM skill_source_bindings WHERE workspace_id=$1 AND source_id=$2 AND disconnected_at IS NULL",
        [m.principal.workspaceId, m.sourceId],
      );
      if (Number(count.rows[0]?.count ?? 0) >= MAX_BINDINGS)
        throw new DomainError(
          "VALIDATION_FAILED",
          `A source may bind at most ${String(MAX_BINDINGS)} skills`,
          400,
        );
      // Disconnected rows for this path stay as mapping history.
      try {
        await c.query(
          "INSERT INTO skill_source_bindings(id,workspace_id,source_id,skill_path,skill_id,base_version_id) VALUES($1,$2,$3,$4,$5,$6)",
          [
            `source-binding:${crypto.randomUUID()}`,
            m.principal.workspaceId,
            m.sourceId,
            path,
            m.skillId,
            skill.rows[0].current_published_version_id,
          ],
        );
      } catch (e) {
        if (typeof e === "object" && e !== null && "code" in e && e.code === "23505")
          throw new DomainError("CONFLICT", "Skill is already bound to a source", 409);
        throw e;
      }
      await c.query(
        "UPDATE skill_sources SET revision=revision+1,updated_at=now() WHERE id=$1",
        [s.id],
      );
      await this.audit(c, m, s.id, "bound", { skillId: m.skillId, path });
      return { changed: true };
    });
  }
  /** Retires the active mapping while retaining binding history, versions and provenance. */
  async disconnect(m: Mutation & { sourceId: string; path: string }) {
    authorize(m.principal, "workspace:update");
    const path = bindingPath(m.path);
    return this.transaction(m, async (c) => {
      const source = await this.row(m.principal, m.sourceId, c, true);
      if (source.sync_expires_at && source.sync_expires_at > new Date())
        throw new DomainError("CONFLICT", "Source is syncing", 409);
      const r = await c.query(
        "UPDATE skill_source_bindings SET disconnected_at=now(),status='disconnected',updated_at=now() WHERE workspace_id=$1 AND source_id=$2 AND skill_path=$3 AND disconnected_at IS NULL RETURNING skill_id",
        [m.principal.workspaceId, m.sourceId, path],
      );
      if (r.rowCount) {
        await c.query(
          "UPDATE skill_sources SET revision=revision+1,updated_at=now() WHERE id=$1",
          [m.sourceId],
        );
        await this.audit(c, m, m.sourceId, "disconnected", { path });
      }
      return { changed: Boolean(r.rowCount) };
    });
  }
  /** Stores a plan tied to a source revision and resolved commit without changing skills. */
  async preview(m: Mutation & { sourceId: string }) {
    authorize(m.principal, "workspace:update");
    const source = record(await this.row(m.principal, m.sourceId));
    if (source.archivedAt)
      throw new DomainError("CONFLICT", "Restore the source before syncing", 409);
    // When this preview asked GitHub: before reading the installation, then
    // right before the snapshot's requests.
    let observedFrom = await this.observedFrom(source);
    const snapshot = await this.providerFor(source)
        .then(async (provider) => {
          observedFrom = await this.observedFrom(source);
          return provider.snapshot(this.config(source));
        })
        .catch(async (error: unknown) => {
          if (isGitHubAuthFailed(error))
            await this.markAuthFailed(m, source.id, source.revision, observedFrom);
          throw error;
        }),
      bindings = await this.bindings(m.principal, source.id);
    // Slugs are unique across kinds, so instructions stay in the catalog as conflicts.
    const catalog = await this.pool.query<{ slug: string; id: string; kind: string }>(
      "SELECT slug,id,kind FROM skills WHERE workspace_id=$1",
      [m.principal.workspaceId],
    );
    const plan: GitPlanEntry[] = [];
    const seen = new Set<string>(),
      slugCounts = new Map<string, number>();
    let added = 0;
    for (const item of snapshot.skills)
      if (item.bundle)
        slugCounts.set(
          item.bundle.skill.slug,
          (slugCounts.get(item.bundle.skill.slug) ?? 0) + 1,
        );
    for (const item of snapshot.skills) {
      seen.add(item.path);
      const binding = bindings.find((b) => b.skill_path === item.path),
        base = {
          path: item.path,
          slug: item.bundle?.skill.slug ?? null,
          digest: item.bundle?.digest ?? null,
          skillId: binding?.skill_id ?? null,
          baseVersionId: binding?.current_published_version_id ?? null,
          bindingVersionId: binding?.last_version_id ?? null,
        };
      if (!item.bundle) {
        plan.push({
          ...base,
          action: "invalid",
          message: (item.error ?? "Invalid skill").slice(0, MAX_PLAN_MESSAGE),
        });
        continue;
      }
      const slug = item.bundle.skill.slug;
      if ((slugCounts.get(slug) ?? 0) > 1) {
        plan.push({
          ...base,
          action: "conflict",
          message: "Several source paths declare this slug; import them separately",
        });
        continue;
      }
      if (!binding && catalog.rows.some((s) => s.slug === slug && s.kind !== "skill")) {
        plan.push({
          ...base,
          action: "conflict",
          message: "An instructions document already uses this slug",
        });
        continue;
      }
      if (
        (!binding && catalog.rows.some((s) => s.slug === slug)) ||
        (binding &&
          (binding.slug !== slug ||
            binding.archived_at ||
            (binding.current_published_version_id !== binding.base_version_id &&
              binding.current_published_version_id !== binding.last_version_id)))
      ) {
        plan.push({
          ...base,
          action: "conflict",
          message:
            "Slug conflict, archived skill, or manual changes require explicit resolution",
        });
        continue;
      }
      // If a pending imported version was rejected, do not silently call it synced.
      const last = binding?.last_version_id
        ? await this.pool.query<{ status: string }>(
            "SELECT status FROM skill_versions WHERE workspace_id=$1 AND id=$2",
            [m.principal.workspaceId, binding.last_version_id],
          )
        : null;
      if (
        binding?.last_digest === item.bundle.digest &&
        last?.rows[0]?.status === "rejected"
      ) {
        plan.push({
          ...base,
          action: "conflict",
          message: "The last imported candidate was rejected",
        });
        continue;
      }
      let action: GitPlanEntry["action"] = "added",
        message: string | null = null,
        candidateVersionId: string | null = null,
        preparedDigest: string | null = null;
      if (!binding && bindings.length + added >= MAX_BINDINGS) {
        plan.push({
          ...base,
          action: "conflict",
          message: `A source may bind at most ${String(MAX_BINDINGS)} skills; disconnect one first`,
        });
        continue;
      }
      if (!binding) added++;
      if (binding) {
        const pending = last?.rows[0]?.status === "pending_review";
        action = binding.last_digest === item.bundle.digest ? "unchanged" : "changed";
        if (action === "unchanged" && pending) message = AWAITING_REVIEW;
        // Upstream bytes equal to the published head, including its lock, are
        // that version; re-preparing could re-resolve the lock and differ.
        if (action === "changed" && item.bundle.digest === binding.current_digest) {
          action = "unchanged";
          if (pending) message = PUBLISHED_WHILE_PENDING;
        }
        // Format-v2 bundles gain a server-generated lock, so an identical explicit
        // binding is recognized by its prepared digest. Additions and unresolved
        // compositions are validated when apply creates them, after earlier
        // entries in the same sync exist, and apply reports any resulting error.
        if (action === "changed")
          try {
            const prepared = await this.skills.prepareGitBundle(
              item.bundle,
              m.principal,
              binding.visibility,
            );
            preparedDigest = prepared.digest;
            if (prepared.digest === binding.current_digest) {
              // Upstream returned to the published head; a pending candidate
              // stays tracked for review rather than being dropped.
              action = "unchanged";
              if (pending) message = PUBLISHED_WHILE_PENDING;
            } else {
              candidateVersionId = await this.pendingCandidate(
                m.principal,
                source.id,
                binding,
                prepared.digest,
              );
              if (candidateVersionId) {
                action = "unchanged";
                message = AWAITING_REVIEW;
              }
            }
          } catch (e) {
            if (!(e instanceof DomainError)) throw e;
          }
      }
      plan.push({
        ...base,
        action,
        message,
        ...(candidateVersionId ? { candidateVersionId } : {}),
        ...(preparedDigest ? { preparedDigest } : {}),
      });
    }
    for (const binding of bindings)
      if (!seen.has(binding.skill_path))
        plan.push({
          path: binding.skill_path,
          slug: binding.slug,
          digest: binding.last_digest,
          skillId: binding.skill_id,
          baseVersionId: binding.current_published_version_id,
          bindingVersionId: binding.last_version_id,
          action: "missing",
          message: "Source path is missing or renamed; the existing skill is preserved",
        });
    if (plan.length > MAX_BINDINGS * 2)
      throw new DomainError("CONFLICT", "Source plan exceeds the import limit", 409);
    return this.transaction(m, async (c) => {
      const current = await this.row(m.principal, source.id, c, true);
      if (
        current.revision !== source.revision ||
        current.archived_at ||
        (current.sync_expires_at && current.sync_expires_at > new Date())
      )
        throw new DomainError(
          "CONFLICT",
          "Source changed during preview; preview again",
          409,
        );
      const id = `source-run:${crypto.randomUUID()}`;
      const r = await c.query<RunRow>(
        "INSERT INTO skill_source_runs(id,workspace_id,source_id,source_revision,commit_sha,plan) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
        [
          id,
          m.principal.workspaceId,
          source.id,
          source.revision,
          snapshot.commitSha,
          JSON.stringify(plan),
        ],
      );
      await this.audit(c, m, source.id, "previewed", {
        runId: id,
        commitSha: snapshot.commitSha,
        ...(observedFrom ? { observedFrom } : {}),
      });
      const row = r.rows[0];
      if (!row) throw new DomainError("CONFLICT", "Preview could not be saved", 409);
      return runRecord(row);
    });
  }
  // The newest pending candidate this source path imported for the bound skill
  // with the given prepared content, on the current published head.
  private async pendingCandidate(
    p: Principal,
    sourceId: string,
    binding: { skill_id: string; skill_path: string },
    digest: string,
  ) {
    const r = await this.pool.query<{ id: string }>(
      `SELECT v.id FROM skill_versions v
         JOIN skills s ON s.workspace_id=v.workspace_id AND s.id=v.skill_id
         JOIN skill_version_git_provenance g ON g.workspace_id=v.workspace_id AND g.version_id=v.id
        WHERE v.workspace_id=$1 AND v.skill_id=$2 AND v.status='pending_review' AND v.content_digest=$5
          AND v.base_version_id=s.current_published_version_id AND g.source_id=$3 AND g.skill_path=$4
        ORDER BY v.revision DESC LIMIT 1`,
      [p.workspaceId, binding.skill_id, sourceId, binding.skill_path, digest],
    );
    return r.rows[0]?.id ?? null;
  }
  private async assertBindable(
    c: PoolClient,
    p: Principal,
    sourceId: string,
    path: string,
  ) {
    const r = await c.query<{ path_bound: boolean; count: string }>(
      "SELECT bool_or(skill_path=$3) AS path_bound,count(*)::text AS count FROM skill_source_bindings WHERE workspace_id=$1 AND source_id=$2 AND disconnected_at IS NULL",
      [p.workspaceId, sourceId, path],
    );
    if (r.rows[0]?.path_bound)
      throw new DomainError(
        "CONFLICT",
        "Source path is already bound; preview again",
        409,
      );
    if (Number(r.rows[0]?.count ?? 0) >= MAX_BINDINGS)
      throw new DomainError(
        "CONFLICT",
        `A source may bind at most ${String(MAX_BINDINGS)} skills`,
        409,
      );
  }
  private config(s: GitSource): GitSourceConfig {
    return {
      repositoryUrl: s.repositoryUrl,
      ref: s.ref,
      refPolicy: s.refPolicy,
      path: s.path,
    };
  }
  /**
   * Applies an immutable preview under a source lease. Revalidates the pinned
   * snapshot and uses the version service for imports and review candidates.
   * Retries recover committed versions by their provenance.
   */
  async apply(m: Mutation & { sourceId: string; runId: string }) {
    authorize(m.principal, "workspace:update");
    const token = crypto.randomUUID();
    const claimed = await this.transaction(m, async (c) => {
      const source = await this.row(m.principal, m.sourceId, c, true),
        r = await c.query<RunRow>(
          "SELECT * FROM skill_source_runs WHERE workspace_id=$1 AND source_id=$2 AND id=$3 FOR UPDATE",
          [m.principal.workspaceId, m.sourceId, m.runId],
        ),
        run = r.rows[0];
      if (!run) throw new DomainError("NOT_FOUND", "Preview was not found", 404);
      if (run.status === "complete")
        return { source: record(source), run, replay: true, revision: 0 };
      // An unbound, removed or suspended installation refuses the apply before
      // it claims a lease or reaches GitHub; a fresh preview follows reconnect.
      if (
        source.github_installation_id !== null &&
        !(
          await c.query(
            "SELECT 1 FROM github_installations WHERE workspace_id=$1 AND installation_id=$2 AND removed_at IS NULL AND suspended_at IS NULL",
            [m.principal.workspaceId, source.github_installation_id],
          )
        ).rowCount
      )
        throw new GitHubAuthFailedError();
      // A run applies at the revision it previewed, or resumes only if nothing
      // changed since its own last claim. Every claim advances the revision, so
      // sibling previews cannot apply plans computed before this run's writes.
      if (
        source.archived_at ||
        (source.revision !== run.source_revision &&
          source.revision !== run.applied_revision) ||
        (source.sync_expires_at && source.sync_expires_at > new Date())
      )
        throw new DomainError(
          "CONFLICT",
          "Source changed, is archived, or another sync is running",
          409,
        );
      const claim = await c.query<{ revision: number }>(
        "UPDATE skill_sources SET sync_token=$3,sync_expires_at=now()+interval '3 minutes',revision=revision+1,updated_at=now() WHERE workspace_id=$1 AND id=$2 RETURNING revision",
        [m.principal.workspaceId, source.id, token],
      );
      const revision = claim.rows[0]?.revision;
      if (revision === undefined)
        throw new DomainError("NOT_FOUND", "Source was not found", 404);
      await c.query(
        "UPDATE skill_source_runs SET applied_revision=$4 WHERE workspace_id=$1 AND source_id=$2 AND id=$3",
        [m.principal.workspaceId, source.id, run.id, revision],
      );
      return { source: record(source), run, replay: false, revision };
    });
    if (claimed.replay) return runRecord(claimed.run);
    const { source, run } = claimed,
      results = [...run.results];
    const lease = { sourceId: source.id, token, revision: claimed.revision };
    const fenced = <T>(fn: (c: PoolClient) => Promise<T>) =>
      this.transaction(m, async (c) => {
        await assertGitSourceLease(c, m.principal.workspaceId, lease);
        return fn(c);
      });
    // Binding transitions commit with their item result, so a same-run retry
    // never sees a binding this run already moved without the matching result.
    // The run's committed results are the source of truth: writes merge into
    // them under lock, and in-memory results follow only committed writes. An
    // error never replaces a committed result, even after a lost COMMIT reply.
    const durableResults = async (c: PoolClient) =>
      (
        await c.query<{ results: GitApplyResult[] }>(
          "SELECT results FROM skill_source_runs WHERE workspace_id=$1 AND source_id=$2 AND id=$3 FOR UPDATE",
          [m.principal.workspaceId, source.id, run.id],
        )
      ).rows[0]?.results ?? [];
    const saveResult = async (c: PoolClient, result: GitApplyResult) => {
      const durable = await durableResults(c);
      const previous = durable.findIndex((r) => r.path === result.path);
      if (
        result.status === "error" &&
        previous >= 0 &&
        durable[previous]?.status !== "error"
      )
        return durable;
      const next =
        previous >= 0
          ? durable.map((r, i) => (i === previous ? result : r))
          : [...durable, result];
      await c.query(
        "UPDATE skill_source_runs SET results=$4,status='partial',failure_message=NULL,applied_at=now() WHERE workspace_id=$1 AND source_id=$2 AND id=$3",
        [m.principal.workspaceId, source.id, run.id, JSON.stringify(next)],
      );
      return next;
    };
    const adopt = (committed: GitApplyResult[]) =>
      results.splice(0, results.length, ...committed);
    // When this apply asked GitHub, which ranks its synced or auth_failed
    // event against previews (see SOURCE_COLUMNS).
    let observedFrom: string | undefined;
    try {
      const provider = await this.providerFor(source);
      observedFrom = await this.observedFrom(source);
      const snapshot = await provider.snapshot(this.config(source), run.commit_sha);
      if (snapshot.commitSha !== run.commit_sha)
        throw new DomainError("CONFLICT", "Preview commit changed", 409);
      for (const entry of run.plan) {
        if (results.some((r) => r.path === entry.path && !["error"].includes(r.status)))
          continue;
        await fenced(async (c) => {
          const renewed = await c.query(
            "UPDATE skill_sources SET sync_expires_at=now()+interval '3 minutes' WHERE workspace_id=$1 AND id=$2 AND sync_token=$3 AND sync_expires_at>now() RETURNING id",
            [m.principal.workspaceId, source.id, token],
          );
          if (!renewed.rowCount)
            throw new DomainError(
              "CONFLICT",
              "Sync lease expired; retry the preview",
              409,
            );
        });
        let result: GitApplyResult = {
            path: entry.path,
            status: entry.action,
            skillId: entry.skillId,
            versionId: null,
            message: entry.message,
          },
          saved: GitApplyResult[] | undefined;
        try {
          const bundle = snapshot.skills.find((s) => s.path === entry.path)?.bundle;
          if (
            ["added", "changed", "unchanged"].includes(entry.action) &&
            bundle?.digest !== entry.digest
          )
            throw new DomainError("CONFLICT", PREVIEW_CHANGED, 409);
          // Dependencies published since preview change the prepared bundle;
          // reuse and convergence must still match what preview decided on.
          if (entry.action === "unchanged" && entry.preparedDigest && bundle) {
            const visibility = (await this.bindings(m.principal, source.id)).find(
              (b) => b.skill_path === entry.path,
            )?.visibility;
            if (
              !visibility ||
              (await this.skills.prepareGitBundle(bundle, m.principal, visibility))
                .digest !== entry.preparedDigest
            )
              throw new DomainError("CONFLICT", PREVIEW_CHANGED, 409);
          }
          if ((entry.action === "added" || entry.action === "changed") && bundle) {
            const recovered = await this.pool.query<{
              version_id: string;
              skill_id: string;
              status: string;
            }>(
              "SELECT p.version_id,v.skill_id,v.status FROM skill_version_git_provenance p JOIN skill_versions v ON v.id=p.version_id AND v.workspace_id=p.workspace_id WHERE p.workspace_id=$1 AND p.run_id=$2 AND p.skill_path=$3",
              [m.principal.workspaceId, run.id, entry.path],
            );
            let versionId: string, skillId: string;
            if (recovered.rows[0]) {
              if (recovered.rows[0].status === "rejected")
                throw new DomainError(
                  "CONFLICT",
                  "The recovered imported candidate was rejected; preview again",
                  409,
                );
              versionId = recovered.rows[0].version_id;
              skillId = recovered.rows[0].skill_id;
            } else {
              if (entry.action === "changed") {
                const binding = (await this.bindings(m.principal, source.id)).find(
                  (b) => b.skill_path === entry.path,
                );
                if (
                  binding?.skill_id !== entry.skillId ||
                  binding.last_version_id !== entry.bindingVersionId ||
                  binding.current_published_version_id !== entry.baseVersionId
                )
                  throw new DomainError(
                    "CONFLICT",
                    "Skill or binding changed after preview; preview again",
                    409,
                  );
              } else
                // Check before creating a skill; the binding write rechecks.
                await fenced((c) =>
                  this.assertBindable(c, m.principal, source.id, entry.path),
                );
              const options = {
                principal: m.principal,
                archiveBytes: bundle.bytes,
                idempotencyKey: `git:${await hashIdempotentRequest({ run: run.id, path: entry.path })}`,
                requestId: m.requestId,
                ...(m.fencingEpoch === undefined
                  ? {}
                  : { fencingEpoch: m.fencingEpoch }),
                gitLease: lease,
                gitProvenance: {
                  sourceId: source.id,
                  runId: run.id,
                  repositoryUrl: source.repositoryUrl,
                  commitSha: run.commit_sha,
                  path: entry.path,
                },
              };
              if (entry.action === "added") {
                const created = await this.skills.create({
                  ...options,
                  workspaceId: m.principal.workspaceId,
                  visibility: "private",
                });
                skillId = created.skill.id;
                versionId = created.version.id;
              } else {
                if (!entry.skillId || !entry.baseVersionId)
                  throw new DomainError(
                    "CONFLICT",
                    "Binding lacks a published base",
                    409,
                  );
                const version = await this.versions.createCandidate({
                  ...options,
                  skillId: entry.skillId,
                  baseVersionId: entry.baseVersionId,
                  proposedBump: "patch",
                  changeSummary: `Import ${source.repositoryUrl} at ${run.commit_sha}`,
                  ...(entry.preparedDigest
                    ? { expectedPreparedDigest: entry.preparedDigest }
                    : {}),
                });
                skillId = entry.skillId;
                versionId = version.id;
              }
            }
            result = {
              ...result,
              status: entry.action === "added" ? "imported" : "pending_review",
              skillId,
              versionId,
              message: null,
            };
            saved = await fenced(async (c) => {
              const committed = await c.query<{
                status: string;
                archived_at: Date | null;
                current_published_version_id: string | null;
              }>(
                `SELECT v.status,s.archived_at,s.current_published_version_id FROM skill_versions v JOIN skills s ON s.workspace_id=v.workspace_id AND s.id=v.skill_id WHERE v.workspace_id=$1 AND v.id=$2 AND s.id=$3 FOR UPDATE OF s,v`,
                [m.principal.workspaceId, versionId, skillId],
              );
              const v = committed.rows[0];
              if (
                !v ||
                v.archived_at ||
                v.status === "rejected" ||
                (v.current_published_version_id !==
                  (entry.baseVersionId ?? versionId) &&
                  v.current_published_version_id !== versionId)
              )
                throw new DomainError(
                  "CONFLICT",
                  "Imported version was rejected, archived, or superseded; preview again",
                  409,
                );
              result.status = v.status === "published" ? "imported" : "pending_review";
              // Never retarget an active binding: it is updated only for the same
              // skill (including a recovered retry of this entry), else inserted.
              const active = await c.query<{ id: string; skill_id: string }>(
                "SELECT id,skill_id FROM skill_source_bindings WHERE workspace_id=$1 AND source_id=$2 AND skill_path=$3 AND disconnected_at IS NULL FOR UPDATE",
                [m.principal.workspaceId, source.id, entry.path],
              );
              const values = [
                run.commit_sha,
                entry.digest,
                versionId,
                entry.baseVersionId ?? versionId,
                result.status,
              ];
              const bound = active.rows[0];
              if (bound) {
                if (bound.skill_id !== skillId)
                  throw new DomainError(
                    "CONFLICT",
                    "Source path is bound to another skill; preview again",
                    409,
                  );
                await c.query(
                  "UPDATE skill_source_bindings SET last_commit_sha=$2,last_digest=$3,last_version_id=$4,base_version_id=$5,status=$6,updated_at=now() WHERE id=$1",
                  [bound.id, ...values],
                );
              } else {
                if (entry.action === "changed")
                  throw new DomainError(
                    "CONFLICT",
                    "Binding was disconnected after preview; preview again",
                    409,
                  );
                await this.assertBindable(c, m.principal, source.id, entry.path);
                await c.query(
                  "INSERT INTO skill_source_bindings(id,workspace_id,source_id,skill_path,skill_id,last_commit_sha,last_digest,last_version_id,base_version_id,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
                  [
                    `source-binding:${crypto.randomUUID()}`,
                    m.principal.workspaceId,
                    source.id,
                    entry.path,
                    skillId,
                    ...values,
                  ],
                );
              }
              return saveResult(c, result);
            });
          } else if (entry.skillId)
            saved = await fenced(async (c) => {
              if (entry.action === "unchanged") {
                const target = await c.query<{
                  id: string;
                  current_published_version_id: string | null;
                  archived_at: Date | null;
                  last_version_id: string | null;
                  last_digest: string | null;
                }>(
                  `SELECT b.id,s.current_published_version_id,s.archived_at,b.last_version_id,b.last_digest FROM skills s JOIN skill_source_bindings b ON b.workspace_id=s.workspace_id AND b.skill_id=s.id WHERE s.workspace_id=$1 AND b.source_id=$2 AND b.skill_path=$3 AND b.skill_id=$4 AND b.disconnected_at IS NULL FOR UPDATE OF s,b`,
                  [m.principal.workspaceId, source.id, entry.path, entry.skillId],
                );
                const t = target.rows[0];
                if (
                  !t ||
                  t.archived_at ||
                  t.current_published_version_id !== entry.baseVersionId ||
                  t.last_version_id !== entry.bindingVersionId
                )
                  throw new DomainError(
                    "CONFLICT",
                    "Skill changed after preview; preview again",
                    409,
                  );
                // As in preview, a rejected candidate blocks only its own content,
                // and a pending one keeps its review state. Upstream content equal
                // to a pending candidate from this path binds that candidate, and
                // content equal to the published head converges the binding to it
                // unless a tracked candidate is still awaiting review.
                const last = t.last_version_id
                  ? (
                      await c.query<{ status: string }>(
                        "SELECT status FROM skill_versions WHERE workspace_id=$1 AND id=$2 FOR UPDATE",
                        [m.principal.workspaceId, t.last_version_id],
                      )
                    ).rows[0]?.status
                  : undefined;
                if (entry.candidateVersionId) {
                  const candidate = await c.query<{ id: string }>(
                    "SELECT v.id FROM skill_versions v JOIN skill_version_git_provenance g ON g.workspace_id=v.workspace_id AND g.version_id=v.id WHERE v.workspace_id=$1 AND v.id=$2 AND v.skill_id=$3 AND v.status='pending_review' AND v.base_version_id=$4 AND g.source_id=$5 AND g.skill_path=$6 FOR UPDATE OF v",
                    [
                      m.principal.workspaceId,
                      entry.candidateVersionId,
                      entry.skillId,
                      t.current_published_version_id,
                      source.id,
                      entry.path,
                    ],
                  );
                  if (!candidate.rows[0])
                    throw new DomainError(
                      "CONFLICT",
                      "The imported candidate changed after preview; preview again",
                      409,
                    );
                  await c.query(
                    "UPDATE skill_source_bindings SET status='pending_review',last_commit_sha=$2,last_digest=$3,last_version_id=$4,base_version_id=$5,updated_at=now() WHERE id=$1",
                    [
                      t.id,
                      run.commit_sha,
                      entry.digest,
                      entry.candidateVersionId,
                      t.current_published_version_id,
                    ],
                  );
                  result = {
                    ...result,
                    versionId: entry.candidateVersionId,
                    message: AWAITING_REVIEW,
                  };
                } else if (t.last_digest === entry.digest) {
                  if (last === "rejected")
                    throw new DomainError(
                      "CONFLICT",
                      "The imported candidate was rejected; preview again",
                      409,
                    );
                  const status =
                    last === "pending_review" ? "pending_review" : "unchanged";
                  await c.query(
                    "UPDATE skill_source_bindings SET status=$3,last_commit_sha=$2,updated_at=now() WHERE id=$1",
                    [t.id, run.commit_sha, status],
                  );
                  if (status === "pending_review")
                    result = {
                      ...result,
                      versionId: t.last_version_id,
                      message: AWAITING_REVIEW,
                    };
                } else if (last === "pending_review") {
                  await c.query(
                    "UPDATE skill_source_bindings SET status='pending_review',last_commit_sha=$2,updated_at=now() WHERE id=$1",
                    [t.id, run.commit_sha],
                  );
                  result = {
                    ...result,
                    versionId: t.last_version_id,
                    message: PUBLISHED_WHILE_PENDING,
                  };
                } else
                  await c.query(
                    "UPDATE skill_source_bindings SET status='unchanged',last_commit_sha=$2,last_digest=$3,last_version_id=$4,base_version_id=$4,updated_at=now() WHERE id=$1",
                    [
                      t.id,
                      run.commit_sha,
                      entry.digest,
                      t.current_published_version_id,
                    ],
                  );
              } else
                await c.query(
                  "UPDATE skill_source_bindings SET status=$5,updated_at=now() WHERE workspace_id=$1 AND source_id=$2 AND skill_path=$3 AND skill_id=$4 AND disconnected_at IS NULL",
                  [
                    m.principal.workspaceId,
                    source.id,
                    entry.path,
                    entry.skillId,
                    entry.action,
                  ],
                );
              return saveResult(c, result);
            });
        } catch (e) {
          if (e instanceof DomainError && e.code === "GIT_SOURCE_LEASE_LOST") throw e;
          result = {
            ...result,
            status: "error",
            message:
              e instanceof DomainError
                ? e.message
                : "Import failed; retry this preview",
          };
        }
        adopt(saved ?? (await fenced((c) => saveResult(c, result))));
      }
      const status = await fenced(async (c) => {
        adopt(await durableResults(c));
        const status = results.some((r) => r.status === "error")
          ? "partial"
          : "complete";
        await c.query(
          "UPDATE skill_source_runs SET results=$4,status=$5,failure_message=NULL,applied_at=now() WHERE workspace_id=$1 AND source_id=$2 AND id=$3",
          [m.principal.workspaceId, source.id, run.id, JSON.stringify(results), status],
        );
        await this.audit(c, m, source.id, "synced", {
          runId: run.id,
          commitSha: run.commit_sha,
          status,
          ...(observedFrom ? { observedFrom } : {}),
        });
        return status;
      });
      return runRecord({
        ...run,
        results,
        status,
        failure_message: null,
        applied_at: new Date(),
      });
    } catch (error) {
      await fenced(async (c) => {
        await c.query(
          "UPDATE skill_source_runs SET status='partial',failure_message=$4,applied_at=now() WHERE workspace_id=$1 AND source_id=$2 AND id=$3",
          [
            m.principal.workspaceId,
            source.id,
            run.id,
            // Revoked App access keeps the run, bindings and versions; the
            // source works again once the installation is reconnected.
            isGitHubAuthFailed(error)
              ? "GitHub App access to the repository was revoked; reconnect the installation and retry"
              : "Source sync could not complete; retry this preview",
          ],
        );
      }).catch(() => undefined);
      // Fenced: an apply whose lease expired or was taken over never marks a
      // source that a newer apply may have recovered.
      if (isGitHubAuthFailed(error))
        await fenced((c) => this.authFailedAudit(c, m, source.id, observedFrom)).catch(
          () => undefined,
        );
      throw error;
    } finally {
      await this.transaction(m, async (c) => {
        await c.query(
          "UPDATE skill_sources SET sync_token=NULL,sync_expires_at=NULL WHERE workspace_id=$1 AND id=$2 AND sync_token=$3",
          [m.principal.workspaceId, source.id, token],
        );
      }).catch(() => undefined);
    }
  }
  /** Returns workspace-scoped immutable import metadata after the caller checks version access. */
  async provenance(p: Principal, versionId: string) {
    authorize(p, "skills:read");
    const {
      rows: [row],
    } = await this.pool.query<{
      version_id: string;
      workspace_id: string;
      source_id: string;
      run_id: string;
      repository_url: string;
      commit_sha: string;
      skill_path: string;
      bundle_digest: string;
      imported_at: Date;
    }>(
      `SELECT version_id,workspace_id,source_id,run_id,repository_url,commit_sha,skill_path,bundle_digest,imported_at
         FROM skill_version_git_provenance WHERE workspace_id=$1 AND version_id=$2`,
      [p.workspaceId, versionId],
    );
    if (!row) return null;
    return {
      versionId: row.version_id,
      workspaceId: row.workspace_id,
      sourceId: row.source_id,
      runId: row.run_id,
      repositoryUrl: row.repository_url,
      commitSha: row.commit_sha,
      skillPath: row.skill_path,
      bundleDigest: row.bundle_digest,
      importedAt: row.imported_at.toISOString(),
    };
  }
}
