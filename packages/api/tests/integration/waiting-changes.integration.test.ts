import { migrateDatabase, resolveTestDatabaseUrl } from "@skillplane/db";
import type { WaitingChange } from "@skillplane/domain";
import {
  createSkillBundleFixture,
  seedTenantFixture,
  TestObjectStorage,
  type TenantFixture,
} from "@skillplane/testing";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  buildApiServices,
  closeApiServices,
  createApiApp,
  type ApiServices,
} from "../../src/index.js";

const database = `skillplane_waiting_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}_test`;
const appAuthority = "https://app.test.example";
let databaseUrl: string;
let adminPool: Pool;
let services: ApiServices;
let app: ReturnType<typeof createApiApp>;
let owner: TenantFixture;
let editor: TenantFixture;
let admin: TenantFixture;
let outsider: TenantFixture;

interface Amendment {
  review: { id: string; status: string; decisionReason: string | null };
  candidate: { id: string; status: string; semanticVersion: string | null };
}
interface CreatedSkill {
  skill: { id: string; slug: string };
  version: { id: string };
}
interface WaitingPage {
  changes: WaitingChange[];
  total: number;
  nextCursor: string | null;
}

function workspacePath(path: string, tenant = owner) {
  return `/api/v1/workspaces/${tenant.workspaceId}/${path}`;
}

async function request(
  method: string,
  path: string,
  key: string,
  body?: object,
  sender = owner,
  workspace = owner,
): Promise<Response> {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${sender.sessionToken}`,
      "content-type": "application/json",
      "idempotency-key": key,
      "x-request-id": key,
      "x-skillplane-workspace-id": workspace.workspaceId,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function data<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return ((await response.json()) as { data: T }).data;
}

async function fault(response: Response, status: number, code?: string) {
  expect(response.status).toBe(status);
  if (code) expect(await response.json()).toMatchObject({ error: { code } });
}

async function bundle(slug: string, instructions = "Read the test source.") {
  const archive = await createSkillBundleFixture({
    name: slug,
    slug,
    description: "Test skill for waiting changes.",
    tags: [],
    skillMarkdown: `# Test skill\n\n${instructions}\n`,
  });
  return Buffer.from(archive).toString("base64");
}

async function createSkill(slug: string, tenant = owner) {
  return data<CreatedSkill>(
    await request(
      "POST",
      workspacePath("skills", tenant),
      slug,
      {
        bundleBase64: await bundle(slug),
        visibility: "private",
      },
      tenant,
      tenant,
    ),
    201,
  );
}

async function amend(
  created: CreatedSkill,
  key: string,
  sender = owner,
  workspace = owner,
) {
  return data<Amendment>(
    await request(
      "POST",
      `/api/v1/skills/${created.skill.id}/amendments`,
      key,
      {
        baseVersionId: created.version.id,
        proposedBump: "patch",
        changes: [
          { operation: "add", path: `references/${key}.md`, content: "Test evidence." },
        ],
        learning: {
          summary: "Use a fresh source",
          observation: "The retained source was stale.",
          rationale: "Check the authoritative source.",
          confidence: "high",
          evidenceUnavailableReason: "Test source",
          validationNotRunReason: "Test run",
        },
        caller: {
          agent: "test-agent",
          model: "test-model",
          client: "test-client",
          runId: key,
        },
      },
      sender,
      workspace,
    ),
    201,
  );
}

function decide(created: CreatedSkill, review: Amendment, key: string) {
  return request(
    "POST",
    `/api/v1/skills/${created.skill.id}/reviews/${review.review.id}/approve`,
    key,
    {
      reason: "Test review approval",
    },
  );
}

function decideVersion(
  created: CreatedSkill,
  versionId: string,
  decision: "approve" | "reject",
  key: string,
) {
  return request(
    "POST",
    `/api/v1/skills/${created.skill.id}/candidates/${versionId}/${decision}`,
    key,
    {
      reason: "Test version decision",
    },
  );
}

function withdraw(review: Amendment, key: string, reason: string, sender = editor) {
  return request(
    "POST",
    workspacePath(`waiting-changes/${review.review.id}/withdraw`),
    key,
    { reason },
    sender,
  );
}

