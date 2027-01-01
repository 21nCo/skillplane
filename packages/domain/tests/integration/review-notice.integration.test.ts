import assert from "node:assert/strict";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sendProjectionReviewNotice } from "../../../../projection/src/index.js";
import { resolveTestDatabaseUrl } from "../../../db/src/database-url.js";
import { migrateDatabase } from "../../../db/src/migrate.js";
import {
  seedTenantFixture,
  type TenantFixture,
} from "../../../testing/src/fixtures.js";
import {
  createBackgroundJobRegistry,
  drainBackgroundJobs,
  type BackgroundJobRun,
} from "../../src/background-jobs.js";
import { IdempotencyStore } from "../../src/idempotency.js";
import {
  lockWorkspaceReviewNotice,
  queueReviewNotice,
  runReviewNoticeJob,
  WorkspaceReviewNoticeService,
  type ReviewNoticeDelivery,
  type ReviewNoticeMessage,
  type WorkspaceReviewNotice,
} from "../../src/review-notice.js";
import { withDomainTransaction } from "../../src/transactions.js";

const database = `skillplane_notice_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}_test`;
const people = { recipients: "owners_and_admins", memberIds: [] } as const;
const nobody = { recipients: "nobody", memberIds: [] } as const;
const appAuthority = "https://app.example.test";
let admin: Pool;
let pool: Pool;
let control: Pool;
let service: WorkspaceReviewNoticeService;
let tenant: TenantFixture;
let second: TenantFixture;
let third: TenantFixture;
let workspaceId: string;
const send = vi.fn<
  (message: ReviewNoticeMessage, signal: AbortSignal) => Promise<ReviewNoticeDelivery>
>();

beforeAll(async () => {
  const url = new URL(await resolveTestDatabaseUrl());
  url.pathname = "/postgres";
  admin = new Pool({ connectionString: url.toString(), max: 1 });
  await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  url.pathname = `/${database}`;
  await migrateDatabase(url.toString());
  pool = new Pool({ connectionString: url.toString(), max: 4 });
  control = new Pool({ connectionString: url.toString(), max: 2 });
  service = new WorkspaceReviewNoticeService(pool, new IdempotencyStore(pool), control);
  tenant = await seedTenantFixture(url.toString(), "test-notice-owner");
  second = await seedTenantFixture(url.toString(), "test-notice-second");
  third = await seedTenantFixture(url.toString(), "test-notice-third");
  workspaceId = tenant.workspaceId;
}, 120_000);

beforeEach(async () => {
  send.mockReset().mockResolvedValue("sent");
  await pool.query(
    "TRUNCATE review_notice_deliveries, background_jobs, workspace_review_notices",
  );
  await control.query(
    "DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id <> $2",
    [workspaceId, tenant.userId],
  );
  await addMember(second);
  await addMember(third);
});

afterAll(async () => {
  await Promise.all([pool?.end(), control?.end()]);
  if (admin) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
    } finally {
      await admin.end();
    }
  }
});

async function addMember(member: TenantFixture) {
  await control.query(
    `INSERT INTO workspace_memberships (id, workspace_id, user_id, role)
     VALUES ($1, $2, $3, 'admin')`,
    [`test-notice-member-${member.userId}`, workspaceId, member.userId],
  );
}

function setNotice(
  notice: WorkspaceReviewNotice | null,
  expectedUpdatedAt: string | null = null,
) {
  return service.put({
    principal: {
      kind: "user",
      role: "owner",
      userId: tenant.userId,
      actorId: tenant.userId,
      sessionId: "test-notice-session",
      workspaceId,
    },
    notice,
    expectedUpdatedAt,
    idempotencyKey: `test-notice-${crypto.randomUUID()}`,
    requestId: "test-notice-setting",
    fencingEpoch: 1,
  });
}

