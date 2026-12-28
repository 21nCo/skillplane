import { migrateDatabase, resolveTestDatabaseUrl } from "@skillplane/db";
import {
  createSkillBundleFixture,
  purgeTenantFixture,
  seedTenantFixture,
  TestObjectStorage,
  type TenantFixture,
} from "@skillplane/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApiServices, createApiApp, type ApiServices } from "../../src/index.js";

const issuer = "https://app.test.example";
const requestOrigin = "http://localhost:5797";
const suffix = `test-amend-result-${crypto.randomUUID().slice(0, 8)}`;
const skillSlug = "test-amend-receipt";
const legacyKeys = ["autoPublished", "candidate", "policyDecision", "review"];
let databaseUrl: string;
let services: ApiServices;
let tenant: TenantFixture;
let app: ReturnType<typeof createApiApp>;
let initialVersionId: string;
let skillId: string;

function headers(key: string, token = tenant.sessionToken): HeadersInit {
  return {
    authorization: `Bearer ${token}`,
    "x-skillplane-workspace-id": tenant.workspaceId,
    "idempotency-key": key,
    "content-type": "application/json",
  };
}

function request(path: string, key: string, body: object, token?: string) {
  return app.request(
    new Request(requestOrigin + path, {
      method: "POST",
      headers: headers(key, token),
      body: JSON.stringify(body),
    }),
  );
}

async function data<T>(response: Response, status = 201): Promise<T> {
  expect(response.status).toBe(status);
  return ((await response.json()) as { data: T }).data;
}

