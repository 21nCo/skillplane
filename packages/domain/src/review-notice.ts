import { setCurrentWorkspaceRoutingEpoch } from "@skillplane/observability";
import type { Pool, PoolClient } from "pg";
import { reviewPageUrl } from "./amendments.js";
import { authorize } from "./authorization.js";
import { enqueueJob, type BackgroundJobRun } from "./background-jobs.js";
import { AuthorizationError, DomainError } from "./errors.js";
import { hashIdempotentRequest, type IdempotencyStore } from "./idempotency.js";
import { insertPrincipalAudit, type MutationAuditContext } from "./mutation-audit.js";
import type { Principal } from "./principal.js";
import { outdatedBaseSql } from "./reviews.js";
import type { SemanticBump } from "./skill-versions.js";
import { withDomainTransaction } from "./transactions.js";

const JOB_KIND = "review.notice";
const BATCH_DELAY_MS = 15 * 60_000;
const MAX_RECIPIENTS = 50;
const UPDATE_OPERATION = "workspace.review_notice.update";

export interface WorkspaceReviewNotice {
  readonly recipients: "owners_and_admins" | "members" | "nobody";
  readonly memberIds: readonly string[];
}

export interface StoredWorkspaceReviewNotice extends WorkspaceReviewNotice {
  readonly updatedAt: string;
  readonly updatedBy: string;
}

interface NoticeRow {
  readonly recipients: WorkspaceReviewNotice["recipients"];
  readonly member_ids: string[];
  readonly active_since: string | null;
  readonly updated_at: Date;
  readonly updated_by: string;
}

function invalid(field: string, message: string): never {
  throw new DomainError("REVIEW_NOTICE_INVALID", message, 400, { field });
}

export function parseWorkspaceReviewNotice(value: unknown): WorkspaceReviewNotice {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => key !== "recipients" && key !== "memberIds")
  ) {
    return invalid("notice", "The review notice must contain recipients and memberIds");
  }
  const { recipients, memberIds } = value as Record<string, unknown>;
  if (
    recipients !== "owners_and_admins" &&
    recipients !== "members" &&
    recipients !== "nobody"
  ) {
    return invalid(
      "notice.recipients",
      "Choose owners and admins, named members, or nobody",
    );
  }
  if (
    !Array.isArray(memberIds) ||
    (recipients === "members"
      ? memberIds.length < 1 || memberIds.length > MAX_RECIPIENTS
      : memberIds.length !== 0)
  ) {
    return invalid(
      "notice.memberIds",
      recipients === "members"
        ? "Choose 1 to 50 members"
        : "Only named members take member ids",
    );
  }
  const ids = Array.from(memberIds, (id: unknown) => {
    if (
      typeof id !== "string" ||
      !id.trim() ||
      id.trim().length > 240 ||
      id.includes("\u0000") ||
      /[\uD800-\uDFFF]/u.test(id)
    ) {
      return invalid("notice.memberIds", "Each member must have a valid id");
    }
    return id.trim();
  });
  if (ids.length !== new Set(ids).size) {
    return invalid("notice.memberIds", "Choose each member once");
  }
  return { recipients, memberIds: ids };
}

function isIsoTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/u.test(
      value,
    ) ||
    value.startsWith("0000") ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  const day = value.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
}

export async function lockWorkspaceReviewNotice(
  client: PoolClient,
  workspaceId: string,
  mode: "share" | "exclusive",
): Promise<void> {
  const lock =
    mode === "share" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock";
  await client.query(`SELECT ${lock}(hashtextextended($1, 0))`, [
    `review-notice:${workspaceId}`,
  ]);
}

async function readNotice(client: Pick<PoolClient, "query">, workspaceId: string) {
  const { rows } = await client.query<NoticeRow>(
    `SELECT recipients, member_ids, active_since::text, updated_at, updated_by
       FROM workspace_review_notices WHERE workspace_id = $1`,
    [workspaceId],
  );
  return rows[0];
}

