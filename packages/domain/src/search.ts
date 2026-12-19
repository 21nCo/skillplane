import type { Pool } from "pg";
import { authorize } from "./authorization.js";
import { DomainError } from "./errors.js";
import type { Principal } from "./principal.js";
import {
  decodeSignedCursor,
  encodeSignedCursor,
  rankedCursorBoundary,
} from "./signed-cursor.js";
import type { SkillKind, SkillVisibility } from "./skills.js";
import {
  SKILL_ARCHIVE_FILTERS,
  SKILL_VISIBILITIES,
  parseSkillKind,
  type SkillArchiveFilter,
} from "./skills.js";

export interface SkillSearchResult {
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly visibility: SkillVisibility;
  readonly kind: SkillKind;
  readonly currentVersionId: string;
  readonly semanticVersion: string;
  readonly digest: `sha256:${string}`;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly score: string;
}

export interface SkillSearchPage {
  readonly skills: readonly SkillSearchResult[];
  readonly nextCursor: string | null;
}

interface SearchRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly tags: string[];
  readonly visibility: SkillVisibility;
  readonly kind: SkillKind;
  readonly current_published_version_id: string;
  readonly semantic_version: string;
  readonly content_digest: `sha256:${string}`;
  readonly archived_at: Date | null;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly score: string;
}

function normalizeSearchInput(options: {
  readonly query: string;
  readonly tags?: readonly string[];
  readonly visibility?: readonly SkillVisibility[];
  readonly archive?: SkillArchiveFilter;
  readonly limit?: number;
  readonly allowEmptyQuery?: boolean;
}): {
  readonly query: string;
  readonly tags: readonly string[];
  readonly visibility: readonly SkillVisibility[];
  readonly archive: SkillArchiveFilter;
  readonly limit: number;
} {
  const query = options.query.trim().replace(/\s+/g, " ");
  if ((!query && !options.allowEmptyQuery) || query.length > 500) {
    throw new DomainError(
      "VALIDATION_FAILED",
      options.allowEmptyQuery
        ? "Search query must be no more than 500 characters"
        : "Search query must be between 1 and 500 characters",
      400,
      { field: "q" },
    );
  }
  const tags = [...new Set((options.tags ?? []).map((tag) => tag.trim()))]
    .filter(Boolean)
    .sort();
  if (
    tags.length > 30 ||
    tags.some((tag) => tag.length > 80 || !/^[\p{L}\p{N}._:-]+$/u.test(tag))
  ) {
    throw new DomainError("VALIDATION_FAILED", "Search tags are invalid", 400, {
      field: "tags",
    });
  }
  const visibility = [
    ...new Set(
      (options.visibility ?? []).map((value) => {
        if (!(SKILL_VISIBILITIES as readonly string[]).includes(value)) {
          throw new DomainError(
            "SKILL_VISIBILITY_INVALID",
            "Skill visibility must be private, workspace, or public",
            400,
            { field: "visibility" },
          );
        }
        return value;
      }),
    ),
  ].sort();
  const archive = options.archive ?? "active";
  if (!(SKILL_ARCHIVE_FILTERS as readonly string[]).includes(archive)) {
    throw new DomainError(
      "VALIDATION_FAILED",
      "Skill state must be active, archived, or all",
      400,
      { field: "state" },
    );
  }
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
  return { query, tags, visibility, archive, limit };
}

