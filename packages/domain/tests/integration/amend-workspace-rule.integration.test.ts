import { Pool } from "pg";
import { R2BundleRepository } from "@skillplane/storage";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrateDatabase, resolveTestDatabaseUrl } from "../../../db/src/index.js";
import {
  createSkillBundleFixture,
  purgeTenantFixture,
  seedTenantFixture,
  TestObjectStorage,
  type TenantFixture,
} from "../../../testing/src/index.js";
import { AmendmentService } from "../../src/amendments.js";
import {
  countRuleAutoPublications,
  countSkillAutoPublications,
  type TrustedAutoPublishRule,
} from "../../src/amendment-policy.js";
import type { ServicePrincipal, UserPrincipal } from "../../src/principal.js";
import { SkillService } from "../../src/skills.js";
import { lockWorkspacePublishingRule } from "../../src/workspace-publishing-rule.js";

const suffix = `test-workspace-rule-${crypto.randomUUID().slice(0, 8)}`;
let databaseUrl: string;
let pool: Pool;
let tenant: TenantFixture;
let owner: UserPrincipal;
let services: { skills: SkillService; amend: AmendmentService };

beforeAll(async () => {
  databaseUrl = await resolveTestDatabaseUrl();
  await migrateDatabase(databaseUrl);
  tenant = await seedTenantFixture(databaseUrl, suffix);
  pool = new Pool({
    connectionString: databaseUrl,
    options: "-c timezone=Pacific/Honolulu",
  });
  owner = {
    kind: "user",
    actorId: tenant.userId,
    userId: tenant.userId,
    sessionId: "test-session",
    workspaceId: tenant.workspaceId,
    role: "owner",
  };
  const storage = new R2BundleRepository(new TestObjectStorage());
  const skills = new SkillService(pool, storage);
  services = { skills, amend: new AmendmentService(pool, storage, skills.idempotency) };
});

afterAll(async () => {
  await pool?.end();
  if (tenant) await purgeTenantFixture(databaseUrl, suffix);
});

function sender(credentialId: string): ServicePrincipal {
  return {
    kind: "service",
    actorId: credentialId,
    servicePrincipalId: credentialId,
    workspaceId: tenant.workspaceId,
    delegatedUserId: tenant.userId,
    role: "editor",
    scopes: ["skills:amend"],
  };
}

function rule(
  credentialId: string,
  dailyLimit: number | null,
  maxBump: TrustedAutoPublishRule["maxBump"] = "major",
): TrustedAutoPublishRule {
  return {
    credentialId,
    requiredScopes: ["skills:amend"],
    maxBump,
    dailyLimit,
    allowedContextIds: [],
  };
}

async function skill(slug: string, rules: readonly TrustedAutoPublishRule[]) {
  const archiveBytes = await createSkillBundleFixture({
    name: slug,
    slug,
    description: "A test skill for workspace rule accounting.",
    tags: [],
    skillMarkdown: "# Test skill\n\nStart with the recorded source.\n",
  });
  const created = await services.skills.create({
    workspaceId: tenant.workspaceId,
    principal: owner,
    archiveBytes,
    visibility: "workspace",
    requestId: `test-create-${slug}`,
    idempotencyKey: `test-create-${slug}`,
  });
  await pool.query("UPDATE skills SET amendment_policy = $2 WHERE id = $1", [
    created.skill.id,
    { mode: "trusted_auto_publish", rules },
  ]);
  return created;
}

async function setWorkspaceRule(
  credentialIds: string[],
  dailyLimit: number,
  maxBump = "patch",
) {
  await pool.query(
    `INSERT INTO workspace_publishing_rules
       (workspace_id, credential_ids, max_bump, daily_limit, new_skill_policy, updated_at, updated_by)
     VALUES ($1, $2, $3, $4, '{"mode":"review_required"}', now(), $5)
     ON CONFLICT (workspace_id) DO UPDATE
       SET max_bump = EXCLUDED.max_bump, daily_limit = EXCLUDED.daily_limit,
           credential_ids = EXCLUDED.credential_ids, updated_at = clock_timestamp()`,
    [tenant.workspaceId, credentialIds, maxBump, dailyLimit, tenant.userId],
  );
}

