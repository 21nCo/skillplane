import { CompositionService } from "./composition-service.js";
import {
  bundleEntrypoint,
  validateBundleArchive,
  type R2BundleRepository,
} from "@skillplane/storage";
import type { Pool, PoolClient } from "pg";
import { authorize, canPerform } from "./authorization.js";
import type { AmendmentPolicyDecision, DecisionDetail } from "./amendment-policy.js";
import { AuthorizationError, DomainError, WorkspaceAccessError } from "./errors.js";
import {
  hashIdempotentRequest,
  validateIdempotencyKey,
  type IdempotencyStore,
} from "./idempotency.js";
import { principalAuditActor, type Principal } from "./principal.js";
import { enqueueCurrentSkillProjection } from "./projection-events.js";
import { nextSemanticVersion } from "@skillplane/shared-domain/version";
import { decodeSignedCursor, encodeSignedCursor } from "./signed-cursor.js";
import {
  parseSemanticBump,
  toSkillVersionRecord,
  type SemanticBump,
} from "./skill-versions.js";
import {
  mapSkillInfrastructureError,
  type SkillRecord,
  type SkillVersionRecord,
} from "./skills.js";
import { withDomainTransaction } from "./transactions.js";
import { insertMutationAudit, type MutationAuditContext } from "./mutation-audit.js";

export type AmendmentReviewStatus = "pending" | "approved" | "rejected" | "superseded";

export interface AmendmentReviewRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly skillId: string;
  readonly proposedVersionId: string;
  readonly status: AmendmentReviewStatus;
  readonly decisionReason: string | null;
  readonly policyDecision: AmendmentPolicyDecision | Readonly<Record<string, unknown>>;
  readonly requestedByActorType: "user" | "service_principal" | "system";
  readonly requestedByActorId: string;
  readonly requestedByAgent: string | null;
  readonly requestedByModel: string | null;
  readonly requestedForUserId: string | null;
  readonly reviewedByActorType: "user" | "service_principal" | "system" | null;
  readonly reviewedByActorId: string | null;
  readonly reviewedByUserId: string | null;
  readonly reviewedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AmendmentReviewDetail {
  readonly review: AmendmentReviewRecord;
  readonly candidate: SkillVersionRecord;
}

export interface WaitingChange {
  readonly reviewId: string;
  readonly versionId: string;
  readonly baseVersionId: string | null;
  readonly skill: { readonly id: string; readonly slug: string; readonly name: string };
  readonly summary: string;
  readonly proposedBump: SemanticBump | null;
  readonly reason: AmendmentPolicyDecision["reason"] | null;
  readonly rule: DecisionDetail["rule"];
  readonly maxBump: DecisionDetail["maxBump"];
  readonly limit: DecisionDetail["limit"];
  readonly sender: {
    readonly actorType: AmendmentReviewRecord["requestedByActorType"];
    readonly actorId: string;
    readonly agent: string | null;
    readonly name: string | null;
  };
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly reviewUrl: string;
  readonly canPublish: boolean;
}

interface WaitingChangeRow {
  readonly review_id: string;
  readonly version_id: string;
  readonly base_version_id: string | null;
  readonly skill_id: string;
  readonly slug: string;
  readonly name: string;
  readonly change_summary: string;
  readonly proposed_bump: SemanticBump | null;
  readonly reason: WaitingChange["reason"];
  readonly decision_detail: DecisionDetail | null;
  readonly actor_type: WaitingChange["sender"]["actorType"];
  readonly actor_id: string;
  readonly agent: string | null;
  readonly created_at: Date;
  readonly cursor_created_at: string;
  readonly updated_at: Date;
  readonly publishable: boolean;
}

export function reviewPageUrl(
  appAuthority: string,
  workspaceSlug: string,
  skillSlug: string,
  reviewId: string,
): string {
  return `${new URL(appAuthority).origin}/${encodeURIComponent(workspaceSlug)}/skills/${encodeURIComponent(skillSlug)}/candidates/${encodeURIComponent(reviewId)}`;
}

/**
 * SQL test, true only when a newer version than `base` is published. Versions are compared as
 * numbers; one with a suffix gives null, so the change keeps waiting. Same test as migration 0066.
 */