export function normalizePublicSearchInput(options: {
  readonly query?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}): {
  readonly query: string;
  readonly tags: readonly string[];
  readonly limit: number;
} {
  const normalized = normalizeSearchInput({
    query: options.query ?? "",
    visibility: ["public"],
    archive: "active",
    allowEmptyQuery: true,
    ...(options.tags ? { tags: options.tags } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  });
  return {
    query: normalized.query,
    tags: normalized.tags,
    limit: normalized.limit,
  };
}

export class SkillSearchService {
  constructor(
    private readonly pool: Pool,
    private readonly cursorSecret: string,
    private readonly controlPool: Pool = pool,
  ) {}

  async search(options: {
    readonly query: string;
    readonly groupId?: string;
    readonly sourceId?: string;
    readonly kind?: SkillKind;
    readonly workspaceId?: string;
    readonly tags?: readonly string[];
    readonly visibility?: readonly SkillVisibility[];
    readonly archive?: SkillArchiveFilter;
    readonly limit?: number;
    readonly cursor?: string | null;
    readonly principal?: Principal | null;
    readonly now?: Date;
  }): Promise<SkillSearchPage> {
    return this.executeSearch(options, false);
  }

  async discoverPublic(options: {
    readonly query?: string;
    readonly tags?: readonly string[];
    readonly limit?: number;
    readonly cursor?: string | null;
    readonly now?: Date;
  }): Promise<SkillSearchPage> {
    return this.executeSearch(
      {
        query: options.query ?? "",
        visibility: ["public"],
        archive: "active",
        principal: null,
        ...(options.tags ? { tags: options.tags } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
        ...(options.now ? { now: options.now } : {}),
      },
      true,
    );
  }

  /** Binds search cursors to the audience and normalized filters, including artifact kind. */
  private async executeSearch(
    options: {
      readonly query: string;
      readonly groupId?: string;
      readonly sourceId?: string;
      readonly kind?: SkillKind;
      readonly workspaceId?: string;
      readonly tags?: readonly string[];
      readonly visibility?: readonly SkillVisibility[];
      readonly archive?: SkillArchiveFilter;
      readonly limit?: number;
      readonly cursor?: string | null;
      readonly principal?: Principal | null;
      readonly now?: Date;
    },
    allowEmptyQuery: boolean,
  ): Promise<SkillSearchPage> {
    if (options.principal) authorize(options.principal, "skills:read");
    if (
      options.principal &&
      options.workspaceId &&
      options.workspaceId !== options.principal.workspaceId
    ) {
      throw new DomainError("NOT_FOUND", "Workspace resource was not found", 404);
    }
    const normalized = normalizeSearchInput({ ...options, allowEmptyQuery });
    const kind = options.kind === undefined ? null : parseSkillKind(options.kind);
    if (!options.principal && (options.groupId || options.sourceId)) {
      throw new DomainError(
        "AUTHENTICATION_REQUIRED",
        "Group and source discovery require workspace membership",
        401,
      );
    }
    const workspaceId = options.principal?.workspaceId ?? options.workspaceId ?? null;
    const cursorScope = {
      purpose: "skill_search",
      workspaceId,
      filters: {
        query: normalized.query,
        tags: normalized.tags,
        visibility: normalized.visibility,
        archive: normalized.archive,
        audience: options.principal ? "workspace" : "public",
        groupId: options.groupId ?? null,
        sourceId: options.sourceId ?? null,
        kind,
      },
    };
    const now = options.now ?? new Date();
    const cursor = options.cursor
      ? rankedCursorBoundary(
          await decodeSignedCursor(this.cursorSecret, options.cursor, cursorScope, now),
        )
      : null;
    const document = options.principal
      ? "workspace_search_document"
      : "public_search_document";
    const authorization = options.principal
      ? `skill.workspace_id = $1
         AND (
           ($8::text = 'active' AND skill.archived_at IS NULL)
           OR ($8::text = 'archived' AND skill.archived_at IS NOT NULL)
           OR $8::text = 'all'
         )`
      : `($1::text IS NULL OR skill.workspace_id = $1)
         AND skill.visibility = 'public'
         AND skill.archived_at IS NULL
         AND skill.current_published_version_id IS NOT NULL`;
    const result = await this.pool.query<SearchRow>(
      `WITH authorized AS MATERIALIZED (
         SELECT skill.id, skill.workspace_id, skill.slug, skill.name,
                skill.description, skill.tags,
                skill.visibility, skill.kind, skill.current_published_version_id,
                version.semantic_version, version.content_digest,
                skill.archived_at, skill.created_at, skill.updated_at,
                skill.${document} AS document
           FROM skills skill
           JOIN skill_versions version
             ON version.id = skill.current_published_version_id
          WHERE ${authorization}
            AND $8::text IN ('active','archived','all')
            AND ($9::text IS NULL OR EXISTS(SELECT 1 FROM skill_group_skills gs JOIN skill_groups g ON g.id=gs.group_id AND g.workspace_id=gs.workspace_id WHERE gs.workspace_id=skill.workspace_id AND gs.skill_id=skill.id AND gs.group_id=$9 AND g.archived_at IS NULL))
            AND ($10::text IS NULL OR EXISTS(SELECT 1 FROM skill_source_bindings b WHERE b.workspace_id=skill.workspace_id AND b.skill_id=skill.id AND b.source_id=$10 AND b.disconnected_at IS NULL))
            AND ($2::text[] = '{}'::text[] OR skill.tags @> $2::text[])
            AND ($11::text IS NULL OR skill.kind = $11)
            AND (
              cardinality($7::text[]) = 0
              OR skill.visibility = ANY($7::text[])
            )
       ),
       ranked AS MATERIALIZED (
         SELECT authorized.*,
                CASE
                  WHEN $3::text = '' THEN 0::bigint
                  ELSE round(
                    ts_rank_cd(
                      authorized.document,
                      websearch_to_tsquery('simple', $3)
                    ) * 1000000000
                  )::bigint
                END AS score
           FROM authorized
          WHERE (
            $3::text = ''
            OR authorized.document @@ websearch_to_tsquery('simple', $3)
          )
       )
       SELECT id, workspace_id, slug, name, description, tags,
              visibility, kind, current_published_version_id, semantic_version,
              content_digest, archived_at, created_at, updated_at, score::text
         FROM ranked
        WHERE (
          $4::bigint IS NULL
          OR score < $4::bigint
          OR (score = $4::bigint AND id > $5::text)
        )
        ORDER BY score DESC, id ASC
        LIMIT $6`,
      [
        workspaceId,
        normalized.tags,
        normalized.query,
        cursor?.score ?? null,
        cursor?.id ?? null,
        normalized.limit + 1,
        normalized.visibility,
        normalized.archive,
        options.groupId ?? null,
        options.sourceId ?? null,
        kind,
      ],
    );
    const hasNext = result.rows.length > normalized.limit;
    const pageRows = result.rows.slice(0, normalized.limit);
    const workspaceIds = [...new Set(pageRows.map((row) => row.workspace_id))];
    const workspaceResult =
      workspaceIds.length === 0
        ? { rows: [] as { id: string; slug: string }[] }
        : await this.controlPool.query<{ id: string; slug: string }>(
            "SELECT id, slug FROM workspaces WHERE id = ANY($1::text[])",
            [workspaceIds],
          );
    const workspaceSlugs = new Map(
      workspaceResult.rows.map((row) => [row.id, row.slug]),
    );
    if (workspaceIds.some((workspaceId) => !workspaceSlugs.has(workspaceId))) {
      throw new DomainError("NOT_FOUND", "Workspace resource was not found", 404);
    }
    const skills = pageRows.map((row): SkillSearchResult => {
      const workspaceSlug = workspaceSlugs.get(row.workspace_id);
      if (!workspaceSlug) {
        throw new DomainError("NOT_FOUND", "Workspace resource was not found", 404);
      }
      return {
        id: row.id,
        workspaceId: row.workspace_id,
        workspaceSlug,
        slug: row.slug,
        name: row.name,
        description: row.description,
        tags: row.tags,
        visibility: row.visibility,
        kind: row.kind,
        currentVersionId: row.current_published_version_id,
        semanticVersion: row.semantic_version,
        digest: row.content_digest,
        archivedAt: row.archived_at?.toISOString() ?? null,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        score: row.score,
      };
    });
    const boundary = hasNext ? skills.at(-1) : undefined;
    return {
      skills,
      nextCursor: boundary
        ? await encodeSignedCursor(
            this.cursorSecret,
            cursorScope,
            { score: boundary.score, id: boundary.id },
            now,
          )
        : null,
    };
  }
}
