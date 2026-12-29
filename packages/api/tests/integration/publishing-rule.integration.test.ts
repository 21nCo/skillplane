import { readFile } from "node:fs/promises";
import { migrateDatabase, resolveTestDatabaseUrl } from "@skillplane/db";
import {
  SERVICE_PRINCIPAL_SCOPES,
  type AmendmentPolicy,
  type SemanticBump,
  type StoredWorkspacePublishingRule,
  type WorkspacePublishingRule,
} from "@skillplane/domain";
import {
  createSkillBundleFixture,
  seedTenantFixture,
  TestObjectStorage,
  type TenantFixture,
} from "@skillplane/testing";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { buildApiServices, createApiApp, type ApiServices } from "../../src/index.js";
import { answer, fault } from "../support/api-answer.test.support.js";

const database = `skillplane_rule_api_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}_test`;
const reviewRequired = { mode: "review_required" } as const;
const ruleMigration = "0064_regional_publishing_rule.sql";
const reviewMigration = "0066_regional_outdated_reviews.sql";
let adminPool: Pool;
let services: ApiServices;
let app: ReturnType<typeof createApiApp>;
let databaseUrl: string;
let owner: TenantFixture;
let editor: TenantFixture;
let viewer: TenantFixture;
let admin: TenantFixture;
let key: IssuedKey;

interface IssuedKey {
  credential: string;
  servicePrincipal: { id: string; scopes: string[] };
}

function pool() {
  return services.database.pool;
}

function workspacePath(path: string, workspaceId = owner.workspaceId) {
  return `/api/v1/workspaces/${workspaceId}/${path}`;
}