function amend(
  skillId: string,
  baseVersionId: string,
  principal: ServicePrincipal,
  key: string,
  proposedBump = "patch",
) {
  return services.amend.amend({
    skillId,
    principal,
    baseVersionId,
    proposedBump,
    idempotencyKey: key,
    requestId: key,
    changes: [
      {
        operation: "add",
        path: `references/${key}.md`,
        content: "Test policy evidence.",
      },
    ],
    learning: {
      summary: "Test publication counters",
      observation: "Automatic publications count against both rules.",
      rationale: "Exercise the applicable limit.",
      confidence: "high",
      evidenceUnavailableReason: "Synthetic test evidence",
      validationNotRunReason: "Database integration test",
    },
    caller: {
      agent: "test-agent",
      model: "test-model",
      client: "test-client",
      runId: "test-run",
    },
  });
}

it("counts all automatic rules and positions against a workspace cap and applies changes on the next amend", async () => {
  const firstKey = "test-first-key";
  const secondKey = "test-second-key";
  const { skill: created, version } = await skill("test-workspace-cap", [
    rule(firstKey, 20),
    rule(secondKey, 20),
  ]);
  const first = await amend(
    created.id,
    version.id,
    sender(firstKey),
    "test-before-frame",
  );
  expect(first.policyDecision).toEqual({
    outcome: "auto_publish",
    reason: "trusted_rule_matched",
    matchedRule: 0,
  });
  expect(first.detail?.limit).toMatchObject({ scope: "skill", used: 1, allowed: 20 });

  await setWorkspaceRule([firstKey, secondKey], 4, "minor");
  const major = await amend(
    created.id,
    first.candidate.id,
    sender(secondKey),
    "test-major",
    "major",
  );
  expect(major.policyDecision).toEqual({
    outcome: "review_required",
    reason: "bump_exceeds_limit",
    matchedRule: null,
  });
  expect(major.detail).toEqual({
    rule: { source: "workspace", index: null },
    maxBump: "minor",
    limit: null,
  });

  const second = await amend(
    created.id,
    first.candidate.id,
    sender(secondKey),
    "test-second-rule",
  );
  expect(second.policyDecision.matchedRule).toBe(1);
  expect(second.detail?.limit).toMatchObject({
    scope: "workspace",
    used: 2,
    allowed: 4,
  });
  await pool.query("UPDATE skills SET amendment_policy = $2 WHERE id = $1", [
    created.id,
    { mode: "trusted_auto_publish", rules: [rule(secondKey, 1), rule(firstKey, 20)] },
  ]);
  await setWorkspaceRule([firstKey, secondKey], 2);
  const both = await amend(
    created.id,
    second.candidate.id,
    sender(secondKey),
    "test-moved-rule",
  );
  const workspace = await amend(
    created.id,
    second.candidate.id,
    sender(firstKey),
    "test-lowered-frame",
  );
  expect(both.policyDecision.reason).toBe("daily_limit_reached");
  expect(both.detail).toMatchObject({
    rule: { source: "skill", index: 0 },
    limit: { scope: "skill", used: 1, allowed: 1 },
  });
  expect(workspace.detail).toMatchObject({
    rule: { source: "workspace", index: null },
    limit: { scope: "workspace", used: 2, allowed: 2 },
  });
  const stored = await pool.query<{ published_at: Date }>(
    "SELECT published_at FROM skill_versions WHERE id = $1",
    [second.candidate.id],
  );
  expect(stored.rows[0]?.published_at.toISOString()).toBe(second.candidate.publishedAt);
});