async function addWaiting(reviewName: string, sender?: TenantFixture, base?: string) {
  const reviewId = `test-review-${reviewName}`;
  const versionId = `test-version-${reviewName}`;
  await withDomainTransaction(
    pool,
    "test-notice-amend",
    async ({ client }) => {
      await lockWorkspaceReviewNotice(client, workspaceId, "share");
      const {
        rows: [skill],
      } = await client.query<{
        next_revision: number;
        current_published_version_id: string;
      }>(
        `UPDATE skills SET next_revision = next_revision + 1 WHERE id = $1
       RETURNING next_revision, current_published_version_id`,
        [tenant.skillId],
      );
      assert(skill);
      await client.query(
        `INSERT INTO skill_versions
         (id, workspace_id, skill_id, revision, status, source, proposed_bump,
          base_version_id, content_digest, r2_object_key, bundle_byte_size, manifest,
          change_summary, created_by_actor_type, created_by_actor_id, created_by_agent, created_by_model)
       SELECT $1, workspace_id, skill_id, $2, 'pending_review', 'agent_amendment', 'patch',
              $3, content_digest, r2_object_key, bundle_byte_size, manifest, 'test private skill content',
              $4, $5, 'test-agent', 'test-model'
         FROM skill_versions WHERE id = $3`,
        [
          versionId,
          skill.next_revision,
          base ?? skill.current_published_version_id,
          sender ? "user" : "service_principal",
          sender?.userId ?? "test-notice-service",
        ],
      );
      await client.query(
        `INSERT INTO amendment_reviews
         (id, workspace_id, skill_id, proposed_version_id, status,
          requested_by_actor_type, requested_by_actor_id, requested_by_agent, requested_by_model,
          policy_decision)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6, 'test-agent', 'test-model',
               '{"outcome":"review_required","reason":"policy_requires_review","matchedRule":null}')`,
        [
          reviewId,
          workspaceId,
          tenant.skillId,
          versionId,
          sender ? "user" : "service_principal",
          sender?.userId ?? "test-notice-service",
        ],
      );
      await queueReviewNotice(client, { workspaceId, reviewId });
    },
    { fencingEpoch: 1 },
  );
  return { reviewId, versionId };
}

function handler(defaultRecipients?: string, defaultSince?: string) {
  return (job: BackgroundJobRun) =>
    runReviewNoticeJob(
      {
        regionalPool: pool,
        controlPool: control,
        appAuthority,
        defaultRecipients,
        defaultSince,
        send,
      },
      job,
    );
}

async function jobRun(signal: AbortSignal): Promise<BackgroundJobRun> {
  const {
    rows: [job],
  } = await pool.query<Pick<BackgroundJobRun, "id" | "payload">>(
    "SELECT id, payload FROM background_jobs",
  );
  assert(job);
  return { ...job, workspaceId, kind: "review.notice", attempt: 1, signal };
}

async function makeDue() {
  await pool.query(
    "UPDATE background_jobs SET run_after = clock_timestamp() - interval '1 second'",
  );
}

function drain(run = handler()) {
  return drainBackgroundJobs({
    database: pool,
    registry: createBackgroundJobRegistry([{ kind: "review.notice", run }]),
    workerId: "test-review-notice-worker",
    maxDurationMs: 15_000,
  });
}

async function states() {
  const { rows } = await pool.query<{ review_id: string; state: string }>(
    "SELECT review_id, state FROM review_notice_deliveries ORDER BY review_id",
  );
  return Object.fromEntries(rows.map((row) => [row.review_id, row.state]));
}

async function emailOf(member: TenantFixture) {
  const { rows } = await control.query<{ primary_email: string }>(
    "SELECT primary_email FROM authfn_users WHERE id = $1",
    [member.userId],
  );
  return rows[0]?.primary_email;
}

it.each([
  [undefined, undefined],
  ["owners_and_admins", undefined],
  [undefined, "2000-01-01T00:00:00Z"],
  ["members", "2000-01-01T00:00:00Z"],
  ["owners_and_admins", "2000-02-30T00:00:00Z"],
])(
  "skips a batch with incomplete or invalid deployment defaults (%s, %s)",
  async (setting, since) => {
    const { reviewId } = await addWaiting(`default-${crypto.randomUUID()}`);
    await makeDue();
    expect(await drain(handler(setting, since))).toMatchObject({ succeeded: 1 });
    expect(await states()).toEqual({ [reviewId]: "skipped" });
    expect(send).not.toHaveBeenCalled();
  },
);

it("skips reviews enqueued or drained before the setting became active", async () => {
  const early = await addWaiting("unconfigured-drained");
  await makeDue();
  await drain();
  const delayed = await addWaiting("unconfigured-delayed");
  await setNotice(people);
  await makeDue();
  await drain();
  expect(await states()).toEqual({
    [early.reviewId]: "skipped",
    [delayed.reviewId]: "skipped",
  });
  expect(send).not.toHaveBeenCalled();
});