async function request(
  method: string,
  path: string,
  requestId: string,
  body?: object,
  token = owner.sessionToken,
  workspaceId = owner.workspaceId,
): Promise<Response> {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "idempotency-key": requestId,
      "x-request-id": requestId,
      "x-skillplane-workspace-id": workspaceId,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

function getRule(token?: string) {
  return request(
    "GET",
    workspacePath("publishing-rule"),
    "test-read-rule",
    undefined,
    token,
  );
}

function putRule(requestId: string, body: object, token?: string) {
  return request("PUT", workspacePath("publishing-rule"), requestId, body, token);
}

async function writeRule(
  requestId: string,
  rule: WorkspacePublishingRule,
  expectedUpdatedAt: string | null = null,
  token?: string,
) {
  const data = await answer<{ rule: StoredWorkspacePublishingRule }>(
    await putRule(requestId, { rule, expectedUpdatedAt }, token),
  );
  return data.rule;
}

async function issueKey(name: string, tenant = owner) {
  return answer<IssuedKey>(
    await request(
      "POST",
      workspacePath("service-principals", tenant.workspaceId),
      name,
      {
        name,
        role: "admin",
        scopes: SERVICE_PRINCIPAL_SCOPES,
      },
      tenant.sessionToken,
      tenant.workspaceId,
    ),
    201,
  );
}

function trustedPolicy(maxBump: SemanticBump, dailyLimit: number): AmendmentPolicy {
  return {
    mode: "trusted_auto_publish",
    rules: [
      {
        credentialId: key.servicePrincipal.id,
        requiredScopes: ["skills:amend"],
        maxBump,
        dailyLimit,
        allowedContextIds: [],
      },
    ],
  };
}

function frame(
  maxBump: SemanticBump = "patch",
  dailyLimit = 5,
): WorkspacePublishingRule {
  return {
    credentialIds: [key.servicePrincipal.id],
    maxBump,
    dailyLimit,
    newSkillPolicy: reviewRequired,
  };
}

interface Created {
  skill: { id: string; currentPublishedVersionId: string };
  version: { id: string; status: string; semanticVersion: string; publishedAt: string };
}

async function createSkill(slug: string): Promise<Created> {
  const archive = await createSkillBundleFixture({
    name: slug,
    slug,
    description: "Test skill for the workspace publishing rule.",
    tags: [],
    skillMarkdown: "# Test skill\n\nRead the test source.\n",
  });
  return answer<Created>(
    await request("POST", workspacePath("skills"), slug, {
      bundleBase64: Buffer.from(archive).toString("base64"),
      visibility: "workspace",
    }),
    201,
  );
}

async function readSkillPolicy(id: string): Promise<AmendmentPolicy | undefined> {
  const { rows } = await pool().query<{ amendment_policy: AmendmentPolicy }>(
    "SELECT amendment_policy FROM skills WHERE id = $1",
    [id],
  );
  return rows[0]?.amendment_policy;
}

async function setSkillPolicy(id: string, policy: AmendmentPolicy, requestId: string) {
  await answer(
    await request("PUT", `/api/v1/skills/${id}/amendment-policy`, requestId, {
      policy,
    }),
  );
}

interface AmendmentAnswer {
  candidate: { id: string; status: string };
  autoPublished: boolean;
  policyDecision: { reason: string };
  result: {
    rule: { source: string; index: number | null } | null;
    limit: { scope: string; used: number; allowed: number } | null;
  };
}

async function amend(
  skillId: string,
  baseVersionId: string,
  proposedBump: SemanticBump,
  requestId: string,
) {
  return answer<AmendmentAnswer>(
    await request(
      "POST",
      `/api/v1/skills/${skillId}/amendments`,
      requestId,
      {
        baseVersionId,
        proposedBump,
        includeResult: true,
        changes: [
          {
            operation: "add",
            path: `references/${requestId}.md`,
            content: "Test evidence.",
          },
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
          runId: "test-run",
        },
      },
      key.credential,
    ),
    201,
  );
}

async function events(...requestIds: string[]) {
  const { rows } = await pool().query(
    `SELECT event_type, actor_id, action, resource_id, metadata
       FROM audit_events
      WHERE workspace_id = $1 AND request_id = ANY($2::text[])
        AND event_type IN ('workspace.publishing_rule.updated', 'workspace.publishing_rule.removed')`,
    [owner.workspaceId, requestIds],
  );
  return rows;
}

async function waitForLock(requestId: string, event?: string) {
  await expect
    .poll(
      async () => {
        const { rowCount } = await pool().query(
          `SELECT 1 FROM pg_stat_activity WHERE application_name = $1
        AND wait_event_type = 'Lock' AND ($2::text IS NULL OR wait_event = $2)`,
          [`skillplane request=${requestId}`, event ?? null],
        );
        return rowCount;
      },
      { timeout: 4_000, interval: 25 },
    )
    .toBe(1);
}

beforeAll(async () => {
  const url = new URL(await resolveTestDatabaseUrl());
  url.pathname = "/postgres";
  adminPool = new Pool({ connectionString: url.toString(), max: 1 });
  await adminPool.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  url.pathname = `/${database}`;
  databaseUrl = url.toString();
  await migrateDatabase(databaseUrl);
  owner = await seedTenantFixture(databaseUrl, "test-rule-owner");
  viewer = await seedTenantFixture(databaseUrl, "test-rule-viewer");
  editor = await seedTenantFixture(databaseUrl, "test-rule-editor");
  admin = await seedTenantFixture(databaseUrl, "test-rule-admin");
  services = await buildApiServices({
    RUNTIME_ENV: "local",
    DATABASE_ADAPTER: "postgres",
    AUTH_MODE: "disabled",
    DATABASE_URL: databaseUrl,
    OAUTH_ISSUER: "https://app.test.example",
    SKILL_BUNDLES: new TestObjectStorage(),
  });
  await pool().query(
    `INSERT INTO workspace_memberships (id, workspace_id, user_id, role)
       VALUES ('test-rule-editor-member', $1, $2, 'editor'),
              ('test-rule-viewer-member', $1, $3, 'viewer'),
              ('test-rule-admin-member', $1, $4, 'admin')`,
    [owner.workspaceId, editor.userId, viewer.userId, admin.userId],
  );
  app = createApiApp({ getServices: async () => services });
  key = await issueKey("test-policy-key");
}, 120_000);

beforeEach(async () => {
  await pool().query("DELETE FROM workspace_publishing_rules WHERE workspace_id = $1", [
    owner.workspaceId,
  ]);
});

afterAll(async () => {
  await services?.datafn.close();
  await services?.email?.close();
  await services?.database.close();
  if (adminPool) {
    try {
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    } finally {
      await adminPool.end();
    }
  }
});

it("rolls the rule migration back and forward with an existing published skill", async () => {
  const readSkill = async () =>
    (
      await pool().query(
        `SELECT amendment_policy, current_published_version_id
       FROM skills WHERE id = $1`,
        [owner.skillId],
      )
    ).rows;
  const before = await readSkill();
  expect(before).toHaveLength(1);
  const client = await pool().connect();
  try {
    for (const migration of [reviewMigration, ruleMigration]) {
      await client.query(
        await readFile(
          new URL(`../../../db/migrations/rollback/${migration}`, import.meta.url),
          "utf8",
        ),
      );
    }
    expect(
      (await client.query("SELECT to_regclass('workspace_publishing_rules') AS rules"))
        .rows,
    ).toEqual([{ rules: null }]);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  expect(await readSkill()).toEqual(before);
  expect((await migrateDatabase(databaseUrl)).applied).toEqual([
    ruleMigration,
    reviewMigration,
  ]);
  expect(await readSkill()).toEqual(before);
  expect(await answer(await getRule())).toEqual({ rule: null });
});

it("allows viewers to read and admins to write, refusing editors, viewers and all-scope keys on PUT", async () => {
  expect(key.servicePrincipal.scopes.toSorted()).toEqual(
    [...SERVICE_PRINCIPAL_SCOPES].sort(),
  );
  await fault(await getRule(key.credential), 401, "AUTHENTICATION_REQUIRED");
  await fault(
    await putRule("test-key-denied", {}, key.credential),
    401,
    "AUTHENTICATION_REQUIRED",
  );
  await fault(
    await putRule("test-editor-denied", {}, editor.sessionToken),
    403,
    "WORKSPACE_FORBIDDEN",
  );
  await fault(
    await putRule("test-viewer-denied", {}, viewer.sessionToken),
    403,
    "WORKSPACE_FORBIDDEN",
  );
  const stored = await writeRule("test-admin-write", frame(), null, admin.sessionToken);
  expect(stored.updatedBy).toBe(admin.userId);
  expect(await answer(await getRule(viewer.sessionToken))).toEqual({ rule: stored });
});

it("requires a matching precondition, replays the stored answer and audits removal", async () => {
  const rule = frame();
  await fault(
    await putRule("test-missing-timestamp", { rule }),
    400,
    "PUBLISHING_RULE_INVALID",
  );
  await fault(
    await putRule("test-invalid-timestamp", {
      rule,
      expectedUpdatedAt: "test-invalid",
    }),
    400,
    "PUBLISHING_RULE_INVALID",
  );
  const earlier = "2026-01-01T00:00:00.000Z";
  await fault(
    await putRule("test-wrong-initial-timestamp", { rule, expectedUpdatedAt: earlier }),
    409,
    "PUBLISHING_RULE_CONFLICT",
  );

  const first = await writeRule("test-first-write", rule);
  await fault(
    await putRule("test-null-existing", { rule, expectedUpdatedAt: null }),
    409,
    "PUBLISHING_RULE_CONFLICT",
  );
  await fault(
    await putRule("test-wrong-timestamp", { rule, expectedUpdatedAt: earlier }),
    409,
    "PUBLISHING_RULE_CONFLICT",
  );
  const second = await writeRule("test-second-write", frame("minor"), first.updatedAt);
  expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));

  await fault(
    await putRule("test-first-write", { rule, expectedUpdatedAt: second.updatedAt }),
    409,
    "IDEMPOTENCY_KEY_REUSED",
  );
  expect(
    await answer(await putRule("test-first-write", { rule, expectedUpdatedAt: null })),
  ).toEqual({ rule: first });
  expect(await events("test-first-write")).toMatchObject([
    {
      event_type: "workspace.publishing_rule.updated",
      action: "skills:publish",
      actor_id: owner.userId,
      resource_id: owner.workspaceId,
      metadata: { previousRule: null, rule: first },
    },
  ]);
  expect(await answer(await getRule())).toEqual({ rule: second });

  const removal = { rule: null, expectedUpdatedAt: second.updatedAt };
  expect(await answer(await putRule("test-remove", removal))).toEqual({ rule: null });
  expect(await answer(await putRule("test-remove", removal))).toEqual({ rule: null });
  expect(await answer(await getRule())).toEqual({ rule: null });
  expect(await events("test-remove")).toMatchObject([
    {
      event_type: "workspace.publishing_rule.removed",
      actor_id: owner.userId,
      metadata: { previousRule: second, rule: null },
    },
  ]);
});

