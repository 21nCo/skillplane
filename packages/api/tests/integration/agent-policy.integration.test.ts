import { migrateDatabase, resolveTestDatabaseUrl } from "@skillplane/db";
import {
  SERVICE_PRINCIPAL_SCOPES,
  type AmendmentPolicy,
  type SemanticBump,
  type ServicePrincipalScope,
  type TrustedAutoPublishRule,
} from "@skillplane/domain";
import {
  createSkillBundleFixture,
  seedTenantFixture,
  TestObjectStorage,
  type TenantFixture,
} from "@skillplane/testing";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { buildApiServices, createApiApp, type ApiServices } from "../../src/index.js";

const database = `skillplane_agent_policy_${crypto.randomUUID().slice(0, 8)}_test`;
const reviewRequired = { mode: "review_required" } as const;
let adminPool: Pool;
let services: ApiServices;
let app: ReturnType<typeof createApiApp>;
let owner: TenantFixture;
let outsider: TenantFixture;
let allScopes: IssuedKey;
let policyOnly: IssuedKey;
let noPolicy: IssuedKey;

interface IssuedKey {
  credential: string;
  servicePrincipal: { id: string };
}

interface CreatedSkill {
  skill: { id: string; updatedAt: string };
  version: { id: string };
}

function workspace(path = "", tenant = owner) {
  return `/api/v1/workspaces/${tenant.workspaceId}${path}`;
}

function request(
  method: string,
  path: string,
  requestId: string,
  body?: object,
  token = owner.sessionToken,
  tenant = owner,
) {
  return app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "idempotency-key": requestId,
      "x-request-id": requestId,
      "x-skillplane-workspace-id": tenant.workspaceId,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function answer<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return ((await response.json()) as { data: T }).data;
}

async function fault(
  response: Response,
  status: number,
  code: string,
  details?: object,
) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({
    error: { code, ...(details ? { details } : {}) },
  });
}

async function issueKey(
  name: string,
  role: "admin" | "viewer",
  scopes: readonly ServicePrincipalScope[],
) {
  return answer<IssuedKey>(
    await request("POST", workspace("/service-principals"), name, {
      name,
      role,
      scopes,
    }),
    201,
  );
}

function rule(
  key: IssuedKey,
  overrides: Partial<TrustedAutoPublishRule> = {},
): TrustedAutoPublishRule {
  return {
    credentialId: key.servicePrincipal.id,
    requiredScopes: ["skills:amend"],
    maxBump: "minor",
    allowedContextIds: [],
    dailyLimit: 5,
    ...overrides,
  };
}

function trusted(...rules: TrustedAutoPublishRule[]): AmendmentPolicy {
  return { mode: "trusted_auto_publish", rules };
}

async function installFrame(
  requestId: string,
  keys = [allScopes, policyOnly, noPolicy],
  dailyLimit: number | null = 20,
) {
  const path = workspace("/publishing-rule");
  const { rule: current } = await answer<{ rule: { updatedAt: string } | null }>(
    await request("GET", path, `${requestId}-get`),
  );
  await answer(
    await request("PUT", path, requestId, {
      rule: {
        credentialIds: keys.map((key) => key.servicePrincipal.id),
        maxBump: "minor",
        dailyLimit,
        newSkillPolicy: reviewRequired,
      },
      expectedUpdatedAt: current?.updatedAt ?? null,
    }),
  );
}

async function createSkill(slug: string, tenant = owner) {
  const bundle = await createSkillBundleFixture({
    name: slug,
    slug,
    description: "Tests a skill amendment policy.",
    tags: [],
    skillMarkdown: "# Test policy\n\nRead the policy before submitting an amendment.\n",
  });
  return answer<CreatedSkill>(
    await request(
      "POST",
      workspace("/skills", tenant),
      slug,
      { bundleBase64: Buffer.from(bundle).toString("base64"), visibility: "private" },
      tenant.sessionToken,
      tenant,
    ),
    201,
  );
}