it("uses a valid deployment start time and leaves older delivery rows out", async () => {
  const old = await addWaiting("deployment-old");
  const {
    rows: [clock],
  } = await pool.query<{ since: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS since`,
  );
  assert(clock);
  const next = await addWaiting("deployment-new");
  await makeDue();
  await drain(handler("owners_and_admins", clock.since));
  expect(await states()).toEqual({
    [old.reviewId]: "skipped",
    [next.reviewId]: "sent",
  });
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[0].changes).toHaveLength(1);
});

it("starts a new delivery window when returning from nobody and keeps it on other edits", async () => {
  const firstSetting = await setNotice(people);
  assert(firstSetting);
  const before = await addWaiting("before-nobody");
  const stopped = await setNotice(nobody, firstSetting.updatedAt);
  assert(stopped);
  const during = await addWaiting("during-nobody");
  const restarted = await setNotice(people, stopped.updatedAt);
  assert(restarted);
  const after = await addWaiting("after-nobody");
  await setNotice(
    { recipients: "members", memberIds: [second.userId] },
    restarted.updatedAt,
  );
  await makeDue();
  await drain();
  expect(await states()).toEqual({
    [before.reviewId]: "skipped",
    [during.reviewId]: "skipped",
    [after.reviewId]: "sent",
  });
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    recipients: [await emailOf(second)],
    changes: [{ reviewUrl: expect.stringContaining(after.reviewId) }],
  });
});

it("ignores a removed member, a demoted member and the person who sent every change", async () => {
  await setNotice(people);
  await addWaiting("own-change", tenant);
  await control.query(
    "DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2",
    [workspaceId, second.userId],
  );
  await control.query(
    "UPDATE workspace_memberships SET role = 'editor' WHERE workspace_id = $1 AND user_id = $2",
    [workspaceId, third.userId],
  );
  await makeDue();
  await drain();
  expect(send).not.toHaveBeenCalled();
  expect(Object.values(await states())).toEqual(["skipped"]);
});

it("keeps the backlog suppressed when clearing nobody restores an older deployment default", async () => {
  const stopped = await setNotice(nobody);
  assert(stopped);
  const old = await addWaiting("before-override-cleared");
  await setNotice(null, stopped.updatedAt);
  const next = await addWaiting("after-override-cleared");
  await makeDue();
  await drain(handler("owners_and_admins", "2000-01-01T00:00:00Z"));
  expect(await states()).toEqual({
    [old.reviewId]: "skipped",
    [next.reviewId]: "sent",
  });
  expect(send.mock.calls[0]?.[0].changes).toHaveLength(1);
});

it("checks named members can still publish", async () => {
  await setNotice({ recipients: "members", memberIds: [second.userId, third.userId] });
  await addWaiting("named-members");
  await control.query(
    "UPDATE workspace_memberships SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2",
    [workspaceId, second.userId],
  );
  await makeDue();
  await drain();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[0].recipients).toEqual([await emailOf(third)]);
});

it("caps owners and admins at 50 and includes the owner when several actors contributed", async () => {
  await setNotice(people);
  await control.query(
    `INSERT INTO authfn_users (id, primary_email, created_at, updated_at)
     SELECT 'test-notice-extra-' || i, 'test-notice-extra-' || i || $1, now(), now()
       FROM generate_series(1, 51) AS i ON CONFLICT (id) DO NOTHING`,
    ["@" + "example.test"],
  );
  await control.query(
    `INSERT INTO workspace_memberships (id, workspace_id, user_id, role)
     SELECT 'test-notice-membership-' || i, $1, 'test-notice-extra-' || i, 'admin'
       FROM generate_series(1, 51) AS i`,
    [workspaceId],
  );
  await addWaiting("many-people-from-owner", tenant);
  await addWaiting("many-people-from-another", second);
  await makeDue();
  await drain();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[0].recipients).toHaveLength(50);
  expect(send.mock.calls[0]?.[0].recipients).toContain(await emailOf(tenant));
});

it("leaves withdrawn, approved, and still-pending outdated candidates out of the mail", async () => {
  await setNotice(people);
  const withdrawn = await addWaiting("withdrawn");
  const approved = await addWaiting("approved");
  const outdated = await addWaiting("outdated");
  await pool.query(
    `UPDATE amendment_reviews SET status = 'rejected', decision_reason = 'Withdrawn by sender: test',
            reviewed_at = clock_timestamp(), reviewed_by_actor_type = 'service_principal',
            reviewed_by_actor_id = requested_by_actor_id
      WHERE id = $1`,
    [withdrawn.reviewId],
  );
  await pool.query("UPDATE skill_versions SET status = 'rejected' WHERE id = $1", [
    withdrawn.versionId,
  ]);
  await pool.query(
    `UPDATE skill_versions SET status = 'published', semantic_version = '1.0.1', published_at = clock_timestamp()
      WHERE id = $1`,
    [approved.versionId],
  );
  await pool.query(
    `UPDATE amendment_reviews SET status = 'approved', reviewed_at = clock_timestamp(),
            reviewed_by_actor_type = 'user', reviewed_by_actor_id = $2
      WHERE id = $1`,
    [approved.reviewId, tenant.userId],
  );
  await pool.query(
    "UPDATE skills SET current_published_version_id = $1 WHERE id = $2",
    [approved.versionId, tenant.skillId],
  );
  const waiting = await addWaiting("still-waiting");
  await makeDue();
  await drain();
  expect(await states()).toEqual({
    [withdrawn.reviewId]: "skipped",
    [approved.reviewId]: "skipped",
    [outdated.reviewId]: "skipped",
    [waiting.reviewId]: "sent",
  });
  expect(send.mock.calls[0]?.[0].changes).toEqual([
    expect.objectContaining({
      proposedBump: "patch",
      reason: "policy_requires_review",
      reviewUrl: expect.stringContaining(waiting.reviewId),
    }),
  ]);
});

it("keeps a refused mail queued, retries it once, and leaves the change waiting", async () => {
  await setNotice(people);
  const { reviewId } = await addWaiting("refusal");
  send.mockResolvedValueOnce("refused");
  await makeDue();
  expect(await drain()).toMatchObject({ failed: 1 });
  expect(await states()).toEqual({ [reviewId]: "queued" });
  await makeDue();
  expect(await drain()).toMatchObject({ succeeded: 1 });
  expect(send).toHaveBeenCalledTimes(2);
  expect(await states()).toEqual({ [reviewId]: "sent" });
  const { rows } = await pool.query(
    `SELECT r.status, v.status AS version FROM amendment_reviews r
      JOIN skill_versions v ON v.id = r.proposed_version_id WHERE r.id = $1`,
    [reviewId],
  );
  expect(rows).toEqual([{ status: "pending", version: "pending_review" }]);
});

it("releases the claim when no mail was handed over and sends it with the next run", async () => {
  await setNotice(people);
  const { reviewId } = await addWaiting("unsent");
  send.mockResolvedValueOnce("unsent");
  await makeDue();
  expect(await drain()).toMatchObject({ failed: 1 });
  expect(await states()).toEqual({ [reviewId]: "queued" });
  await makeDue();
  expect(await drain()).toMatchObject({ succeeded: 1 });
  expect(await states()).toEqual({ [reviewId]: "sent" });
});

it("retries the same review notices once the deployment sender is corrected", async () => {
  await setNotice(people);
  const firstReview = await addWaiting("invalid-sender-first");
  const secondReview = await addWaiting("invalid-sender-second");
  const sendMail = vi
    .fn<(mail: { to?: string | readonly string[] }) => Promise<{ messageId: string }>>()
    .mockResolvedValue({ messageId: "test-message" });
  let from = "test-invalid-sender";
  send.mockImplementation((message, signal) =>
    sendProjectionReviewNotice(
      { SEND_EMAIL: { send: sendMail }, SKILLPLANE_OTP_FROM: from },
      message,
      signal,
    ),
  );

  await makeDue();
  expect(await drain()).toMatchObject({ failed: 1 });
  expect(await send.mock.results[0]?.value).toBe("unsent");
  expect(sendMail).not.toHaveBeenCalled();
  expect(await states()).toEqual({
    [firstReview.reviewId]: "queued",
    [secondReview.reviewId]: "queued",
  });

  from = "test-sender@example.test";
  await makeDue();
  expect(await drain()).toMatchObject({ succeeded: 1 });
  expect(await states()).toEqual({
    [firstReview.reviewId]: "sent",
    [secondReview.reviewId]: "sent",
  });
  expect(sendMail.mock.calls.map(([mail]) => mail.to)).toEqual(
    expect.arrayContaining(await Promise.all([tenant, second, third].map(emailOf))),
  );
  expect(sendMail).toHaveBeenCalledTimes(3);
});

it.each([
  "E_SENDER_NOT_VERIFIED",
  "E_SENDER_DOMAIN_NOT_AVAILABLE",
  "E_SENDER_DOMAIN_NOT_CONFIGURED",
  "E_EMAIL_SENDING_NOT_READY",
  "E_ACCOUNT_SUSPENDED",
])("retries a queued notice after sender refusal %s is resolved", async (code) => {
  await setNotice(people);
  const { reviewId } = await addWaiting(`sender-refused-${code}`);
  const correctedFrom = "test-sender@example.test";
  let from = "test-refused-sender@example.test";
  const sendMail = vi.fn((mail: { from: unknown; to?: string | readonly string[] }) =>
    mail.from === correctedFrom
      ? Promise.resolve({ messageId: "test-message" })
      : Promise.reject({ code }),
  );
  send.mockImplementation((message, signal) =>
    sendProjectionReviewNotice(
      { SEND_EMAIL: { send: sendMail }, SKILLPLANE_OTP_FROM: from },
      message,
      signal,
    ),
  );

  await makeDue();
  const result = await drain();
  expect(await states()).toEqual({ [reviewId]: "queued" });
  expect(result).toMatchObject({ failed: 1 });
  expect(await send.mock.results[0]?.value).toBe("refused");
  expect(sendMail).toHaveBeenCalledTimes(3);

  from = correctedFrom;
  await makeDue();
  expect(await drain()).toMatchObject({ succeeded: 1 });
  expect(await states()).toEqual({ [reviewId]: "sent" });
  expect(sendMail.mock.calls.slice(3).map(([mail]) => mail.to)).toEqual(
    expect.arrayContaining(await Promise.all([tenant, second, third].map(emailOf))),
  );
  expect(sendMail).toHaveBeenCalledTimes(6);
});

it("releases the claim when the time ends right after it, before the first mail", async () => {
  await setNotice(people);
  const { reviewId } = await addWaiting("time-over");
  const controller = new AbortController();
  const run = await jobRun(controller.signal);
  const connect = pool.connect.bind(pool);
  vi.spyOn(pool, "connect").mockImplementationOnce(async () => {
    const client = await connect();
    const release = client.release.bind(client);
    client.release = (error) => {
      // The claim is committed and nothing is sent yet.
      controller.abort();
      release(error);
    };
    return client;
  });
  try {
    await expect(handler()(run)).rejects.toThrow("REVIEW_NOTICE_DELIVERY_UNSENT");
  } finally {
    vi.restoreAllMocks();
  }
  expect(send).not.toHaveBeenCalled();
  expect(await states()).toEqual({ [reviewId]: "queued" });
  await handler()({ ...run, attempt: 2, signal: new AbortController().signal });
  expect(await states()).toEqual({ [reviewId]: "sent" });
});

it.each(["unknown", "crash", "timeout"] as const)(
  "does not resend after %s between claim and mark",
  async (failure) => {
    await setNotice(people);
    const { reviewId } = await addWaiting(`failure-${failure}`);
    const controller = new AbortController();
    const run = await jobRun(controller.signal);
    send.mockImplementationOnce(async () => {
      expect(await states()).toEqual({ [reviewId]: "claimed" });
      if (failure === "unknown") throw new Error("test unknown delivery result");
      if (failure === "timeout") {
        controller.abort();
        return "refused";
      }
      // Lose the claimed job's connection to the regional write path after sending.
      vi.spyOn(pool, "connect").mockRejectedValueOnce(
        new Error("test worker interrupted"),
      );
      return "sent";
    });
    try {
      if (failure === "crash") {
        await expect(handler()(run)).rejects.toThrow("test worker interrupted");
      } else {
        await expect(handler()(run)).resolves.toBeUndefined();
      }
    } finally {
      vi.restoreAllMocks();
    }
    await handler()({ ...run, attempt: 2, signal: new AbortController().signal });
    expect(await states()).toEqual({ [reviewId]: "claimed" });
    expect(send).toHaveBeenCalledOnce();
  },
);