async function reviewState(id: string) {
  const result = await services.database.pool.query(
    `SELECT review.status, decision_reason, reviewed_by_actor_type, reviewed_by_actor_id,
            version.status AS version_status, version.semantic_version
       FROM amendment_reviews review
       JOIN skill_versions version ON version.id = review.proposed_version_id
      WHERE review.id = $1`,
    [id],
  );
  return result.rows[0];
}

async function expectSuperseded(loser: Amendment, winnerVersionId: string) {
  expect(await reviewState(loser.review.id)).toEqual({
    status: "superseded",
    version_status: "rejected",
    semantic_version: null,
    decision_reason: `Superseded by version 1.0.1 (${winnerVersionId})`,
    reviewed_by_actor_type: "system",
    reviewed_by_actor_id: "publication",
  });
}

beforeAll(async () => {
  const url = new URL(await resolveTestDatabaseUrl());
  url.pathname = "/postgres";
  adminPool = new Pool({ connectionString: url.toString(), max: 1 });
  await adminPool.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  url.pathname = `/${database}`;
  databaseUrl = url.toString();
  await migrateDatabase(databaseUrl);
  editor = await seedTenantFixture(databaseUrl, "test-waiting-editor");
  admin = await seedTenantFixture(databaseUrl, "test-waiting-admin");
  outsider = await seedTenantFixture(databaseUrl, "test-waiting-outsider");
  services = await buildApiServices({
    RUNTIME_ENV: "local",
    DATABASE_ADAPTER: "postgres",
    AUTH_MODE: "disabled",
    DATABASE_URL: databaseUrl,
    OAUTH_ISSUER: appAuthority,
    SKILL_BUNDLES: new TestObjectStorage(),
  });
  app = createApiApp({ getServices: async () => services });
}, 120_000);