it("counts a UTC day in a non-UTC database and charges moved positions only to their sender", async () => {
  const firstKey = "test-utc-first";
  const secondKey = "test-utc-second";
  const rules = [rule(secondKey, 10), rule(firstKey, 10), rule(firstKey, 10)];
  const { skill: created, version } = await skill("test-utc-cap", rules);
  const rows = [
    [
      "test-before-utc-day",
      0,
      firstKey,
      "2026-06-14T23:59:59Z",
      "agent_amendment",
      "auto_publish",
    ],
    [
      "test-at-utc-day",
      0,
      firstKey,
      "2026-06-15T00:00:00Z",
      "agent_amendment",
      "auto_publish",
    ],
    [
      "test-later-same-position",
      1,
      firstKey,
      "2026-06-15T01:00:00Z",
      "agent_amendment",
      "auto_publish",
    ],
    [
      "test-human-approval",
      0,
      secondKey,
      "2026-06-15T02:00:00Z",
      "agent_amendment",
      "review_required",
    ],
    [
      "test-next-utc-day",
      0,
      secondKey,
      "2026-06-16T00:00:00Z",
      "agent_amendment",
      "auto_publish",
    ],
    [
      "test-other-source",
      0,
      secondKey,
      "2026-06-15T02:00:00Z",
      "human",
      "auto_publish",
    ],
  ];
  for (const [
    index,
    [id, position, credential, timestamp, source, outcome],
  ] of rows.entries()) {
    await pool.query(
      `INSERT INTO skill_versions
         (id, workspace_id, skill_id, revision, semantic_version, status, base_version_id,
          source, content_digest, r2_object_key, bundle_byte_size, manifest, learning_metadata,
          change_summary, created_by_actor_type, created_by_actor_id, created_by_agent,
          created_by_model, published_at, policy_decision)
       SELECT $2, workspace_id, skill_id, $3, $4, 'published', id,
              $5, content_digest, r2_object_key, bundle_byte_size, manifest, learning_metadata,
              'Test historical publication', 'service_principal', $6, 'test-agent',
              'test-model', $7,
              jsonb_build_object('outcome', $8::text, 'matchedRule', $9::integer)
         FROM skill_versions WHERE id = $1`,
      [
        version.id,
        `skill-version:${suffix}-${id}`,
        index + 2,
        `1.0.${index + 1}`,
        source,
        credential,
        timestamp,
        outcome,
        position,
      ],
    );
  }
  const client = await pool.connect();
  try {
    expect(
      (await client.query<{ TimeZone: string }>("SHOW TimeZone")).rows[0]?.TimeZone,
    ).toBe("Pacific/Honolulu");
    const now = new Date("2026-06-15T02:30:00Z");
    expect(
      await countSkillAutoPublications(client, tenant.workspaceId, created.id, now),
    ).toBe(2);
    expect(
      await countRuleAutoPublications(client, tenant.workspaceId, created.id, {
        now,
        rules,
      }),
    ).toEqual(
      new Map([
        [1, 2],
        [2, 1],
      ]),
    );
    expect(
      await countRuleAutoPublications(client, tenant.workspaceId, created.id, { now }),
    ).toEqual(
      new Map([
        [0, 1],
        [1, 1],
      ]),
    );
  } finally {
    client.release();
  }
});

it("reads the committed workspace rule after waiting on its advisory lock", async () => {
  const credential = "test-lock-key";
  const { skill: created, version } = await skill("test-rule-lock", [
    rule(credential, 20),
  ]);
  await setWorkspaceRule([credential], 20, "major");
  const writer = await pool.connect();
  const key = `${suffix}-locked-amend`;
  let receipt: ReturnType<typeof amend> | undefined;
  try {
    await writer.query("BEGIN");
    await lockWorkspacePublishingRule(writer, tenant.workspaceId, "exclusive");
    await writer.query(
      "UPDATE workspace_publishing_rules SET max_bump = 'patch' WHERE workspace_id = $1",
      [tenant.workspaceId],
    );
    receipt = amend(created.id, version.id, sender(credential), key, "minor");
    const observed = await waitForWorkspaceLock(key);
    expect(observed).toBe(true);
    await writer.query("COMMIT");
    expect((await receipt).detail).toEqual({
      rule: { source: "workspace", index: null },
      maxBump: "patch",
      limit: null,
    });
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await receipt?.catch(() => undefined);
  }
});

async function waitForWorkspaceLock(key: string): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const blocked = await pool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE application_name = $1 AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
      [`skillplane request=${key}`],
    );
    if (blocked.rowCount) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}