function policyPath(skill: CreatedSkill) {
  return `/api/v1/skills/${skill.skill.id}/amendment-policy`;
}

function putPolicy(
  skill: CreatedSkill,
  key: IssuedKey | null,
  id: string,
  policy: AmendmentPolicy,
  preconditions = {},
) {
  return request(
    "PUT",
    policyPath(skill),
    id,
    { policy, ...preconditions },
    key?.credential,
  );
}

async function amend(
  skill: CreatedSkill,
  id: string,
  proposedBump: SemanticBump = "minor",
  base = skill.version.id,
) {
  return answer<{
    candidate: { id: string };
    review: { id: string };
    policyDecision: { outcome: string; reason: string; matchedRule: number | null };
    autoPublished: boolean;
  }>(
    await request(
      "POST",
      `/api/v1/skills/${skill.skill.id}/amendments`,
      id,
      {
        baseVersionId: base,
        proposedBump,
        changes: [
          { operation: "add", path: `references/${id}.md`, content: "Test evidence." },
        ],
        learning: {
          summary: "Check the publishing limit",
          observation: "The rule applies to today's changes.",
          rationale: "Use the written limit.",
          confidence: "high",
          evidenceUnavailableReason: "Test fixture",
          validationNotRunReason: "Test fixture",
        },
        caller: {
          agent: "test-agent",
          model: "test-model",
          client: "test-client",
          runId: "test-run",
        },
      },
      allScopes.credential,
    ),
    201,
  );
}

beforeAll(async () => {
  const url = new URL(await resolveTestDatabaseUrl());
  url.pathname = "/postgres";
  adminPool = new Pool({ connectionString: url.toString(), max: 1 });
  await adminPool.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  url.pathname = `/${database}`;
  const databaseUrl = url.toString();
  await migrateDatabase(databaseUrl);
  owner = await seedTenantFixture(databaseUrl, "test-policy-owner");
  outsider = await seedTenantFixture(databaseUrl, "test-policy-outsider");
  services = await buildApiServices({
    RUNTIME_ENV: "local",
    DATABASE_ADAPTER: "postgres",
    AUTH_MODE: "disabled",
    DATABASE_URL: databaseUrl,
    SKILL_COMPOSITION_WRITES_ENABLED: "true",
    OAUTH_ISSUER: "https://app.test.example",
    SKILL_BUNDLES: new TestObjectStorage(),
  });
  app = createApiApp({ getServices: async () => services });
  await services.database.pool.query(
    "UPDATE skills SET archived_at = now() WHERE id = $1",
    [owner.skillId],
  );
  allScopes = await issueKey("test-all-scopes", "admin", SERVICE_PRINCIPAL_SCOPES);
  policyOnly = await issueKey("test-viewer-policy", "viewer", ["skills:policy"]);
  noPolicy = await issueKey(
    "test-no-policy",
    "admin",
    SERVICE_PRINCIPAL_SCOPES.filter((scope) => scope !== "skills:policy"),
  );
}, 120_000);