export function outdatedBaseSql(base: string, head: string): string {
  const numbers = (version: string) =>
    `CASE WHEN ${version}.semantic_version ~ '^[0-9]+[.][0-9]+[.][0-9]+$'
       THEN string_to_array(${version}.semantic_version, '.')::numeric[] END`;
  return `(${base}.status = 'published' AND ${base}.published_at IS NOT NULL
    AND ${head}.status = 'published' AND ${numbers(base)} < ${numbers(head)})`;
}

export async function supersedeOutdatedReviews(
  client: PoolClient,
  options: {
    readonly workspaceId: string;
    readonly skillId: string;
    readonly currentVersionId: string;
    readonly currentSemanticVersion: string;
  },
): Promise<void> {
  await client.query(
    `WITH outdated AS (
       SELECT review.id, version.id AS version_id
         FROM amendment_reviews review
         JOIN skill_versions version ON version.id = review.proposed_version_id
           AND version.skill_id = review.skill_id AND version.workspace_id = review.workspace_id
         JOIN skills skill ON skill.id = review.skill_id AND skill.workspace_id = review.workspace_id
         JOIN skill_versions base ON base.id = version.base_version_id
           AND base.skill_id = skill.id AND base.workspace_id = skill.workspace_id
         JOIN skill_versions head ON head.id = skill.current_published_version_id
           AND head.skill_id = skill.id AND head.workspace_id = skill.workspace_id
        WHERE skill.workspace_id = $1 AND skill.id = $2 AND head.id = $3
          AND review.status = 'pending' AND version.status = 'pending_review'
          AND ${outdatedBaseSql("base", "head")}
          AND NOT COALESCE(review.decision_detail ? 'outdatedBy0066', false)
     ), marked AS (
       UPDATE amendment_reviews review
          SET status = 'superseded', reviewed_at = now(), updated_at = now(),
              reviewed_by_actor_type = 'system', reviewed_by_actor_id = 'publication',
              decision_reason = $4
         FROM outdated
        WHERE review.id = outdated.id
       RETURNING outdated.version_id
     )
     UPDATE skill_versions version
        SET status = 'rejected'
       FROM marked WHERE version.id = marked.version_id`,
    [
      options.workspaceId,
      options.skillId,
      options.currentVersionId,
      `Superseded by version ${options.currentSemanticVersion} (${options.currentVersionId})`,
    ],
  );
}

export async function recordReviewDecision(
  client: PoolClient,
  principal: Principal,
  reviewId: string,
  status: "approved" | "rejected",
  reason: string | null,
  withdrawn = false,
): Promise<void> {
  const actor = principalAuditActor(principal);
  await client.query(
    `UPDATE amendment_reviews
        SET status = $2, decision_reason = $3,
            reviewed_by_actor_type = $4, reviewed_by_actor_id = $5,
            reviewed_by_user_id = $6, reviewed_at = now(), updated_at = now(),
            decision_detail = CASE WHEN $7
              THEN COALESCE(decision_detail, '{}'::jsonb) || '{"withdrawn": true}'::jsonb
              ELSE decision_detail END
      WHERE id = $1 AND status = 'pending'`,
    [
      reviewId,
      status,
      reason,
      actor.actorType,
      actor.actorId,
      principal.kind === "user" ? principal.userId : null,
      withdrawn,
    ],
  );
}

interface ReviewRow {
  readonly review_id: string;
  readonly workspace_id: string;
  readonly skill_id: string;
  readonly proposed_version_id: string;
  readonly review_status: AmendmentReviewStatus;
  readonly decision_reason: string | null;
  readonly withdrawn: boolean | null;
  readonly review_policy_decision: AmendmentReviewRecord["policyDecision"];
  readonly requested_by_actor_type: AmendmentReviewRecord["requestedByActorType"];
  readonly requested_by_actor_id: string;
  readonly requested_by_agent: string | null;
  readonly requested_by_model: string | null;
  readonly requested_for_user_id: string | null;
  readonly reviewed_by_actor_type: AmendmentReviewRecord["reviewedByActorType"];
  readonly reviewed_by_actor_id: string | null;
  readonly reviewed_by_user_id: string | null;
  readonly reviewed_at: Date | null;
  readonly review_created_at: Date;
  readonly review_updated_at: Date;
  readonly id: string;
  readonly revision: number;
  readonly semantic_version: string | null;
  readonly status: SkillVersionRecord["status"];
  readonly base_version_id: string | null;
  readonly proposed_bump: SemanticBump | null;
  readonly source: SkillVersionRecord["source"];
  readonly content_digest: `sha256:${string}`;
  readonly r2_object_key: string;
  readonly bundle_byte_size: string | number;
  readonly manifest: SkillVersionRecord["manifest"];
  readonly learning_metadata: SkillVersionRecord["learningMetadata"];
  readonly amendment_operations: SkillVersionRecord["amendmentOperations"];
  readonly caller_declaration: SkillVersionRecord["callerDeclaration"];
  readonly policy_decision: SkillVersionRecord["policyDecision"];
  readonly change_summary: string;
  readonly created_by_actor_type: SkillVersionRecord["createdByActorType"];
  readonly created_by_actor_id: string;
  readonly created_by_agent: string | null;
  readonly created_by_model: string | null;
  readonly created_for_user_id: string | null;
  readonly published_at: Date | null;
  readonly created_at: Date;
}