it("refuses foreign, revoked and expired additions and allows stored IDs to be retained", async () => {
  const revoked = (await issueKey("test-revoked-key")).servicePrincipal.id;
  const expired = (await issueKey("test-expired-key")).servicePrincipal.id;
  const foreign = (await issueKey("test-foreign-key", viewer)).servicePrincipal.id;
  const credentialIds = [...frame().credentialIds, revoked, expired];
  const stored = await writeRule("test-while-active", { ...frame(), credentialIds });
  await pool().query(
    "UPDATE service_principals SET revoked_at = clock_timestamp() WHERE id = $1",
    [revoked],
  );
  await pool().query(
    `UPDATE service_principals
        SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
      WHERE id = $1`,
    [expired],
  );

  // Simulate a historical rule with an ID the current API would refuse.
  await pool().query(
    "UPDATE workspace_publishing_rules SET credential_ids = array_append(credential_ids, $2) WHERE workspace_id = $1",
    [owner.workspaceId, foreign],
  );
  const retained = await writeRule(
    "test-retain-inactive-ids",
    { ...frame("minor"), credentialIds: [...credentialIds, foreign] },
    stored.updatedAt,
  );
  expect(retained.credentialIds).toEqual([...credentialIds, foreign]);
  expect(
    await answer(
      await putRule("test-while-active", {
        rule: { ...frame(), credentialIds },
        expectedUpdatedAt: null,
      }),
    ),
  ).toEqual({ rule: stored });
  const pruned = await writeRule(
    "test-prune-inactive-ids",
    frame(),
    retained.updatedAt,
  );
  for (const [index, id] of [foreign, revoked, expired].entries()) {
    await fault(
      await putRule(`test-add-inactive-${index}`, {
        rule: { ...frame(), credentialIds: [...frame().credentialIds, id] },
        expectedUpdatedAt: pruned.updatedAt,
      }),
      400,
      "PUBLISHING_RULE_INVALID",
    );
  }
  expect(await answer(await getRule())).toEqual({ rule: pruned });
});