beforeEach(async () => {
  await services.database.pool.query(
    "DELETE FROM workspace_publishing_rules WHERE workspace_id = $1",
    [owner.workspaceId],
  );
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

it("refuses key policy writes without a frame while preserving existing amendment behavior", async () => {
  const skill = await createSkill("test-no-workspace-rule");
  await fault(
    await putPolicy(skill, allScopes, "test-no-rule-set", trusted(rule(allScopes))),
    403,
    "AMENDMENT_POLICY_DENIED",
  );
  await fault(
    await putPolicy(skill, noPolicy, "test-no-right-set", reviewRequired),
    403,
    "AUTH_SCOPE_REQUIRED",
  );
  await answer(
    await putPolicy(skill, null, "test-existing-person-set", trusted(rule(allScopes))),
  );
  const amendment = await amend(skill, "test-legacy-amend");
  expect(amendment.policyDecision).toEqual({
    outcome: "auto_publish",
    reason: "trusted_rule_matched",
    matchedRule: 0,
  });
  expect(
    await answer(
      await request(
        "GET",
        `${policyPath(skill)}?includeEffective=true`,
        "test-get-no-frame",
      ),
    ),
  ).toMatchObject({
    workspaceRule: null,
    effectivePolicy: trusted(rule(allScopes)),
  });
  await services.database.pool.query(
    "UPDATE skills SET archived_at = now() WHERE id = $1",
    [skill.skill.id],
  );
});

it("applies the key's minor/5 rule on the next amend and denies each out-of-frame wish", async () => {
  await installFrame("test-minor-twenty");
  const skill = await createSkill("test-key-rule");
  const policy = trusted(rule(allScopes));
  const updateId = "test-key-rule-write";
  const before = {
    expectedPolicy: reviewRequired,
    expectedUpdatedAt: skill.skill.updatedAt,
  };
  const updated = await putPolicy(skill, allScopes, updateId, policy, before);
  expect(updated.status).toBe(200);
  const legacy = JSON.stringify({
    ok: true,
    data: { policy },
    meta: { requestId: updateId },
  });
  expect(await updated.text()).toBe(legacy);
  await answer(await putPolicy(skill, allScopes, updateId, policy, before));
  await fault(
    await putPolicy(skill, allScopes, updateId, policy),
    409,
    "IDEMPOTENCY_KEY_REUSED",
  );
  await fault(
    await putPolicy(skill, allScopes, "test-wrong-policy", policy, {
      expectedPolicy: reviewRequired,
    }),
    409,
    "AMENDMENT_POLICY_CONFLICT",
  );
  await fault(
    await putPolicy(skill, allScopes, "test-wrong-time", policy, {
      expectedUpdatedAt: skill.skill.updatedAt,
    }),
    409,
    "SKILL_METADATA_CONFLICT",
  );

  for (const [wish, overrides] of [
    ["major", { maxBump: "major" }],
    ["too-many", { dailyLimit: 21 }],
    ["unlimited", { dailyLimit: null }],
    ["another-key", { credentialId: policyOnly.servicePrincipal.id }],
  ] satisfies [string, Partial<TrustedAutoPublishRule>][]) {
    await fault(
      await putPolicy(
        skill,
        allScopes,
        `test-${wish}`,
        trusted(rule(allScopes, overrides)),
      ),
      403,
      "AMENDMENT_POLICY_DENIED",
      {
        allowedMaxBump: "minor",
        allowedDailyLimit: 20,
        allowedCredentialId: allScopes.servicePrincipal.id,
      },
    );
  }
  await fault(
    await putPolicy(skill, noPolicy, "test-still-no-right", trusted(rule(noPolicy))),
    403,
    "AUTH_SCOPE_REQUIRED",
  );

  const get = await request("GET", policyPath(skill), "test-legacy-policy-get");
  expect(get.status).toBe(200);
  expect(await get.text()).toBe(
    JSON.stringify({
      ok: true,
      data: { policy },
      meta: { requestId: "test-legacy-policy-get" },
    }),
  );
  const explained = await answer(
    await request(
      "GET",
      `${policyPath(skill)}?includeEffective=true`,
      "test-effective-policy",
    ),
  );
  expect(explained).toEqual({
    policy,
    workspaceRule: {
      credentialIds: [allScopes, policyOnly, noPolicy].map(
        (key) => key.servicePrincipal.id,
      ),
      maxBump: "minor",
      dailyLimit: 20,
    },
    effectivePolicy: policy,
  });

  let base = skill.version.id;
  for (let n = 1; n <= 5; n += 1) {
    const published = await amend(skill, `test-in-frame-${n}`, "minor", base);
    expect(published.policyDecision).toEqual({
      outcome: "auto_publish",
      reason: "trusted_rule_matched",
      matchedRule: 0,
    });
    base = published.candidate.id;
  }
  const waiting = await amend(skill, "test-past-five", "minor", base);
  expect(waiting.policyDecision).toEqual({
    outcome: "review_required",
    reason: "daily_limit_reached",
    matchedRule: null,
  });
  const audit = await services.database.pool.query(
    `SELECT actor_type, actor_id, action FROM audit_events
      WHERE request_id = $1 AND event_type = 'skill.amendment_policy.updated'`,
    [updateId],
  );
  expect(audit.rows).toEqual([
    {
      actor_type: "service_principal",
      actor_id: allScopes.servicePrincipal.id,
      action: "skills:policy",
    },
  ]);

  const path = `/api/v1/skills/${skill.skill.id}`;
  for (const endpoint of [
    `${path}/reviews/${waiting.review.id}/approve`,
    `${path}/reviews/${waiting.review.id}/reject`,
    `${path}/candidates/${waiting.candidate.id}/approve`,
    `${path}/candidates/${waiting.candidate.id}/reject`,
    `${path}/versions/${base}/lifecycle`,
  ]) {
    const blocked = await request(
      "POST",
      endpoint,
      "test-publisher-blocked",
      {
        state: "deprecated",
        reason: "Test gate",
      },
      allScopes.credential,
    );
    expect(blocked.status, endpoint).toBe(403);
  }
  for (const [method, endpoint] of [
    ["POST", "/service-principals"],
    ["POST", `/service-principals/${allScopes.servicePrincipal.id}/rotate`],
    ["DELETE", `/service-principals/${allScopes.servicePrincipal.id}`],
    ["GET", "/members"],
    ["PATCH", `/members/${owner.userId}`],
    ["GET", "/publishing-rule"],
    ["GET", "/publishing-rule/skills"],
    ["PUT", "/publishing-rule"],
    ["PUT", "/review-notice"],
    ["PATCH", ""],
  ] as const) {
    const blocked = await request(
      method,
      workspace(endpoint),
      "test-workspace-blocked",
      undefined,
      allScopes.credential,
    );
    expect(blocked.status, endpoint).toBe(401);
  }
  await services.database.pool.query(
    "UPDATE skills SET archived_at = now() WHERE id = $1",
    [skill.skill.id],
  );
});

it("lets a viewer key set only its own rule while preserving other positions and person-set restrictions", async () => {
  await installFrame("test-viewer-frame");
  const skill = await createSkill("test-viewer-policy");
  const viewerRule = rule(policyOnly);
  const beforeRule = rule(noPolicy, { maxBump: "patch" });
  const afterRule = rule(allScopes, { dailyLimit: 8 });
  const surrounding = trusted(beforeRule, viewerRule, afterRule);
  await answer(await putPolicy(skill, null, "test-surrounding-set", surrounding));
  const reduced = rule(policyOnly, { maxBump: "patch", dailyLimit: 2 });
  expect(
    await answer(
      await putPolicy(skill, policyOnly, "test-viewer-write", trusted(reduced), {
        expectedPolicy: surrounding,
      }),
    ),
  ).toEqual({
    policy: trusted(beforeRule, reduced, afterRule),
  });
  await fault(
    await request(
      "GET",
      policyPath(skill),
      "test-viewer-read-denied",
      undefined,
      policyOnly.credential,
    ),
    403,
    "AUTH_SCOPE_REQUIRED",
  );
  await fault(
    await request(
      "POST",
      `/api/v1/skills/${skill.skill.id}/amendments`,
      "test-viewer-amend-denied",
      {},
      policyOnly.credential,
    ),
    403,
    "WORKSPACE_FORBIDDEN",
  );

  expect(
    await answer(
      await putPolicy(skill, policyOnly, "test-viewer-remove", reviewRequired),
    ),
  ).toEqual({ policy: trusted(beforeRule, afterRule) });
  const context = await answer<{ context: { id: string } }>(
    await request(
      "POST",
      `/api/v1/skills/${skill.skill.id}/contexts`,
      "test-policy-context",
      {
        slug: "test-policy-context",
        name: "Test policy context",
        type: "custom",
        knowledge: "Test context notes.",
      },
    ),
    201,
  );
  const restricted = rule(policyOnly, {
    allowedContextIds: [context.context.id],
    requiredScopes: ["contexts:read", "skills:amend"],
  });
  await answer(
    await putPolicy(
      skill,
      null,
      "test-set-restrictions",
      trusted(beforeRule, restricted, afterRule),
    ),
  );
  for (const [id, wish] of [
    ["remove-constraints", reviewRequired],
    ["drop-contexts", trusted({ ...restricted, allowedContextIds: [] })],
    ["drop-scope", trusted({ ...restricted, requiredScopes: ["skills:amend"] })],
  ] as const) {
    await fault(
      await putPolicy(skill, policyOnly, `test-${id}`, wish),
      403,
      "AMENDMENT_POLICY_DENIED",
    );
  }
  await answer(
    await putPolicy(
      skill,
      policyOnly,
      "test-keep-constraints",
      trusted({ ...restricted, maxBump: "patch" }),
    ),
  );

  await answer(
    await putPolicy(skill, null, "test-own-duplicate", trusted(viewerRule, viewerRule)),
  );
  await fault(
    await putPolicy(skill, policyOnly, "test-duplicates-denied", trusted(reduced)),
    403,
    "AMENDMENT_POLICY_DENIED",
  );
  await answer(
    await putPolicy(
      skill,
      null,
      "test-other-duplicate",
      trusted(afterRule, viewerRule, afterRule),
    ),
  );
  await fault(
    await putPolicy(skill, policyOnly, "test-displace-denied", reviewRequired),
    403,
    "AMENDMENT_POLICY_DENIED",
  );
  await answer(
    await putPolicy(
      skill,
      null,
      "test-full-policy",
      trusted(...Array.from({ length: 50 }, () => afterRule)),
    ),
  );
  await fault(
    await putPolicy(skill, policyOnly, "test-over-fifty", trusted(reduced)),
    403,
    "AMENDMENT_POLICY_DENIED",
  );
  await installFrame("test-viewer-unnamed", [allScopes]);
  await fault(
    await putPolicy(skill, policyOnly, "test-unlisted-key", trusted(reduced)),
    403,
    "AMENDMENT_POLICY_DENIED",
  );
  await services.database.pool.query(
    "UPDATE skills SET archived_at = now() WHERE id = $1",
    [skill.skill.id],
  );
});

it("paginates by utilization, counts both views and excludes archived and other-workspace skills", async () => {
  await installFrame("test-list-frame");
  const low = await createSkill("test-list-low");
  const full = await createSkill("test-list-full");
  const above = await createSkill("test-list-above");
  const archived = await createSkill("test-list-archived");
  const hidden = await createSkill("test-list-hidden", outsider);
  await services.database.pool.query(
    "UPDATE skills SET archived_at = now() WHERE id = $1",
    [archived.skill.id],
  );
  await answer(
    await putPolicy(low, allScopes, "test-list-low-policy", trusted(rule(allScopes))),
  );
  await answer(
    await putPolicy(
      full,
      allScopes,
      "test-list-full-policy",
      trusted(rule(allScopes, { dailyLimit: 1 })),
    ),
  );
  await answer(
    await putPolicy(
      above,
      null,
      "test-list-above-policy",
      trusted(rule(allScopes, { maxBump: "major", dailyLimit: null })),
    ),
  );
  const lowFirst = await amend(low, "test-list-low-first");
  expect(
    (await amend(low, "test-list-low-next", "minor", lowFirst.candidate.id))
      .autoPublished,
  ).toBe(true);
  expect((await amend(full, "test-list-full-once")).autoPublished).toBe(true);

  const path = workspace("/publishing-rule/skills");
  const querySpy = vi.spyOn(Client.prototype, "query");
  const list = async (suffix: string, id: string) =>
    answer<{
      skills: { skillId: string }[];
      total: number;
      aboveTotal: number;
      nextCursor: string | null;
    }>(await request("GET", `${path}?${suffix}`, id));
  try {
    const first = await list("view=use&limit=1", "test-list-first");
    expect(first).toMatchObject({
      skills: [
        {
          skillId: full.skill.id,
          usedToday: 1,
          allowedToday: 1,
          above: false,
          rules: [
            {
              index: 0,
              credentialId: allScopes.servicePrincipal.id,
              maxBump: "minor",
              used: 1,
              allowed: 1,
            },
          ],
        },
      ],
      total: 3,
      aboveTotal: 1,
      nextCursor: expect.any(String),
    });
    const countQueries = () =>
      querySpy.mock.calls.filter(
        ([sql]) =>
          typeof sql === "string" &&
          sql.includes("count(*)") &&
          sql.includes("FROM skill_versions"),
      ).length;
    expect(countQueries()).toBe(1);
    const second = await list(
      `view=use&limit=2&cursor=${first.nextCursor}`,
      "test-list-next",
    );
    expect(second).toMatchObject({
      skills: [
        { skillId: low.skill.id, usedToday: 2, allowedToday: 5, above: false },
        { skillId: above.skill.id, usedToday: 0, allowedToday: 20, above: true },
      ],
      total: 3,
      aboveTotal: 1,
      nextCursor: null,
    });
    expect(countQueries()).toBe(2);
    const onlyAbove = await list("view=above", "test-list-filter");
    expect(onlyAbove).toMatchObject({
      total: 1,
      aboveTotal: 1,
      skills: [
        {
          skillId: above.skill.id,
          policy: trusted(rule(allScopes, { maxBump: "major", dailyLimit: null })),
          effectivePolicy: trusted(rule(allScopes, { dailyLimit: 20 })),
        },
      ],
    });
    const ids = [...first.skills, ...second.skills].map((skill) => skill.skillId);
    expect(ids).not.toContain(hidden.skill.id);
    expect(ids).not.toContain(archived.skill.id);
    await fault(
      await request(
        "GET",
        `${path}?view=above&cursor=${first.nextCursor}`,
        "test-list-other-view",
      ),
      400,
      "CURSOR_FILTER_MISMATCH",
    );
    await fault(
      await request(
        "GET",
        `${workspace("/publishing-rule/skills", outsider)}?cursor=${first.nextCursor}`,
        "test-list-other-workspace",
        undefined,
        outsider.sessionToken,
        outsider,
      ),
      400,
      "CURSOR_FILTER_MISMATCH",
    );
  } finally {
    querySpy.mockRestore();
  }
});

it("takes the shared workspace lock before the skill row and uses a concurrent tighter frame", async () => {
  const skill = await createSkill("test-rule-lock-order");
  await installFrame("test-lock-frame");
  const client = await services.database.pool.connect();
  const requestId = "test-key-lock-order";
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `publishing-rule:${owner.workspaceId}`,
    ]);
    await client.query("SELECT id FROM skills WHERE id = $1 FOR UPDATE", [
      skill.skill.id,
    ]);
    await client.query(
      "UPDATE workspace_publishing_rules SET max_bump = 'patch' WHERE workspace_id = $1",
      [owner.workspaceId],
    );
    const pending = putPolicy(skill, allScopes, requestId, trusted(rule(allScopes)));
    await expect
      .poll(
        async () => {
          const { rows } = await services.database.pool.query<{ wait_event: string }>(
            "SELECT wait_event FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
            [`skillplane request=${requestId}`],
          );
          return rows[0]?.wait_event;
        },
        { timeout: 4_000, interval: 25 },
      )
      .toBe("advisory");
    await client.query("COMMIT");
    await fault(await pending, 403, "AMENDMENT_POLICY_DENIED", {
      allowedMaxBump: "patch",
    });
    expect(
      await answer(await request("GET", policyPath(skill), "test-policy-after-lock")),
    ).toEqual({
      policy: reviewRequired,
    });
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
});