function storedNotice(row: NoticeRow | undefined): StoredWorkspaceReviewNotice | null {
  return row
    ? {
        recipients: row.recipients,
        memberIds: row.member_ids,
        updatedAt: row.updated_at.toISOString(),
        updatedBy: row.updated_by,
      }
    : null;
}

export class WorkspaceReviewNoticeService {
  constructor(
    private readonly pool: Pool,
    private readonly idempotency: IdempotencyStore,
    private readonly controlPool: Pool = pool,
  ) {}

  async get({ principal }: { readonly principal: Principal }) {
    if (principal.kind !== "user") throw new AuthorizationError();
    authorize(principal, "skills:read");
    return storedNotice(await readNotice(this.pool, principal.workspaceId));
  }

  async put(options: {
    readonly principal: Principal;
    readonly notice: unknown;
    readonly expectedUpdatedAt: unknown;
    readonly idempotencyKey: string;
    readonly requestId: string;
    readonly fencingEpoch?: number;
    readonly auditContext?: MutationAuditContext;
  }): Promise<StoredWorkspaceReviewNotice | null> {
    const { principal, requestId, fencingEpoch } = options;
    authorize(principal, "skills:publish");
    if (
      principal.kind !== "user" ||
      (principal.role !== "owner" && principal.role !== "admin")
    ) {
      throw new AuthorizationError();
    }
    const notice =
      options.notice === null ? null : parseWorkspaceReviewNotice(options.notice);
    const expected = options.expectedUpdatedAt;
    if (expected !== null && !isIsoTimestamp(expected)) {
      return invalid(
        "expectedUpdatedAt",
        "expectedUpdatedAt must be a timestamp or null",
      );
    }
    const expectedUpdatedAt =
      expected === null ? null : new Date(expected).toISOString();
    const { workspaceId } = principal;
    const claim = await this.idempotency.claim<{
      notice: StoredWorkspaceReviewNotice | null;
    }>({
      workspaceId,
      principal,
      operation: UPDATE_OPERATION,
      key: options.idempotencyKey,
      requestHash: await hashIdempotentRequest({
        operation: UPDATE_OPERATION,
        notice,
        expectedUpdatedAt,
      }),
      fencingEpoch,
    });
    if (claim.state === "replay") return claim.responseBody.notice;

    try {
      return await withDomainTransaction(
        this.pool,
        requestId,
        async ({ client }) => {
          await lockWorkspaceReviewNotice(client, workspaceId, "exclusive");
          const previousRow = await readNotice(client, workspaceId);
          const previousNotice = storedNotice(previousRow);
          const newIds =
            notice?.memberIds.filter((id) => !previousNotice?.memberIds.includes(id)) ??
            [];
          if (newIds.length) {
            const control = this.controlPool === this.pool ? client : this.controlPool;
            const { rowCount } = await control.query(
              `SELECT user_id FROM workspace_memberships
              WHERE workspace_id = $1 AND user_id = ANY($2::text[])`,
              [workspaceId, newIds],
            );
            if (rowCount !== newIds.length) {
              invalid(
                "notice.memberIds",
                "Each new recipient must be a workspace member",
              );
            }
          }
          const currentUpdatedAt = previousNotice?.updatedAt ?? null;
          if (currentUpdatedAt !== expectedUpdatedAt) {
            throw new DomainError(
              "REVIEW_NOTICE_CONFLICT",
              "The review notice changed after it was read",
              409,
              {
                currentUpdatedAt,
              },
            );
          }

          let stored: StoredWorkspaceReviewNotice | null = null;
          if (notice) {
            const { rows } = await client.query<NoticeRow>(
              `INSERT INTO workspace_review_notices
               (workspace_id, recipients, member_ids, active_since, updated_at, updated_by)
             VALUES ($1, $2, $3, CASE WHEN $2 = 'nobody' THEN NULL ELSE clock_timestamp() END,
                     clock_timestamp(), $4)
             ON CONFLICT (workspace_id) DO UPDATE SET
               recipients = EXCLUDED.recipients, member_ids = EXCLUDED.member_ids,
               active_since = CASE WHEN EXCLUDED.recipients = 'nobody' THEN NULL
                 ELSE COALESCE(workspace_review_notices.active_since, EXCLUDED.active_since) END,
               updated_at = GREATEST(clock_timestamp(), workspace_review_notices.updated_at + interval '1 millisecond'),
               updated_by = EXCLUDED.updated_by
             RETURNING recipients, member_ids, active_since::text, updated_at, updated_by`,
              [workspaceId, notice.recipients, notice.memberIds, principal.userId],
            );
            stored = storedNotice(rows[0]);
          } else if (previousRow) {
            await client.query(
              "DELETE FROM workspace_review_notices WHERE workspace_id = $1",
              [workspaceId],
            );
            // Clearing the override can expose a deployment default with an older start time.
            await client.query(
              `UPDATE review_notice_deliveries SET state = 'skipped'
              WHERE workspace_id = $1 AND state = 'queued'
                AND ($2::timestamptz IS NULL OR created_at < $2::timestamptz)`,
              [workspaceId, previousRow.active_since],
            );
          }
          await insertPrincipalAudit(client, principal, {
            ...(options.auditContext ? { auditContext: options.auditContext } : {}),
            eventType: stored
              ? "workspace.review_notice.updated"
              : "workspace.review_notice.removed",
            action: "skills:publish",
            requestId,
            resourceType: "workspace",
            resourceId: workspaceId,
            metadata: { previousNotice, notice: stored },
          });
          await this.idempotency.complete(client, claim.identity, 200, {
            notice: stored,
          });
          return stored;
        },
        { fencingEpoch, isolation: "read committed" },
      );
    } catch (error) {
      await this.idempotency
        .release(claim.identity, fencingEpoch)
        .catch(() => undefined);
      throw error;
    }
  }
}