beforeEach(async () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  owner = await seedTenantFixture(databaseUrl, `test-waiting-owner-${suffix}`);
  await services.database.pool.query(
    `INSERT INTO workspace_memberships (id, workspace_id, user_id, role)
     VALUES ($1, $2, $3, 'editor'), ($4, $2, $5, 'admin')`,
    [
      `test-waiting-editor-${suffix}`,
      owner.workspaceId,
      editor.userId,
      `test-waiting-admin-${suffix}`,
      admin.userId,
    ],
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

it("supersedes another amendment when a review is approved, preserving the candidate", async () => {
  const skill = await createSkill("test-review-approval");
  const winner = await amend(skill, "test-review-winner");
  const loser = await amend(skill, "test-review-loser");
  await data(await decide(skill, winner, "test-review-approve"));
  await expectSuperseded(loser, winner.candidate.id);
  await fault(
    await decide(skill, loser, "test-review-approve-loser"),
    409,
    "SKILL_PUBLISH_CONFLICT",
  );
  const read = await data<Amendment>(
    await request(
      "GET",
      `/api/v1/skills/${skill.skill.id}/candidates/${loser.review.id}`,
      "test-read-superseded",
    ),
  );
  expect(read).toMatchObject({
    review: { status: "superseded" },
    candidate: { id: loser.candidate.id, status: "rejected" },
  });
  expect(read.review).not.toHaveProperty("decision_detail");
  expect(read.review).not.toHaveProperty("detail");
});

it("supersedes other candidates after a trusted automatic amend", async () => {
  const skill = await createSkill("test-auto-amend");
  const waiting = await amend(skill, "test-before-auto");
  const key = await data<{ credential: string; servicePrincipal: { id: string } }>(
    await request("POST", workspacePath("service-principals"), "test-auto-key", {
      name: "Test automatic key",
      role: "editor",
      scopes: ["skills:amend"],
    }),
    201,
  );
  const policy = {
    mode: "trusted_auto_publish",
    rules: [
      {
        credentialId: key.servicePrincipal.id,
        requiredScopes: ["skills:amend"],
        maxBump: "patch",
        allowedContextIds: [],
        dailyLimit: 5,
      },
    ],
  };
  await data(
    await request("PUT", workspacePath("publishing-rule"), "test-auto-frame", {
      expectedUpdatedAt: null,
      rule: {
        credentialIds: [key.servicePrincipal.id],
        maxBump: "patch",
        dailyLimit: 5,
        newSkillPolicy: { mode: "review_required" },
      },
    }),
  );
  await data(
    await request(
      "PUT",
      `/api/v1/skills/${skill.skill.id}/amendment-policy`,
      "test-auto-policy",
      { policy },
    ),
  );
  const winner = await amend(skill, "test-auto-winner", {
    ...owner,
    sessionToken: key.credential,
  });
  expect(winner.candidate).toMatchObject({
    status: "published",
    semanticVersion: "1.0.1",
  });
  await expectSuperseded(waiting, winner.candidate.id);
});

it("decides linked reviews on both version-ID routes and only sweeps after publication", async () => {
  const skill = await createSkill("test-version-decision");
  const rejected = await amend(skill, "test-version-rejected");
  const winner = await amend(skill, "test-version-winner");
  const loser = await amend(skill, "test-version-loser");
  const rejectedAnswer = await data<{ version: { status: string } }>(
    await decideVersion(skill, rejected.candidate.id, "reject", "test-version-reject"),
  );
  expect(Object.keys(rejectedAnswer)).toEqual(["version"]);
  expect(rejectedAnswer.version.status).toBe("rejected");
  expect(await reviewState(rejected.review.id)).toMatchObject({
    status: "rejected",
    decision_reason: "Test version decision",
    reviewed_by_actor_id: owner.userId,
  });
  expect(await reviewState(loser.review.id)).toMatchObject({ status: "pending" });
  const published = await data<{
    version: { status: string; semanticVersion: string };
  }>(
    await decideVersion(skill, winner.candidate.id, "approve", "test-version-approve"),
  );
  expect(Object.keys(published)).toEqual(["version"]);
  expect(published.version).toMatchObject({
    status: "published",
    semanticVersion: "1.0.1",
  });
  expect(await reviewState(winner.review.id)).toMatchObject({
    status: "approved",
    reviewed_by_actor_type: "user",
    reviewed_by_actor_id: owner.userId,
    version_status: "published",
    semantic_version: "1.0.1",
  });
  await expectSuperseded(loser, winner.candidate.id);
});

it("supersedes provably outdated changes after a standalone publication and leaves unclear cases pending", async () => {
  const skill = await createSkill("test-unlinked-publication");
  const stale = await amend(skill, "test-unlinked-stale");
  const noBase = await amend(skill, "test-unlinked-no-base");
  const unclear = await amend(skill, "test-unlinked-unclear");
  const standalone = await data<{ version: { id: string } }>(
    await request(
      "POST",
      `/api/v1/skills/${skill.skill.id}/versions`,
      "test-unlinked-create",
      {
        bundleBase64: await bundle(skill.skill.slug, "Read the new test source."),
        baseVersionId: skill.version.id,
        proposedBump: "patch",
        changeSummary: "Test standalone publication",
      },
    ),
    201,
  );
  const pool = services.database.pool;
  await pool.query(
    "ALTER TABLE skill_versions DROP CONSTRAINT skill_versions_revision_base",
  );
  try {
    await pool.query("UPDATE skill_versions SET base_version_id = NULL WHERE id = $1", [
      noBase.candidate.id,
    ]);
    await pool.query("UPDATE skill_versions SET base_version_id = $2 WHERE id = $1", [
      unclear.candidate.id,
      noBase.candidate.id,
    ]);
    await data(
      await decideVersion(
        skill,
        standalone.version.id,
        "approve",
        "test-unlinked-approve",
      ),
    );
    await expectSuperseded(stale, standalone.version.id);
    for (const entry of [noBase, unclear]) {
      expect(await reviewState(entry.review.id)).toMatchObject({
        status: "pending",
        version_status: "pending_review",
      });
    }
    const list = await data<WaitingPage>(
      await request("GET", workspacePath("waiting-changes"), "test-unclear-list"),
    );
    expect(list.changes.map((entry) => [entry.reviewId, entry.canPublish])).toEqual(
      expect.arrayContaining([
        [noBase.review.id, false],
        [unclear.review.id, false],
      ]),
    );
    expect(list.total).toBe(2);
    expect(
      await pool.query(
        "SELECT id FROM amendment_reviews WHERE proposed_version_id = $1",
        [standalone.version.id],
      ),
    ).toMatchObject({ rowCount: 0 });
    await fault(
      await decideVersion(
        skill,
        standalone.version.id,
        "reject",
        "test-unlinked-reject-after-approve",
      ),
      404,
      "SKILL_VERSION_NOT_FOUND",
    );
  } finally {
    await pool.query("UPDATE skill_versions SET base_version_id = $2 WHERE id = $1", [
      noBase.candidate.id,
      skill.version.id,
    ]);
    await pool.query(`ALTER TABLE skill_versions ADD CONSTRAINT skill_versions_revision_base
      CHECK ((revision = 1 AND base_version_id IS NULL) OR (revision > 1 AND base_version_id IS NOT NULL))`);
  }
});

it("withdraws only for the sender, returns the first answer and records one audit event", async () => {
  const skill = await createSkill("test-withdraw");
  const candidate = await amend(skill, "test-withdraw-candidate", editor);
  await fault(
    await withdraw(candidate, "test-withdraw-owner", "Not my change", owner),
    403,
  );
  await fault(
    await withdraw(candidate, "test-withdraw-admin", "Not my change", admin),
    403,
  );
  await fault(
    await withdraw(candidate, "test-withdraw-outsider", "Not my workspace", outsider),
    404,
  );
  await fault(
    await withdraw(candidate, "test-withdraw-too-long", "x".repeat(1980)),
    400,
    "VALIDATION_FAILED",
  );
  const reason = "x".repeat(1979);
  const initial = await data<Amendment>(
    await withdraw(candidate, "test-withdraw-first", reason),
  );
  expect(initial).toMatchObject({
    review: { status: "rejected", decisionReason: `Withdrawn by sender: ${reason}` },
    candidate: { status: "rejected", semanticVersion: null },
  });
  expect(initial.review.decisionReason).toHaveLength(2_000);
  expect(initial.review).not.toHaveProperty("decision_detail");
  expect(initial.review).not.toHaveProperty("detail");
  expect(await data(await withdraw(candidate, "test-withdraw-first", reason))).toEqual(
    initial,
  );
  expect(
    await data(
      await withdraw(candidate, "test-withdraw-retry", "A different explanation"),
    ),
  ).toEqual(initial);
  expect(
    (
      await services.database.pool.query(
        `SELECT action, actor_id FROM audit_events WHERE resource_id = $1 AND event_type = 'amendment.review.withdrawn'`,
        [candidate.review.id],
      )
    ).rows,
  ).toEqual([{ action: "skills:amend", actor_id: editor.userId }]);
});

it("serializes withdraw and approve with one winner and one conflict", async () => {
  const skill = await createSkill("test-race");
  const candidate = await amend(skill, "test-race-change", editor);
  const pool = services.database.pool;
  const lock = await pool.connect();
  const withdrawId = "test-race-withdraw";
  const approveId = "test-race-approve";
  let pending: [Promise<Response>, Promise<Response>] | undefined;
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM skills WHERE id = $1 FOR UPDATE", [
      skill.skill.id,
    ]);
    pending = [
      withdraw(candidate, withdrawId, "Withdraw before review"),
      decide(skill, candidate, approveId),
    ];
    await expect
      .poll(
        async () => {
          const waiting = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE application_name = ANY($1::text[]) AND wait_event_type = 'Lock'",
            [[`skillplane request=${withdrawId}`, `skillplane request=${approveId}`]],
          );
          return waiting.rowCount;
        },
        { timeout: 4_000, interval: 25 },
      )
      .toBe(2);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    if (pending) await Promise.allSettled(pending);
  }
  if (!pending) throw new Error("Both race requests must start");
  const responses = await Promise.all(pending);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  const [withdrawResponse, approveResponse] = responses;
  await fault(
    withdrawResponse.status === 409 ? withdrawResponse : approveResponse,
    409,
    "SKILL_PUBLISH_CONFLICT",
  );
  expect(await reviewState(candidate.review.id)).toMatchObject(
    withdrawResponse.ok
      ? { status: "rejected", version_status: "rejected" }
      : { status: "approved", version_status: "published" },
  );
});