it.each(["first", "existing"] as const)(
  "gives one winner for concurrent PUTs of a %s rule",
  async (prior) => {
    const previous =
      prior === "existing" ? await writeRule("test-race-initial", frame()) : null;
    const expectedUpdatedAt = previous?.updatedAt ?? null;
    const lock = await pool().connect();
    const first = `test-race-${prior}-left`;
    const second = `test-race-${prior}-right`;
    let pending: Promise<Response>[] = [];
    try {
      await lock.query("BEGIN");
      await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `publishing-rule:${owner.workspaceId}`,
      ]);
      pending = [
        putRule(first, { rule: frame("minor"), expectedUpdatedAt }),
        putRule(second, { rule: frame("major"), expectedUpdatedAt }),
      ];
      await Promise.all([
        waitForLock(first, "advisory"),
        waitForLock(second, "advisory"),
      ]);
      await lock.query("COMMIT");
      const responses = await Promise.all(pending);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const [winner] = responses.filter((response) => response.status === 200);
      const [loser] = responses.filter((response) => response.status === 409);
      if (!winner || !loser)
        throw new Error("Expected one successful and one conflicting response");
      expect(await answer(await getRule())).toEqual(await answer(winner));
      await fault(loser, 409, "PUBLISHING_RULE_CONFLICT");
      expect(await events(first, second)).toHaveLength(1);
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
      await Promise.allSettled(pending);
    }
  },
  15_000,
);