/** Call after inserting the waiting review, with the shared notice lock already held. */
export async function queueReviewNotice(
  client: PoolClient,
  {
    workspaceId,
    reviewId,
  }: { readonly workspaceId: string; readonly reviewId: string },
): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `review-notice-batch:${workspaceId}`,
  ]);
  const open = await client.query<{ idempotency_key: string }>(
    `SELECT idempotency_key FROM background_jobs
      WHERE workspace_id = $1 AND kind = $2 AND state = 'queued' AND run_after > clock_timestamp()
      ORDER BY run_after, id LIMIT 1 FOR UPDATE`,
    [workspaceId, JOB_KIND],
  );
  const batchId =
    open.rows[0]?.idempotency_key ?? `review-notice:${crypto.randomUUID()}`;
  if (!open.rows[0]) {
    // Unrouted amend callers already use epoch 1 at the regional write fence.
    const {
      rows: [clock],
    } = await client.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now,
              set_config('skillplane.workspace_routing_epoch',
                COALESCE(NULLIF(current_setting('skillplane.workspace_routing_epoch', true), ''), '1'),
                true)`,
    );
    if (!clock) throw new Error("Review notice batch time was not returned");
    await enqueueJob(client, {
      workspaceId,
      kind: JOB_KIND,
      payload: { workspaceId, batchId },
      idempotencyKey: batchId,
      runAfter: new Date(clock.now.getTime() + BATCH_DELAY_MS),
    });
  }
  await client.query(
    `INSERT INTO review_notice_deliveries (review_id, workspace_id, batch_id, state, created_at)
     VALUES ($1, $2, $3, 'queued', clock_timestamp()) ON CONFLICT (review_id) DO NOTHING`,
    [reviewId, workspaceId, batchId],
  );
}

export interface ReviewNoticeChange {
  readonly skillName: string;
  readonly proposedBump: SemanticBump | null;
  readonly reason: string | null;
  readonly reviewUrl: string;
}

export interface ReviewNoticeMessage {
  readonly workspaceId: string;
  readonly recipients: readonly string[];
  readonly changes: readonly ReviewNoticeChange[];
}

interface ReviewNoticeJobOptions {
  readonly regionalPool: Pool;
  readonly controlPool: Pool;
  readonly appAuthority?: string | undefined;
  readonly defaultRecipients?: string | undefined;
  readonly defaultSince?: string | undefined;
  readonly send: (
    message: ReviewNoticeMessage,
    signal: AbortSignal,
  ) => Promise<ReviewNoticeDelivery>;
}

/** "unsent" means that no mail was handed over at all, so the next run may send it. */
export type ReviewNoticeDelivery = "sent" | "refused" | "unsent";

export function reviewNoticeDefault(recipients: unknown, since: unknown) {
  return recipients === "owners_and_admins" && isIsoTimestamp(since)
    ? ({ recipients, memberIds: [], activeSince: since } as const)
    : null;
}

interface WaitingReviewRow {
  readonly review_id: string;
  readonly skill_name: string;
  readonly skill_slug: string;
  readonly proposed_bump: SemanticBump | null;
  readonly reason: string | null;
  readonly sender_user_id: string | null;
}

async function waitingReviews(
  client: PoolClient,
  workspaceId: string,
  batchId: string,
  activeSince: string,
) {
  const { rows } = await client.query<WaitingReviewRow>(
    `SELECT d.review_id, s.name AS skill_name, s.slug AS skill_slug, v.proposed_bump,
            r.policy_decision->>'reason' AS reason,
            CASE WHEN r.requested_by_actor_type = 'user' THEN r.requested_by_actor_id END AS sender_user_id
       FROM review_notice_deliveries d
       JOIN amendment_reviews r ON r.id = d.review_id AND r.workspace_id = d.workspace_id
       JOIN skills s ON s.id = r.skill_id AND s.workspace_id = d.workspace_id
       JOIN skill_versions v ON v.id = r.proposed_version_id AND v.skill_id = s.id AND v.workspace_id = d.workspace_id
       LEFT JOIN skill_versions base ON base.id = v.base_version_id AND base.skill_id = s.id AND base.workspace_id = d.workspace_id
       LEFT JOIN skill_versions published ON published.id = s.current_published_version_id
        AND published.skill_id = s.id AND published.workspace_id = d.workspace_id
      WHERE d.workspace_id = $1 AND d.batch_id = $2 AND d.state = 'queued'
        AND d.created_at >= $3::timestamptz AND r.status = 'pending'
        AND v.status = 'pending_review' AND s.archived_at IS NULL
        AND ${outdatedBaseSql("base", "published")} IS NOT TRUE
      ORDER BY d.created_at, d.review_id`,
    [workspaceId, batchId, activeSince],
  );
  return rows;
}

async function loadRecipients(
  control: Pick<Pool, "query">,
  workspaceId: string,
  notice: WorkspaceReviewNotice,
  ownBatchSender: string | null,
) {
  const { rows } = await control.query<{ primary_email: string; slug: string }>(
    `SELECT u.primary_email, w.slug
       FROM workspace_memberships m
       JOIN authfn_users u ON u.id = m.user_id
       JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.workspace_id = $1 AND m.role IN ('owner', 'admin')
        AND ($2::text[] IS NULL OR m.user_id = ANY($2))
        AND m.user_id IS DISTINCT FROM $3
        AND u.primary_email IS NOT NULL
      ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, m.user_id
      LIMIT $4`,
    [
      workspaceId,
      notice.recipients === "members" ? notice.memberIds : null,
      ownBatchSender,
      MAX_RECIPIENTS,
    ],
  );
  return rows;
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

async function claimNotice(
  options: ReviewNoticeJobOptions,
  job: BackgroundJobRun,
  batchId: string,
) {
  return withDomainTransaction(
    options.regionalPool,
    job.id,
    async ({ client }) => {
      await lockWorkspaceReviewNotice(client, job.workspaceId, "share");
      const {
        rows: [pending],
      } = await client.query<{ review_id: string }>(
        `SELECT review_id FROM review_notice_deliveries
        WHERE workspace_id = $1 AND batch_id = $2 AND state = 'queued'
        ORDER BY review_id FOR UPDATE`,
        [job.workspaceId, batchId],
      );
      if (!pending || isAborted(job.signal)) return null;
      await setCurrentWorkspaceRoutingEpoch(client, job.workspaceId);
      const setting = await readNotice(client, job.workspaceId);
      const notice = setting
        ? {
            recipients: setting.recipients,
            memberIds: setting.member_ids,
            activeSince: setting.active_since,
          }
        : reviewNoticeDefault(options.defaultRecipients, options.defaultSince);
      const rows =
        notice?.activeSince && notice.recipients !== "nobody"
          ? await waitingReviews(client, job.workspaceId, batchId, notice.activeSince)
          : [];
      const firstSender = rows[0]?.sender_user_id ?? null;
      const ownBatchSender = rows.every((row) => row.sender_user_id === firstSender)
        ? firstSender
        : null;
      const control =
        options.controlPool === options.regionalPool ? client : options.controlPool;
      const recipients =
        notice && rows.length
          ? await loadRecipients(control, job.workspaceId, notice, ownBatchSender)
          : [];
      const workspaceSlug = recipients[0]?.slug;
      const appAuthority = options.appAuthority;
      if (workspaceSlug && !appAuthority) {
        throw new Error("REVIEW_NOTICE_APP_AUTHORITY_UNAVAILABLE");
      }
      const changes =
        workspaceSlug && appAuthority
          ? rows.map((row) => ({
              skillName: row.skill_name,
              proposedBump: row.proposed_bump,
              reason: row.reason,
              reviewUrl: reviewPageUrl(
                appAuthority,
                workspaceSlug,
                row.skill_slug,
                row.review_id,
              ),
            }))
          : [];
      if (isAborted(job.signal)) return null;
      const reviewIds = changes.length ? rows.map((row) => row.review_id) : [];
      await client.query(
        `UPDATE review_notice_deliveries
          SET state = CASE WHEN review_id = ANY($3::text[]) THEN 'claimed' ELSE 'skipped' END
        WHERE workspace_id = $1 AND batch_id = $2 AND state = 'queued'`,
        [job.workspaceId, batchId, reviewIds],
      );
      return reviewIds.length
        ? {
            reviewIds,
            message: {
              workspaceId: job.workspaceId,
              recipients: recipients.map((row) => row.primary_email),
              changes,
            },
          }
        : null;
    },
    { isolation: "read committed" },
  );
}

export async function runReviewNoticeJob(
  options: ReviewNoticeJobOptions,
  job: BackgroundJobRun,
): Promise<void> {
  const { workspaceId, batchId } = job.payload;
  if (workspaceId !== job.workspaceId || typeof batchId !== "string" || !batchId) {
    throw new Error("REVIEW_NOTICE_JOB_INVALID");
  }
  if (isAborted(job.signal)) return;
  const claim = await claimNotice(options, job, batchId);
  if (!claim) return;

  let result: ReviewNoticeDelivery;
  try {
    result = isAborted(job.signal)
      ? "unsent"
      : await options.send(claim.message, job.signal);
  } catch {
    // The provider may have accepted the mail before the error.
    return;
  }
  if (result !== "unsent" && isAborted(job.signal)) return;
  await withDomainTransaction(
    options.regionalPool,
    job.id,
    async ({ client }) => {
      await setCurrentWorkspaceRoutingEpoch(client, job.workspaceId);
      await client.query(
        `UPDATE review_notice_deliveries
          SET state = $4, sent_at = CASE WHEN $4 = 'sent' THEN clock_timestamp() END
        WHERE workspace_id = $1 AND batch_id = $2 AND review_id = ANY($3::text[])
          AND state = 'claimed'`,
        [
          job.workspaceId,
          batchId,
          claim.reviewIds,
          result === "sent" ? "sent" : "queued",
        ],
      );
    },
    { isolation: "read committed" },
  );
  if (result === "refused") throw new Error("REVIEW_NOTICE_DELIVERY_REFUSED");
  if (result === "unsent") throw new Error("REVIEW_NOTICE_DELIVERY_UNSENT");
}