it("pages three visible skills with a stable total, excludes other workspaces and hides decision internals", async () => {
  const first = await createSkill("test-waiting-first");
  const archived = await createSkill("test-waiting-archived");
  const third = await createSkill("test-waiting-third");
  const hidden = await createSkill("test-waiting-hidden", outsider);
  const one = await amend(first, "test-list-first");
  const two = await amend(archived, "test-list-archived");
  const three = await amend(third, "test-list-third");
  const foreign = await amend(hidden, "test-list-hidden", outsider, outsider);
  await data(
    await request(
      "POST",
      `/api/v1/skills/${archived.skill.id}/archive`,
      "test-archive",
      {},
    ),
  );
  const pool = services.database.pool;
  await pool.query(
    `UPDATE amendment_reviews
        SET created_at = CASE WHEN id = $1 THEN '2026-01-01T00:00:00.000001Z'::timestamptz
                              ELSE '2026-01-01T00:00:00.000002Z'::timestamptz END
      WHERE id = ANY($2::text[])`,
    [one.review.id, [one.review.id, two.review.id, three.review.id]],
  );
  await pool.query(`UPDATE amendment_reviews SET decision_detail = $2 WHERE id = $1`, [
    one.review.id,
    {
      rule: { source: "workspace", index: null, internal: "test-hidden-rule" },
      maxBump: "patch",
      limit: {
        scope: "workspace",
        used: 5,
        allowed: 5,
        resetsAt: "2026-01-02T00:00:00.000Z",
        internal: "test-hidden-limit",
      },
      internal: "test-hidden-detail",
    },
  ]);
  await pool.query(
    "UPDATE amendment_reviews SET decision_detail = NULL WHERE id = $1",
    [two.review.id],
  );
  const listPath = workspacePath("waiting-changes");
  const pages: WaitingPage[] = [];
  let cursor: string | null = null;
  for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
    const path = `${listPath}?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page: WaitingPage = await data(
      await request("GET", path, `test-list-page-${pageIndex}`),
    );
    expect(page.total).toBe(3);
    expect(page.changes).toHaveLength(1);
    cursor = page.nextCursor;
    pages.push(page);
  }
  expect(cursor).toBeNull();
  const changes = pages.flatMap((page) => page.changes);
  expect(changes.map((entry) => entry.reviewId)).toEqual([
    one.review.id,
    ...[two.review.id, three.review.id].sort(),
  ]);
  expect(changes.map((entry) => entry.reviewId)).not.toContain(foreign.review.id);
  expect(changes[0]).toMatchObject({
    skill: { id: first.skill.id },
    canPublish: true,
    reason: "policy_requires_review",
    rule: { source: "workspace", index: null },
    maxBump: "patch",
    limit: {
      scope: "workspace",
      used: 5,
      allowed: 5,
      resetsAt: "2026-01-02T00:00:00.000Z",
    },
    sender: { actorId: owner.userId, actorType: "user", agent: "test-agent" },
  });
  expect(changes[0]?.reviewUrl?.startsWith(appAuthority + "/")).toBe(true);
  expect(changes[0]?.reviewUrl).toContain(
    `/skills/${first.skill.slug}/candidates/${encodeURIComponent(one.review.id)}`,
  );
  expect(changes.find((entry) => entry.reviewId === two.review.id)).toMatchObject({
    canPublish: false,
    rule: null,
    maxBump: null,
    limit: null,
  });
  expect(JSON.stringify(changes)).not.toMatch(
    /decision_detail|test-hidden-(rule|limit|detail)/u,
  );
  await fault(
    await request("GET", listPath, "test-list-outsider", undefined, outsider),
    404,
  );
  await fault(
    await request("GET", `${listPath}?limit=101`, "test-list-invalid-limit"),
    400,
    "VALIDATION_FAILED",
  );
});
