import assert from "node:assert/strict";
import { migrateDatabase, resolveTestDatabaseUrl } from "@skillplane/db";
import {
  SERVICE_PRINCIPAL_SCOPES,
  createBackgroundJobRegistry,
  drainBackgroundJobs,
  runReviewNoticeJob,
  type BackgroundJobRun,
  type ReviewNoticeMessage,
  type StoredWorkspaceReviewNotice,
} from "@skillplane/domain";
import { renderReviewNoticeEmail } from "@skillplane/email";
import {
  createSkillBundleFixture,
  seedTenantFixture,
  TestObjectStorage,
  type TenantFixture,
} from "@skillplane/testing";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  buildApiServices,
  closeApiServices,
  createApiApp,
  type ApiServices,
} from "../../src/index.js";

const database = `skillplane_notice_api_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}_test`;
const appAuthority = "https://app.example.test";
const people = { recipients: "owners_and_admins", memberIds: [] } as const;
const nobody = { recipients: "nobody", memberIds: [] } as const;
let adminPool: Pool;
let services: ApiServices;
let app: ReturnType<typeof createApiApp>;
let owner: TenantFixture;
let admin: TenantFixture;
let editor: TenantFixture;
let viewer: TenantFixture;
let key: { credential: string; servicePrincipal: { id: string } };

function pool() {
  return services.database.pool;
}

function workspacePath(path: string) {
  return `/api/v1/workspaces/${owner.workspaceId}/${path}`;
}

function request(
  method: string,
  path: string,
  id: string,
  body?: object,
  token = owner.sessionToken,
) {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "idempotency-key": id,
      "x-request-id": id,
      "x-skillplane-workspace-id": owner.workspaceId,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function answer<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return ((await response.json()) as { data: T }).data;
}