it("uses the starting policy for new skills and leaves their initial publication outside the rule", async () => {
  const unruly = { ...frame(), newSkillPolicy: trustedPolicy("minor", 5) };
  await fault(
    await putRule("test-over-frame", { rule: unruly, expectedUpdatedAt: null }),
    400,
    "PUBLISHING_RULE_INVALID",
  );
  await fault(
    await putRule("test-policy-scope-is-not-a-publication-scope", {
      rule: {
        ...frame(),
        newSkillPolicy: {
          mode: "trusted_auto_publish",
          rules: [
            {
              credentialId: key.servicePrincipal.id,
              requiredScopes: ["skills:amend", "skills:policy"],
              maxBump: "patch",
              dailyLimit: 5,
              allowedContextIds: [],
            },
          ],
        },
      },
      expectedUpdatedAt: null,
    }),
    400,
    "PUBLISHING_RULE_INVALID",
  );

  const noRule = await createSkill("test-create-without-rule");
  expect(await readSkillPolicy(noRule.skill.id)).toEqual(reviewRequired);
  expect(noRule.version).toMatchObject({
    status: "published",
    semanticVersion: "1.0.0",
  });

  const policy = trustedPolicy("patch", 1);
  await writeRule("test-set-starting-policy", {
    ...frame("patch", 1),
    newSkillPolicy: policy,
  });
  const created = await createSkill("test-create-with-rule");
  expect(await readSkillPolicy(created.skill.id)).toEqual(policy);
  expect(created.version).toMatchObject({
    status: "published",
    semanticVersion: "1.0.0",
  });
  expect(created.skill.currentPublishedVersionId).toBe(created.version.id);

  const first = await amend(
    created.skill.id,
    created.version.id,
    "patch",
    "test-first-amend",
  );
  expect(first.autoPublished).toBe(true);
  expect(first.result.limit).toMatchObject({ used: 1, allowed: 1 });
});

it("rejects a confirmation if a skill was created or its policy changed since the list was read", async () => {
  const current = await writeRule("test-preview-rule", frame());
  async function loadRevision() {
    const page = await answer<{ skillRevision: string }>(
      await request("GET", workspacePath("publishing-rule/skills"), "test-preview"),
    );
    return page.skillRevision;
  }
  const body = { rule: null, expectedUpdatedAt: current.updatedAt };
  const beforeCreate = await loadRevision();
  const { skill, version } = await createSkill("test-rule-confirmation");
  await answer(
    await putRule("test-preview-created", {
      ...body,
      expectedSkillRevision: beforeCreate,
    }),
    409,
    "PUBLISHING_CONFIRMATION_CONFLICT",
  );
  expect(await answer(await getRule())).toEqual({ rule: current });

  const beforePolicy = await loadRevision();
  await setSkillPolicy(
    skill.id,
    trustedPolicy("minor", 20),
    "test-policy-after-preview",
  );
  await answer(
    await putRule("test-preview-policy", {
      ...body,
      expectedSkillRevision: beforePolicy,
    }),
    409,
    "PUBLISHING_CONFIRMATION_CONFLICT",
  );
  expect(await answer(await getRule())).toEqual({ rule: current });

  const expectedSkillRevision = await loadRevision();
  expect(
    (await amend(skill.id, version.id, "patch", "test-publish-after-preview"))
      .autoPublished,
  ).toBe(true);
  const confirmed = { ...body, expectedSkillRevision };
  expect(await answer(await putRule("test-preview-fresh", confirmed))).toEqual({
    rule: null,
  });
  expect(await answer(await putRule("test-preview-fresh", confirmed))).toEqual({
    rule: null,
  });
});