function input(baseVersionId: string, index: string | number) {
  return {
    baseVersionId,
    proposedBump: "patch",
    changes: [
      {
        operation: "add",
        path: `references/test-${String(index)}.md`,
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
  };
}

function amend(body: object, key: string, token?: string) {
  return request(`/api/v1/skills/${skillId}/amendments`, key, body, token);
}

interface Answer {
  candidate: { id: string; status: string; semanticVersion: string | null };
  review: { id: string; status: string };
  policyDecision: { matchedRule: number | null; outcome: string; reason: string };
  autoPublished: boolean;
  result?: {
    outcome: string;
    message: string;
    versionId: string;
    semanticVersion: string | null;
    reason: string;
    rule: { source: string; index: number | null } | null;
    limit: { scope: string; used: number; allowed: number; resetsAt: string } | null;
    reviewUrl: string | null;
  };
}

beforeAll(async () => {
  databaseUrl = await resolveTestDatabaseUrl();
  await migrateDatabase(databaseUrl);
  tenant = await seedTenantFixture(databaseUrl, suffix);
  services = await buildApiServices({
    RUNTIME_ENV: "local",
    DATABASE_ADAPTER: "postgres",
    AUTH_MODE: "disabled",
    DATABASE_URL: databaseUrl,
    OAUTH_ISSUER: issuer,
    SKILL_BUNDLES: new TestObjectStorage(),
  });
  app = createApiApp({ getServices: async () => services });
  const bundle = await createSkillBundleFixture({
    name: "Test amendment receipt",
    slug: skillSlug,
    description: "Test amendments against the current version.",
    tags: [],
    skillMarkdown: "# Test skill\n\nRead the source first.\n",
  });
  const created = await data<{ skill: { id: string }; version: { id: string } }>(
    await request(
      `/api/v1/workspaces/${tenant.workspaceId}/skills`,
      "test-create-receipt",
      {
        bundleBase64: Buffer.from(bundle).toString("base64"),
        visibility: "workspace",
      },
    ),
  );
  skillId = created.skill.id;
  initialVersionId = created.version.id;
});

afterAll(async () => {
  await services?.datafn.close();
  await services?.email?.close();
  await services?.database.close();
  if (tenant) await purgeTenantFixture(databaseUrl, suffix);
});

it("replays a waiting receipt with either answer shape and a trusted review URL", async () => {
  const body = input(initialVersionId, "wait");
  const key = "test-wait-receipt";
  const legacy = await data<Answer>(await amend(body, key));
  expect(Object.keys(legacy).sort()).toEqual(legacyKeys);
  expect(Object.keys(legacy.policyDecision).sort()).toEqual([
    "matchedRule",
    "outcome",
    "reason",
  ]);
  expect(legacy.policyDecision).toEqual({
    outcome: "review_required",
    reason: "policy_requires_review",
    matchedRule: null,
  });
  const optedIn = await data<Answer>(
    await amend({ ...body, includeResult: true }, key),
  );
  const workspace = await services.controlDatabase.pool.query<{ slug: string }>(
    "SELECT slug FROM workspaces WHERE id = $1",
    [tenant.workspaceId],
  );
  const workspaceSlug = workspace.rows[0]?.slug;
  if (!workspaceSlug) throw new Error("Test workspace slug is missing");
  const reviewPath = `/${workspaceSlug}/skills/${skillSlug}/candidates/${encodeURIComponent(legacy.review.id)}`;
  expect(optedIn).toEqual({
    ...legacy,
    result: {
      outcome: "waiting",
      message: "This skill requires review.",
      versionId: legacy.candidate.id,
      semanticVersion: null,
      reason: "policy_requires_review",
      rule: null,
      limit: null,
      reviewUrl: issuer + reviewPath,
    },
  });
  expect(
    await data<Answer>(await amend({ ...body, includeResult: false }, key)),
  ).toEqual(legacy);

  const review = await app.request(
    `${requestOrigin}/api/v1/skills/${skillId}/candidates/${legacy.review.id}`,
    {
      headers: headers("test-read-receipt"),
    },
  );
  const reviewDetail = await data<Pick<Answer, "review" | "candidate">>(review, 200);
  expect(reviewDetail).toMatchObject({
    review: { id: legacy.review.id, status: "pending" },
    candidate: { id: legacy.candidate.id, status: "pending_review" },
  });
  expect(Object.keys(reviewDetail.review)).toEqual(Object.keys(legacy.review));
  expect(Object.keys(reviewDetail.candidate)).toEqual(Object.keys(legacy.candidate));
  expect(JSON.stringify(reviewDetail)).not.toMatch(/decision_detail|"detail"/u);
});

it("returns all malformed input faults before creating a review", async () => {
  const body = input(initialVersionId, "bad");
  const secret = "ghp_" + "test-fake-key-value";
  const res = await amend(
    {
      ...body,
      changes: [{ operation: "add", path: `../${secret}` }],
      learning: {
        ...body.learning,
        evidenceUnavailableReason: null,
        validationNotRunReason: null,
        summary: secret,
      },
      caller: { ...body.caller, [secret]: secret },
    },
    "test-bad-receipt",
  );
  expect(res.status).toBe(400);
  const response = await res.text();
  expect(response).not.toContain(secret);
  expect(JSON.parse(response).error).toMatchObject({
    code: "SKILL_PATH_INVALID",
    details: { field: "changes[0].path", faultCount: 6 },
  });
});

it("chains published version IDs and reports the sixth change against the workspace limit", async () => {
  const service = await data<{ credential: string; servicePrincipal: { id: string } }>(
    await request(
      `/api/v1/workspaces/${tenant.workspaceId}/service-principals`,
      "test-create-key",
      {
        name: "Test amendment key",
        role: "editor",
        scopes: ["skills:amend"],
        delegatedUserId: tenant.userId,
      },
    ),
  );
  const workspaceId = tenant.workspaceId;
  const policy = {
    mode: "trusted_auto_publish",
    rules: [
      {
        credentialId: service.servicePrincipal.id,
        requiredScopes: ["skills:amend"],
        maxBump: "minor",
        allowedContextIds: [],
        dailyLimit: 20,
      },
    ],
  };
  const db = services.database.pool;
  await db.query("UPDATE skills SET amendment_policy = $2 WHERE id = $1", [
    skillId,
    policy,
  ]);
  await db.query(
    `INSERT INTO workspace_publishing_rules
       (workspace_id, credential_ids, max_bump, daily_limit, new_skill_policy, updated_at, updated_by)
     VALUES ($1, $2, 'patch', 5, '{"mode":"review_required"}', now(), $3)`,
    [workspaceId, [service.servicePrincipal.id], tenant.userId],
  );

  const blockedMinor = await data<Answer>(
    await amend(
      {
        ...input(initialVersionId, "minor"),
        proposedBump: "minor",
        includeResult: true,
      },
      "test-minor",
      service.credential,
    ),
  );
  expect(blockedMinor.result).toMatchObject({
    reason: "bump_exceeds_limit",
    rule: { source: "workspace", index: null },
    limit: null,
  });
  const human = await data<Answer>(
    await amend(
      {
        ...input(initialVersionId, "human"),
        includeResult: true,
      },
      "test-human",
    ),
  );
  expect(human.result).toMatchObject({
    reason: "human_principal",
    rule: null,
    limit: null,
  });

  let base = initialVersionId;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const body = input(base, attempt);
    const key = `test-publish-${attempt}`;
    const published = await data<Answer>(
      await amend({ ...body, includeResult: true }, key, service.credential),
    );
    expect(published.result).toMatchObject({
      outcome: "published",
      versionId: published.candidate.id,
      semanticVersion: `1.0.${attempt}`,
      reason: "trusted_rule_matched",
      message: `Published as 1.0.${attempt}. ${attempt} of 5 today for this skill, starts again 00:00 UTC`,
      limit: { scope: "workspace", used: attempt, allowed: 5 },
      reviewUrl: null,
    });
    if (attempt === 1) {
      const { result, ...legacy } = published;
      const replay = await data<Answer>(await amend(body, key, service.credential));
      expect(Object.keys(replay).sort()).toEqual(legacyKeys);
      expect(replay).toEqual(legacy);
      expect(result?.versionId).toBe(replay.candidate.id);
    }
    if (!published.result) throw new Error("Published receipt is missing");
    base = published.result.versionId;
  }

  const body = input(base, 6);
  const waiting = await data<Answer>(
    await amend({ ...body, includeResult: true }, "test-sixth", service.credential),
  );
  expect(waiting.result).toMatchObject({
    outcome: "waiting",
    message: "5 of 5 today for this skill, starts again 00:00 UTC",
    versionId: waiting.candidate.id,
    semanticVersion: null,
    reason: "daily_limit_reached",
    rule: { source: "workspace", index: null },
    limit: {
      scope: "workspace",
      used: 5,
      allowed: 5,
      resetsAt: expect.stringMatching(/T00:00:00\.000Z$/u),
    },
  });
  expect(waiting.result?.reviewUrl).toMatch(
    new RegExp(`^${issuer}/[^/]+/skills/${skillSlug}/candidates/`),
  );
  expect(waiting.policyDecision.matchedRule).toBeNull();
  const persisted = await db.query<{ decision_detail: unknown }>(
    "SELECT decision_detail FROM amendment_reviews WHERE id = $1",
    [waiting.review.id],
  );
  expect(persisted.rows[0]?.decision_detail).toEqual({
    rule: waiting.result?.rule,
    maxBump: "patch",
    limit: waiting.result?.limit,
  });

  await db.query(
    `UPDATE idempotency_records SET response_body = response_body #- '{result,detail}' #- '{result,reviewUrl}'
      WHERE workspace_id = $1 AND key = 'test-sixth'`,
    [workspaceId],
  );
  const historical = await data<Answer>(
    await amend({ ...body, includeResult: true }, "test-sixth", service.credential),
  );
  expect(historical.result).toMatchObject({
    versionId: waiting.candidate.id,
    rule: null,
    limit: null,
    reviewUrl: waiting.result?.reviewUrl,
  });
});