async function fault(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

function getNotice(token?: string) {
  return request(
    "GET",
    workspacePath("review-notice"),
    "test-read-notice",
    undefined,
    token,
  );
}

function putNotice(id: string, body: object, token?: string) {
  return request("PUT", workspacePath("review-notice"), id, body, token);
}

beforeAll(async () => {
  const url = new URL(await resolveTestDatabaseUrl());
  url.pathname = "/postgres";
  adminPool = new Pool({ connectionString: url.toString(), max: 1 });
  await adminPool.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  url.pathname = `/${database}`;
  const databaseUrl = url.toString();
  await migrateDatabase(databaseUrl);
  owner = await seedTenantFixture(databaseUrl, "test-review-notice-owner");
  admin = await seedTenantFixture(databaseUrl, "test-review-notice-admin");
  editor = await seedTenantFixture(databaseUrl, "test-review-notice-editor");
  viewer = await seedTenantFixture(databaseUrl, "test-review-notice-viewer");
  services = await buildApiServices({
    RUNTIME_ENV: "local",
    DATABASE_ADAPTER: "postgres",
    AUTH_MODE: "disabled",
    DATABASE_URL: databaseUrl,
    OAUTH_ISSUER: appAuthority,
    SKILL_BUNDLES: new TestObjectStorage(),
  });
  await services.controlDatabase.pool.query(
    `INSERT INTO workspace_memberships (id, workspace_id, user_id, role)
       VALUES ('test-notice-admin-member', $1, $2, 'admin'),
              ('test-notice-editor-member', $1, $3, 'editor'),
              ('test-notice-viewer-member', $1, $4, 'viewer')`,
    [owner.workspaceId, admin.userId, editor.userId, viewer.userId],
  );
  app = createApiApp({ getServices: async () => services });
  key = await answer<typeof key>(
    await request("POST", workspacePath("service-principals"), "test-notice-key", {
      name: "test-notice-key",
      role: "admin",
      scopes: SERVICE_PRINCIPAL_SCOPES,
    }),
    201,
  );
}, 120_000);

beforeEach(async () => {
  await pool().query(
    "TRUNCATE workspace_review_notices, workspace_publishing_rules, review_notice_deliveries, background_jobs",
  );
});

afterAll(async () => {
  if (services) await closeApiServices(services);
  if (adminPool) {
    try {
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    } finally {
      await adminPool.end();
    }
  }
});

it("allows a viewer to read and an admin to write, and checks rights before the form", async () => {
  expect(await answer(await getNotice(viewer.sessionToken))).toEqual({ notice: null });
  await fault(await getNotice(key.credential), 401, "AUTHENTICATION_REQUIRED");
  await fault(
    await putNotice("test-key", {}, key.credential),
    401,
    "AUTHENTICATION_REQUIRED",
  );
  await fault(
    await putNotice("test-editor", {}, editor.sessionToken),
    403,
    "WORKSPACE_FORBIDDEN",
  );
  await fault(
    await putNotice("test-viewer", {}, viewer.sessionToken),
    403,
    "WORKSPACE_FORBIDDEN",
  );
  const body = {
    notice: { recipients: "members", memberIds: [admin.userId] },
    expectedUpdatedAt: null,
  };
  const stored = await answer<{ notice: StoredWorkspaceReviewNotice }>(
    await putNotice("test-admin", body, admin.sessionToken),
  );
  expect(stored.notice).toEqual({
    ...body.notice,
    updatedBy: admin.userId,
    updatedAt: expect.any(String),
  });
  const response = await getNotice(viewer.sessionToken);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(await answer(response)).toEqual(stored);
});

it("requires a matching timestamp or initial null and replays with one audit event", async () => {
  await fault(
    await putNotice("test-notice-missing", { notice: people }),
    400,
    "REVIEW_NOTICE_INVALID",
  );
  await fault(
    await putNotice("test-notice-invalid", {
      notice: people,
      expectedUpdatedAt: "test-invalid-time",
    }),
    400,
    "REVIEW_NOTICE_INVALID",
  );
  await fault(
    await putNotice("test-notice-wrong", {
      notice: people,
      expectedUpdatedAt: "2000-01-01T00:00:00Z",
    }),
    409,
    "REVIEW_NOTICE_CONFLICT",
  );
  await fault(
    await putNotice("test-notice-foreign-member", {
      notice: { recipients: "members", memberIds: ["test-nonmember"] },
      expectedUpdatedAt: null,
    }),
    400,
    "REVIEW_NOTICE_INVALID",
  );
  const initial = { notice: people, expectedUpdatedAt: null };
  const stored = await answer<{ notice: StoredWorkspaceReviewNotice }>(
    await putNotice("test-notice-initial", initial),
  );
  await fault(
    await putNotice("test-notice-stale-null", initial),
    409,
    "REVIEW_NOTICE_CONFLICT",
  );
  const removed = await answer(
    await putNotice("test-notice-clear", {
      notice: null,
      expectedUpdatedAt: stored.notice.updatedAt,
    }),
  );
  expect(removed).toEqual({ notice: null });
  expect(await answer(await putNotice("test-notice-initial", initial))).toEqual(stored);
  expect(await answer(await getNotice())).toEqual({ notice: null });
  const { rows } = await pool().query(
    `SELECT event_type, action FROM audit_events WHERE workspace_id = $1
        AND request_id IN ('test-notice-initial', 'test-notice-clear') ORDER BY event_type`,
    [owner.workspaceId],
  );
  expect(rows).toEqual([
    { event_type: "workspace.review_notice.removed", action: "skills:publish" },
    { event_type: "workspace.review_notice.updated", action: "skills:publish" },
  ]);
});

it("accepts only one concurrent PUT with the same precondition", async () => {
  const responses = await Promise.all([
    putNotice("test-notice-concurrent-a", { notice: people, expectedUpdatedAt: null }),
    putNotice("test-notice-concurrent-b", { notice: nobody, expectedUpdatedAt: null }),
  ]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  const accepted = responses.find((response) => response.status === 200);
  const rejected = responses.find((response) => response.status === 409);
  assert(accepted && rejected);
  const winner = await answer(accepted);
  await fault(rejected, 409, "REVIEW_NOTICE_CONFLICT");
  expect(await answer(await getNotice())).toEqual(winner);
});

async function createSkill(slug: string) {
  const archive = await createSkillBundleFixture({
    name: slug,
    slug,
    description: "Test skill for review mail.",
    tags: [],
    skillMarkdown: "# Test skill\n\nTest private instruction.\n",
  });
  return answer<{ skill: { id: string }; version: { id: string } }>(
    await request("POST", workspacePath("skills"), slug, {
      bundleBase64: Buffer.from(archive).toString("base64"),
      visibility: "workspace",
    }),
    201,
  );
}

async function amend(
  skill: Awaited<ReturnType<typeof createSkill>>,
  id: string,
  token = key.credential,
) {
  return answer<{ autoPublished: boolean; review: { id: string } }>(
    await request(
      "POST",
      `/api/v1/skills/${skill.skill.id}/amendments`,
      id,
      {
        baseVersionId: skill.version.id,
        proposedBump: "patch",
        changes: [
          {
            operation: "add",
            path: `references/${id}.md`,
            content: "Test private amendment text.",
          },
        ],
        learning: {
          summary: "Test summary",
          observation: "Test observation",
          rationale: "Test rationale",
          confidence: "high",
          evidenceUnavailableReason: "Test source",
          validationNotRunReason: "Test run",
        },
        caller: {
          agent: "test-agent",
          model: "test-model",
          client: "test-client",
          runId: id,
        },
      },
      token,
    ),
    201,
  );
}

function mailHandler() {
  const send = vi.fn(async (message: ReviewNoticeMessage) => {
    renderReviewNoticeEmail(message.changes);
    return "sent" as const;
  });
  return {
    send,
    run: (job: BackgroundJobRun) =>
      runReviewNoticeJob(
        {
          regionalPool: pool(),
          controlPool: services.controlDatabase.pool,
          appAuthority,
          send,
        },
        job,
      ),
  };
}

it("queues one job for waiting, none for auto-publish, and mails once across job reruns", async () => {
  await answer(
    await putNotice("test-one-mail", { notice: people, expectedUpdatedAt: null }),
  );
  const waiting = await createSkill("test-mail-waiting");
  const publishing = await createSkill("test-mail-publishing");
  const policy = {
    mode: "trusted_auto_publish",
    rules: [
      {
        credentialId: key.servicePrincipal.id,
        maxBump: "patch",
        dailyLimit: 5,
        requiredScopes: ["skills:amend"],
        allowedContextIds: [],
      },
    ],
  };
  await answer(
    await request("PUT", workspacePath("publishing-rule"), "test-mail-rule", {
      rule: {
        credentialIds: [key.servicePrincipal.id],
        maxBump: "patch",
        dailyLimit: 5,
        newSkillPolicy: policy,
      },
      expectedUpdatedAt: null,
    }),
  );
  await answer(
    await request(
      "PUT",
      `/api/v1/skills/${publishing.skill.id}/amendment-policy`,
      "test-mail-policy",
      { policy },
    ),
  );

  const published = await amend(publishing, "test-mail-published-amend");
  expect(published.autoPublished).toBe(true);
  expect(
    (await pool().query("SELECT id FROM background_jobs WHERE kind = 'review.notice'"))
      .rows,
  ).toEqual([]);
  const pending = await amend(waiting, "test-mail-waiting-amend");
  expect(pending.autoPublished).toBe(false);
  const jobs = await pool().query<{
    id: string;
    idempotency_key: string;
    payload: Record<string, unknown>;
    delay: number;
  }>(
    `SELECT j.id, j.idempotency_key, j.payload, round(EXTRACT(EPOCH FROM run_after - d.created_at))::int AS delay
       FROM background_jobs j JOIN review_notice_deliveries d ON d.batch_id = j.idempotency_key
      WHERE kind = 'review.notice'`,
  );
  expect(jobs.rows).toHaveLength(1);
  const [job] = jobs.rows;
  assert(job);
  expect(job.delay).toBeGreaterThanOrEqual(898);
  expect(job.delay).toBeLessThanOrEqual(900);
  expect(job.payload).toEqual({
    workspaceId: owner.workspaceId,
    batchId: job.idempotency_key,
  });
  expect(
    (await pool().query("SELECT review_id, state FROM review_notice_deliveries")).rows,
  ).toEqual([{ review_id: pending.review.id, state: "queued" }]);
  await pool().query(
    "UPDATE background_jobs SET run_after = clock_timestamp() - interval '1 second' WHERE id = $1",
    [job.id],
  );
  const { run, send } = mailHandler();
  expect(
    await drainBackgroundJobs({
      database: pool(),
      registry: createBackgroundJobRegistry([{ kind: "review.notice", run }]),
      workerId: "test-notice-worker",
      maxDurationMs: 15_000,
    }),
  ).toMatchObject({ succeeded: 1 });
  await run({
    id: job.id,
    payload: job.payload,
    kind: "review.notice",
    workspaceId: owner.workspaceId,
    attempt: 2,
    signal: new AbortController().signal,
  });
  expect(send).toHaveBeenCalledOnce();
  const call = send.mock.calls[0];
  assert(call);
  const { changes } = call[0];
  expect(changes).toEqual([
    {
      skillName: "test-mail-waiting",
      proposedBump: "patch",
      reason: "policy_requires_review",
      reviewUrl: expect.stringContaining(
        `/skills/test-mail-waiting/candidates/${encodeURIComponent(pending.review.id)}`,
      ),
    },
  ]);
  const rendered = renderReviewNoticeEmail(changes);
  expect(rendered.text).toContain("patch step");
  expect(rendered.text).toContain("This skill requires review");
  expect(rendered.text + rendered.html).not.toMatch(
    /Test private (instruction|amendment)|Test summary|\/approve\b/u,
  );
});

it("joins simultaneous amends of different skills and a third in the open window", async () => {
  await answer(
    await putNotice("test-notice-batch", { notice: people, expectedUpdatedAt: null }),
  );
  const first = await createSkill("test-mail-batch-first");
  const second = await createSkill("test-mail-batch-second");
  const [one, two] = await Promise.all([
    amend(first, "test-mail-batch-a"),
    amend(second, "test-mail-batch-b"),
  ]);
  const three = await amend(first, "test-mail-batch-c");
  const { rows: deliveries } = await pool().query<{
    review_id: string;
    batch_id: string;
  }>("SELECT review_id, batch_id FROM review_notice_deliveries");
  expect(deliveries.map((row) => row.review_id).sort()).toEqual(
    [one.review.id, two.review.id, three.review.id].sort(),
  );
  expect(new Set(deliveries.map((row) => row.batch_id)).size).toBe(1);
  expect(
    await pool().query(
      "UPDATE background_jobs SET run_after = clock_timestamp() - interval '1 second' WHERE kind = 'review.notice'",
    ),
  ).toMatchObject({ rowCount: 1 });
  const { run, send } = mailHandler();
  await drainBackgroundJobs({
    database: pool(),
    registry: createBackgroundJobRegistry([{ kind: "review.notice", run }]),
    workerId: "test-notice-batch-worker",
    maxDurationMs: 15_000,
  });
  expect(send).toHaveBeenCalledOnce();
  const call = send.mock.calls[0];
  assert(call);
  const { changes } = call[0];
  expect(changes).toHaveLength(3);
  expect(
    renderReviewNoticeEmail(changes)
      .text.split("\n")
      .filter((line) => line.includes("/candidates/")),
  ).toHaveLength(3);
});