interface ReviewSkillRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly tags: string[];
  readonly visibility: SkillRecord["visibility"];
  readonly kind: SkillRecord["kind"];
  readonly current_published_version_id: string | null;
  readonly semantic_version: string | null;
  readonly archived_at: Date | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

const REVIEW_SELECT = `
  SELECT review.id AS review_id, review.workspace_id, review.skill_id,
         review.proposed_version_id, review.status AS review_status,
         review.decision_reason,
         review.decision_detail @> '{"withdrawn": true}'::jsonb AS withdrawn,
         review.policy_decision AS review_policy_decision,
         review.requested_by_actor_type, review.requested_by_actor_id,
         review.requested_by_agent, review.requested_by_model,
         review.requested_for_user_id, review.reviewed_by_actor_type,
         review.reviewed_by_actor_id, review.reviewed_by_user_id,
         review.reviewed_at, review.created_at AS review_created_at,
         review.updated_at AS review_updated_at,
         version.id, version.revision, version.semantic_version,
         version.status, version.base_version_id, version.proposed_bump,
         version.source, version.content_digest, version.r2_object_key,
         version.bundle_byte_size, version.manifest, version.learning_metadata,
         version.amendment_operations, version.caller_declaration,
         version.policy_decision, version.change_summary,
         version.created_by_actor_type, version.created_by_actor_id,
         version.created_by_agent, version.created_by_model,
         version.created_for_user_id, version.published_at, version.created_at
    FROM amendment_reviews review
    JOIN skill_versions version
      ON version.id = review.proposed_version_id
     AND version.workspace_id = review.workspace_id
     AND version.skill_id = review.skill_id`;

const WITHDRAWN_PREFIX = "Withdrawn by sender: ";

function noLongerPending(): DomainError {
  return new DomainError(
    "SKILL_PUBLISH_CONFLICT",
    "The amendment review is no longer pending",
    409,
  );
}

function toRecord(row: ReviewRow): AmendmentReviewRecord {
  return {
    id: row.review_id,
    workspaceId: row.workspace_id,
    skillId: row.skill_id,
    proposedVersionId: row.proposed_version_id,
    status: row.review_status,
    decisionReason: row.decision_reason,
    policyDecision: row.review_policy_decision,
    requestedByActorType: row.requested_by_actor_type,
    requestedByActorId: row.requested_by_actor_id,
    requestedByAgent: row.requested_by_agent,
    requestedByModel: row.requested_by_model,
    requestedForUserId: row.requested_for_user_id,
    reviewedByActorType: row.reviewed_by_actor_type,
    reviewedByActorId: row.reviewed_by_actor_id,
    reviewedByUserId: row.reviewed_by_user_id,
    reviewedAt: row.reviewed_at?.toISOString() ?? null,
    createdAt: row.review_created_at.toISOString(),
    updatedAt: row.review_updated_at.toISOString(),
  };
}

function toDetail(row: ReviewRow): AmendmentReviewDetail {
  return {
    review: toRecord(row),
    candidate: toSkillVersionRecord(row),
  };
}

function decisionReason(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 2_000) {
    throw new DomainError(
      "VALIDATION_FAILED",
      "A review reason between 1 and 2,000 characters is required",
      400,
      { field: "reason" },
    );
  }
  return value.trim();
}

function semverConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === "skill_versions_skill_semver_unique"
  );
}

export class AmendmentReviewService {
  constructor(
    private readonly pool: Pool,
    private readonly storage: R2BundleRepository,
    private readonly idempotency: IdempotencyStore,
    private readonly composition = new CompositionService(pool, storage),
    private readonly listing?: {
      readonly controlPool: Pool;
      readonly appAuthority: string;
      readonly cursorSecret: string;
    },
  ) {}