it("caps bump and the sixth patch and uses a lowered frame on the next amend", async () => {
  const { skill, version } = await createSkill("test-frame-caps");
  const written = trustedPolicy("minor", 20);
  await setSkillPolicy(skill.id, written, "test-skill-minor");

  const initial = await writeRule("test-minor-frame", frame("minor", 6));
  await setSkillPolicy(skill.id, trustedPolicy("major", 20), "test-skill-major");
  const major = await amend(skill.id, version.id, "major", "test-major-waits");
  expect(major).toMatchObject({
    autoPublished: false,
    policyDecision: { reason: "bump_exceeds_limit" },
    result: { rule: { source: "workspace", index: null } },
  });

  await setSkillPolicy(skill.id, written, "test-restore-skill-minor");
  const lowered = await writeRule("test-lower-to-patch", frame(), initial.updatedAt);
  const minor = await amend(skill.id, version.id, "minor", "test-next-minor-waits");
  expect(minor).toMatchObject({
    autoPublished: false,
    policyDecision: { reason: "bump_exceeds_limit" },
    result: { rule: { source: "workspace", index: null } },
  });

  let base = version.id;
  for (let index = 1; index <= 5; index += 1) {
    const patch = await amend(skill.id, base, "patch", `test-patch-${index}`);
    expect(patch.autoPublished).toBe(true);
    expect(patch.result.limit).toMatchObject({
      scope: "workspace",
      used: index,
      allowed: 5,
    });
    base = patch.candidate.id;
  }
  const sixth = await amend(skill.id, base, "patch", "test-sixth-waits");
  expect(sixth).toMatchObject({
    autoPublished: false,
    policyDecision: { reason: "daily_limit_reached" },
    result: { limit: { scope: "workspace", used: 5, allowed: 5 } },
  });
  await writeRule("test-lower-daily", frame("patch", 4), lowered.updatedAt);
  expect(
    (await amend(skill.id, base, "patch", "test-next-amend-lowered-daily")).result
      .limit,
  ).toMatchObject({ scope: "workspace", used: 5, allowed: 4 });
  expect(await readSkillPolicy(skill.id)).toEqual(written);
}, 30_000);

it("orders a first PUT after an in-flight amend holding the shared rule lock", async () => {
  const { skill, version } = await createSkill("test-before-first-amend-race");
  await setSkillPolicy(skill.id, trustedPolicy("minor", 20), "test-amend-race-policy");
  const blocker = await pool().connect();
  const pending: Promise<unknown>[] = [];
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM skills WHERE id = $1 FOR UPDATE", [skill.id]);
    const amendment = amend(skill.id, version.id, "minor", "test-amend-race");
    pending.push(amendment.catch(() => undefined));
    await waitForLock("test-amend-race");
    const setting = writeRule("test-first-rule-during-amend", frame());
    pending.push(setting.catch(() => undefined));
    await waitForLock("test-first-rule-during-amend", "advisory");
    await blocker.query("COMMIT");
    const oldAnswer = await amendment;
    expect(oldAnswer.autoPublished).toBe(true);
    const stored = await setting;
    expect(await answer(await getRule())).toEqual({ rule: stored });
    const next = await amend(
      skill.id,
      oldAnswer.candidate.id,
      "minor",
      "test-after-amend-race",
    );
    expect(next.policyDecision.reason).toBe("bump_exceeds_limit");
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await Promise.allSettled(pending);
  }
}, 15_000);

it("orders a first PUT after an in-flight create holding the shared rule lock", async () => {
  const blocker = await pool().connect();
  const pending: Promise<unknown>[] = [];
  const policy = trustedPolicy("patch", 5);
  try {
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE skills IN SHARE MODE");
    const creation = createSkill("test-create-race");
    pending.push(creation.catch(() => undefined));
    await waitForLock("test-create-race", "relation");
    const setting = writeRule("test-first-rule-during-create", {
      ...frame(),
      newSkillPolicy: policy,
    });
    pending.push(setting.catch(() => undefined));
    await waitForLock("test-first-rule-during-create", "advisory");
    await blocker.query("COMMIT");
    const created = await creation;
    expect(await readSkillPolicy(created.skill.id)).toEqual(reviewRequired);
    expect(created.version.status).toBe("published");
    const stored = await setting;
    expect(await answer(await getRule())).toEqual({ rule: stored });
    const next = await createSkill("test-after-create-race");
    expect(await readSkillPolicy(next.skill.id)).toEqual(policy);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await Promise.allSettled(pending);
  }
}, 15_000);