  async listWaiting(options: {
    readonly principal: Principal;
    readonly limit?: number;
    readonly cursor?: string | null;
  }): Promise<{
    readonly changes: WaitingChange[];
    readonly total: number;
    readonly nextCursor: string | null;
  }> {
    const { principal, cursor } = options;
    authorize(principal, "skills:read");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new DomainError(
        "VALIDATION_FAILED",
        "limit must be an integer between 1 and 100",
        400,
        {
          field: "limit",
        },
      );
    }
    if (!this.listing) throw new Error("Waiting change listing is not configured");
    const { appAuthority, controlPool, cursorSecret } = this.listing;
    const scope = {
      purpose: "waiting-changes",
      workspaceId: principal.workspaceId,
      filters: { actorType: principal.kind, actorId: principal.actorId },
    };
    const boundary =
      cursor == null ? null : await decodeSignedCursor(cursorSecret, cursor, scope);
    if (
      boundary &&
      (typeof boundary.createdAt !== "string" ||
        !Number.isFinite(Date.parse(boundary.createdAt)) ||
        typeof boundary.id !== "string" ||
        !boundary.id)
    ) {
      throw new DomainError("CURSOR_INVALID", "The cursor is invalid", 400);
    }
    const [workspace, result] = await Promise.all([
      controlPool.query<{ slug: string }>("SELECT slug FROM workspaces WHERE id = $1", [
        principal.workspaceId,
      ]),
      this.pool.query<WaitingChangeRow & { total: string }>(
        `WITH waiting AS (
           SELECT review.id AS review_id, version.id AS version_id, version.base_version_id,
                  skill.id AS skill_id, skill.slug, skill.name, version.change_summary,
                  version.proposed_bump, review.policy_decision->>'reason' AS reason,
                  review.decision_detail, review.requested_by_actor_type AS actor_type,
                  review.requested_by_actor_id AS actor_id, review.requested_by_agent AS agent,
                  review.created_at, review.updated_at,
                  to_char(review.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
                  (skill.archived_at IS NULL AND head.semantic_version IS NOT NULL
                   AND version.base_version_id = head.id) IS TRUE AS publishable
             FROM amendment_reviews review
             JOIN skill_versions version ON version.id = review.proposed_version_id
               AND version.workspace_id = review.workspace_id AND version.skill_id = review.skill_id
             JOIN skills skill ON skill.id = review.skill_id AND skill.workspace_id = review.workspace_id
             LEFT JOIN skill_versions head ON head.id = skill.current_published_version_id
               AND head.workspace_id = skill.workspace_id AND head.skill_id = skill.id
            WHERE review.workspace_id = $1
              AND review.status = 'pending' AND version.status = 'pending_review'
         ), page AS (
           SELECT * FROM waiting
            WHERE $2::timestamptz IS NULL OR (created_at, review_id) > ($2::timestamptz, $3::text)
            ORDER BY created_at, review_id
            LIMIT $4
         )
         SELECT counts.total, page.*
           FROM (SELECT count(*) AS total FROM waiting) counts
           LEFT JOIN page ON true
          ORDER BY page.created_at, page.review_id`,
        [
          principal.workspaceId,
          boundary?.createdAt ?? null,
          boundary?.id ?? null,
          limit + 1,
        ],
      ),
    ]);
    const workspaceSlug = workspace.rows[0]?.slug;
    if (!workspaceSlug) throw new WorkspaceAccessError();
    const rows = result.rows.filter((row) => row.review_id).slice(0, limit);
    const userIds = rows
      .filter((row) => row.actor_type === "user")
      .map((row) => row.actor_id);
    const serviceIds = rows
      .filter((row) => row.actor_type === "service_principal")
      .map((row) => row.actor_id);
    const names = await controlPool.query<{
      actor_type: string;
      actor_id: string;
      name: string | null;
    }>(
      `SELECT 'user' AS actor_type, account.id AS actor_id, account.metadata->>'displayName' AS name
         FROM authfn_users account
         JOIN workspace_memberships member ON member.user_id = account.id
        WHERE member.workspace_id = $1 AND account.id = ANY($2::text[])
        UNION ALL
       SELECT 'service_principal', id, name FROM service_principals
        WHERE workspace_id = $1 AND id = ANY($3::text[])`,
      [principal.workspaceId, userIds, serviceIds],
    );
    const senderNames = new Map(
      names.rows.map((row) => [`${row.actor_type}:${row.actor_id}`, row.name]),
    );
    const mayPublish =
      principal.kind === "user" && canPerform(principal, "skills:publish");
    const changes = rows.map((row): WaitingChange => {
      const { rule, maxBump, limit } = row.decision_detail ?? {};
      return {
        reviewId: row.review_id,
        versionId: row.version_id,
        baseVersionId: row.base_version_id,
        skill: { id: row.skill_id, slug: row.slug, name: row.name },
        summary: row.change_summary,
        proposedBump: row.proposed_bump,
        reason: row.reason,
        rule: rule ? { source: rule.source, index: rule.index } : null,
        maxBump: maxBump ?? null,
        limit: limit
          ? {
              scope: limit.scope,
              used: limit.used,
              allowed: limit.allowed,
              resetsAt: limit.resetsAt,
            }
          : null,
        sender: {
          actorType: row.actor_type,
          actorId: row.actor_id,
          agent: row.agent,
          name: senderNames.get(`${row.actor_type}:${row.actor_id}`) ?? null,
        },
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        reviewUrl: reviewPageUrl(appAuthority, workspaceSlug, row.slug, row.review_id),
        canPublish: mayPublish && row.publishable,
      };
    });
    const last = result.rows.length > limit ? rows.at(-1) : undefined;
    return {
      changes,
      total: Number(result.rows[0]?.total ?? 0),
      nextCursor: last
        ? await encodeSignedCursor(cursorSecret, scope, {
            createdAt: last.cursor_created_at,
            id: last.review_id,
          })
        : null,
    };
  }

  async withdraw(options: {
    readonly principal: Principal;
    readonly skillId?: string;
    readonly reviewId: string;
    readonly reason: unknown;
    readonly idempotencyKey: string;
    readonly requestId: string;
    readonly fencingEpoch?: number;
    readonly auditContext?: MutationAuditContext;
  }): Promise<AmendmentReviewDetail> {
    const { principal, reviewId, skillId, fencingEpoch } = options;
    authorize(principal, "skills:amend");
    const reason = WITHDRAWN_PREFIX + decisionReason(options.reason);
    if (reason.length > 2_000) {
      throw new DomainError(
        "VALIDATION_FAILED",
        `A withdrawal reason may contain at most ${String(2_000 - WITHDRAWN_PREFIX.length)} characters`,
        400,
        {
          field: "reason",
        },
      );
    }
    validateIdempotencyKey(options.idempotencyKey);
    const notFound = () =>
      new DomainError("REVIEW_NOT_FOUND", "Review was not found", 404);
    return withDomainTransaction(
      this.pool,
      options.requestId,
      async ({ client }) => {
        const values = [principal.workspaceId, reviewId, skillId ?? null];
        const skill = await client.query(
          `SELECT skill.id FROM skills skill
             JOIN amendment_reviews review ON review.skill_id = skill.id
               AND review.workspace_id = skill.workspace_id
            WHERE review.workspace_id = $1 AND review.id = $2
              AND ($3::text IS NULL OR skill.id = $3)
            FOR UPDATE OF skill`,
          values,
        );
        if (skill.rowCount !== 1) throw notFound();
        const query = `${REVIEW_SELECT}
           WHERE review.workspace_id = $1 AND review.id = $2
             AND ($3::text IS NULL OR review.skill_id = $3)`;
        const result = await client.query<ReviewRow>(
          `${query} FOR UPDATE OF review, version`,
          values,
        );
        const row = result.rows[0];
        if (!row) throw notFound();
        const actor = principalAuditActor(principal);
        if (
          row.requested_by_actor_type !== actor.actorType ||
          row.requested_by_actor_id !== actor.actorId
        ) {
          throw new AuthorizationError();
        }
        if (
          row.withdrawn &&
          row.review_status === "rejected" &&
          row.status === "rejected"
        ) {
          return toDetail(row);
        }
        if (row.review_status !== "pending" || row.status !== "pending_review") {
          throw noLongerPending();
        }
        await recordReviewDecision(
          client,
          principal,
          reviewId,
          "rejected",
          reason,
          true,
        );
        await client.query(
          "UPDATE skill_versions SET status = 'rejected' WHERE id = $1",
          [row.id],
        );
        await insertMutationAudit(client, principal, options.auditContext, {
          eventType: "amendment.review.withdrawn",
          action: "skills:amend",
          requestId: options.requestId,
          resourceType: "amendment_review",
          resourceId: reviewId,
          skillId: row.skill_id,
          versionId: row.id,
          metadata: { decisionReasonProvided: true },
        });
        const updated = await client.query<ReviewRow>(query, values);
        const final = updated.rows[0];
        if (!final) throw notFound();
        return toDetail(final);
      },
      { fencingEpoch },
    );
  }

  async list(options: {
    readonly skillId: string;
    readonly principal: Principal;
    readonly status?: AmendmentReviewStatus | "all";
    readonly proposedVersionId?: string;
    readonly limit?: number;
  }): Promise<readonly AmendmentReviewDetail[]> {
    authorize(options.principal, "skills:read");
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
    const status = options.status ?? "all";
    if (
      status !== "all" &&
      !["pending", "approved", "rejected", "superseded"].includes(status)
    ) {
      throw new DomainError("VALIDATION_FAILED", "Review status is invalid", 400);
    }
    const proposedVersionId = options.proposedVersionId;
    if (
      proposedVersionId !== undefined &&
      (typeof proposedVersionId !== "string" ||
        !proposedVersionId.trim() ||
        proposedVersionId.length > 200)
    ) {
      throw new DomainError(
        "VALIDATION_FAILED",
        "proposedVersionId must be a non-empty identifier",
        400,
        { field: "proposedVersionId" },
      );
    }
    // A proposed version has at most one review, so the exact lookup is never truncated.
    const result = await this.pool.query<ReviewRow>(
      `${REVIEW_SELECT}
        WHERE review.workspace_id = $1 AND review.skill_id = $2
          AND ($3::text = 'all' OR review.status = $3)
          AND ($5::text IS NULL OR review.proposed_version_id = $5)
        ORDER BY review.created_at DESC, review.id DESC
        LIMIT $4`,
      [
        options.principal.workspaceId,
        options.skillId,
        status,
        limit,
        proposedVersionId ?? null,
      ],
    );
    if (result.rows.length === 0) {
      const skill = await this.pool.query(
        "SELECT 1 FROM skills WHERE id = $1 AND workspace_id = $2",
        [options.skillId, options.principal.workspaceId],
      );
      if (!skill.rows[0]) {
        throw new DomainError("SKILL_NOT_FOUND", "Skill was not found", 404);
      }
    }
    return result.rows.map(toDetail);
  }

  async get(options: {
    readonly skillId: string;
    readonly reviewId: string;
    readonly principal: Principal;
  }): Promise<AmendmentReviewDetail> {
    authorize(options.principal, "skills:read");
    const result = await this.pool.query<ReviewRow>(
      `${REVIEW_SELECT}
        WHERE review.workspace_id = $1 AND review.skill_id = $2
          AND review.id = $3
        LIMIT 1`,
      [options.principal.workspaceId, options.skillId, options.reviewId],
    );
    const row = result.rows[0];
    if (!row) throw new DomainError("REVIEW_NOT_FOUND", "Review was not found", 404);
    return toDetail(row);
  }

  async approve(options: {
    readonly skillId: string;
    readonly reviewId: string;
    readonly principal: Principal;
    readonly reason: unknown;
    readonly expectedUpdatedAt?: string;
    readonly idempotencyKey: string;
    readonly requestId: string;
    readonly fencingEpoch?: number;
    readonly auditContext?: MutationAuditContext;
  }): Promise<AmendmentReviewDetail> {
    authorize(options.principal, "skills:publish");
    const reason = decisionReason(options.reason);
    return this.decide({ ...options, reason, decision: "approved" });
  }

  async reject(options: {
    readonly skillId: string;
    readonly reviewId: string;
    readonly principal: Principal;
    readonly reason: unknown;
    readonly expectedUpdatedAt?: string;
    readonly idempotencyKey: string;
    readonly requestId: string;
    readonly fencingEpoch?: number;
    readonly auditContext?: MutationAuditContext;
  }): Promise<AmendmentReviewDetail> {
    authorize(options.principal, "skills:publish");
    const reason = decisionReason(options.reason);
    return this.decide({ ...options, reason, decision: "rejected" });
  }

  private async decide(options: {
    readonly skillId: string;
    readonly reviewId: string;
    readonly principal: Principal;
    readonly reason: string;
    readonly decision: "approved" | "rejected";
    readonly expectedUpdatedAt?: string;
    readonly idempotencyKey: string;
    readonly requestId: string;
    readonly fencingEpoch?: number;
    readonly auditContext?: MutationAuditContext;
  }): Promise<AmendmentReviewDetail> {
    const expectedUpdatedAt = (() => {
      if (options.expectedUpdatedAt === undefined) return undefined;
      const timestamp = Date.parse(options.expectedUpdatedAt);
      if (!Number.isFinite(timestamp)) {
        throw new DomainError(
          "VALIDATION_FAILED",
          "expectedUpdatedAt must be an ISO 8601 timestamp",
          400,
          { field: "expectedUpdatedAt" },
        );
      }
      return new Date(timestamp).toISOString();
    })();
    const requestHash = await hashIdempotentRequest({
      operation: `amendment.review.${options.decision}`,
      skillId: options.skillId,
      reviewId: options.reviewId,
      reason: options.reason,
      expectedUpdatedAt: expectedUpdatedAt ?? null,
    });
    const claim = await this.idempotency.claim<{ detail: AmendmentReviewDetail }>({
      workspaceId: options.principal.workspaceId,
      principal: options.principal,
      operation: `amendment.review.${options.decision}:${options.reviewId}`,
      key: options.idempotencyKey,
      requestHash,
      fencingEpoch: options.fencingEpoch,
    });
    if (claim.state === "replay") return claim.responseBody.detail;
    try {
      let instructions: string | null = null;
      let composite = false;
      if (options.decision === "approved") {
        const existing = await this.get({
          skillId: options.skillId,
          reviewId: options.reviewId,
          principal: options.principal,
        });
        if (existing.review.status !== "pending") {
          throw noLongerPending();
        }
        const stored = await this.storage.getCanonicalBundle(
          existing.candidate.objectKey,
          existing.candidate.digest,
        );
        const bundle = await validateBundleArchive(stored.bytes);
        composite = bundle.skill.formatVersion === 2;
        const entrypoint = bundleEntrypoint(bundle.skill);
        const markdown = bundle.files.get(entrypoint);
        if (!markdown) {
          throw new DomainError(
            "SKILL_BUNDLE_INVALID",
            `Candidate bundle is missing ${entrypoint}`,
            400,
          );
        }
        instructions = new TextDecoder("utf-8", { fatal: true }).decode(markdown);
      }
      return await withDomainTransaction(
        this.pool,
        options.requestId,
        async ({ client }) => {
          const state = await client.query<{
            current_published_version_id: string | null;
            current_semantic_version: string | null;
            archived_at: Date | null;
          }>(
            `SELECT skill.current_published_version_id,
                    current.semantic_version AS current_semantic_version,
                    skill.archived_at
               FROM skills skill
               LEFT JOIN skill_versions current
                 ON current.id = skill.current_published_version_id
              WHERE skill.id = $1 AND skill.workspace_id = $2
              FOR UPDATE OF skill`,
            [options.skillId, options.principal.workspaceId],
          );
          const current = state.rows[0];
          const locked = await client.query<ReviewRow>(
            `${REVIEW_SELECT}
             WHERE review.workspace_id = $1 AND review.skill_id = $2
               AND review.id = $3
             FOR UPDATE OF review, version`,
            [options.principal.workspaceId, options.skillId, options.reviewId],
          );
          const row = locked.rows[0];
          if (!row) {
            throw new DomainError("REVIEW_NOT_FOUND", "Review was not found", 404);
          }
          if (row.review_status !== "pending" || row.status !== "pending_review") {
            throw noLongerPending();
          }
          if (
            expectedUpdatedAt !== undefined &&
            row.review_updated_at.toISOString() !== expectedUpdatedAt
          ) {
            throw new DomainError(
              "SKILL_PUBLISH_CONFLICT",
              "The amendment review changed after it was read",
              409,
              { currentUpdatedAt: row.review_updated_at.toISOString() },
            );
          }
          let semanticVersion: string | null = null;
          if (options.decision === "approved") {
            if (current?.archived_at) {
              throw new DomainError(
                "SKILL_ARCHIVED",
                "Archived skills cannot publish candidates",
                409,
              );
            }
            if (
              !current?.current_published_version_id ||
              !current.current_semantic_version ||
              row.base_version_id !== current.current_published_version_id
            ) {
              throw new DomainError(
                "SKILL_PUBLISH_CONFLICT",
                "The published version changed after this candidate was created",
                409,
                { currentVersionId: current?.current_published_version_id ?? null },
              );
            }
            if (composite) {
              const visibility = await client.query<{ visibility: string }>(
                "SELECT visibility FROM skills WHERE id=$1",
                [options.skillId],
              );
              await this.composition.validatePublication(
                row.id,
                options.principal,
                visibility.rows[0]?.visibility ?? "private",
                client,
              );
            }
            semanticVersion = nextSemanticVersion(
              current.current_semantic_version,
              parseSemanticBump(row.proposed_bump),
            );
            await client.query(
              `UPDATE skill_versions
                  SET status = 'published', semantic_version = $2,
                      published_at = now()
                WHERE id = $1 AND status = 'pending_review'`,
              [row.id, semanticVersion],
            );
            await client.query(
              `UPDATE skills
                  SET current_published_version_id = $2,
                      published_search_text = $3, updated_at = now()
                WHERE id = $1`,
              [options.skillId, row.id, instructions],
            );
          } else {
            await client.query(
              `UPDATE skill_versions SET status = 'rejected'
                WHERE id = $1 AND status = 'pending_review'`,
              [row.id],
            );
          }
          await recordReviewDecision(
            client,
            options.principal,
            options.reviewId,
            options.decision,
            options.reason,
          );
          if (semanticVersion !== null) {
            await supersedeOutdatedReviews(client, {
              workspaceId: options.principal.workspaceId,
              skillId: options.skillId,
              currentVersionId: row.id,
              currentSemanticVersion: semanticVersion,
            });
          }
          await insertMutationAudit(client, options.principal, options.auditContext, {
            eventType: `amendment.review.${options.decision}`,
            action: "skills:publish",
            requestId: options.requestId,
            resourceType: "amendment_review",
            resourceId: options.reviewId,
            skillId: options.skillId,
            versionId: row.id,
            metadata: {
              decisionReasonProvided: options.reason.trim().length > 0,
              semanticVersion,
            },
          });
          const final = await client.query<ReviewRow>(
            `${REVIEW_SELECT}
              WHERE review.id = $1 AND review.workspace_id = $2
              LIMIT 1`,
            [options.reviewId, options.principal.workspaceId],
          );
          const finalRow = final.rows[0];
          if (!finalRow) {
            throw new DomainError(
              "REVIEW_NOT_FOUND",
              "Amendment review was not found",
              404,
            );
          }
          const detail = toDetail(finalRow);
          if (options.decision === "approved") {
            const skillResult = await client.query<ReviewSkillRow>(
              `SELECT skill.id, skill.workspace_id, skill.slug, skill.name,
                      skill.description, skill.tags, skill.visibility,
                      skill.kind, skill.current_published_version_id,
                      version.semantic_version, skill.archived_at,
                      skill.created_at, skill.updated_at
                 FROM skills skill
                 LEFT JOIN skill_versions version
                   ON version.id = skill.current_published_version_id
                WHERE skill.id = $1 AND skill.workspace_id = $2
                LIMIT 1`,
              [options.skillId, options.principal.workspaceId],
            );
            const projected = skillResult.rows[0];
            if (!projected) {
              throw new DomainError("SKILL_NOT_FOUND", "Skill was not found", 404);
            }
            await enqueueCurrentSkillProjection(client, {
              skill: {
                id: projected.id,
                workspaceId: projected.workspace_id,
                slug: projected.slug,
                name: projected.name,
                description: projected.description,
                tags: projected.tags,
                visibility: projected.visibility,
                kind: projected.kind,
                currentPublishedVersionId: projected.current_published_version_id,
                currentSemanticVersion: projected.semantic_version,
                archivedAt: projected.archived_at?.toISOString() ?? null,
                createdAt: projected.created_at.toISOString(),
                updatedAt: projected.updated_at.toISOString(),
              },
              fencingEpoch: options.fencingEpoch,
            });
          }
          await this.idempotency.complete(client, claim.identity, 200, { detail });
          return detail;
        },
        { fencingEpoch: options.fencingEpoch },
      );
    } catch (error) {
      await this.idempotency
        .release(claim.identity, options.fencingEpoch)
        .catch(() => undefined);
      if (semverConflict(error)) {
        throw new DomainError(
          "SKILL_PUBLISH_CONFLICT",
          "Another candidate won this semantic version",
          409,
        );
      }
      return mapSkillInfrastructureError(error);
    }
  }
}
