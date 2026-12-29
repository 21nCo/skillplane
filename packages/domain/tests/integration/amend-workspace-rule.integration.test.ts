import { Pool, type PoolClient } from "pg";
import { R2BundleRepository } from "@skillplane/storage";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  AmendmentPolicyService,
  countRuleAutoPublications,
  countSkillAutoPublications,
  type TrustedAutoPublishRule,
} from "../../src/amendment-policy.js";
import { IdempotencyStore } from "../../src/idempotency.js";
import type { ServicePrincipal, UserPrincipal } from "../../src/principal.js";
import { SkillService } from "../../src/skills.js";
import {
  WorkspacePublishingRuleService,
  lockWorkspacePublishingRule,
} from "../../src/workspace-publishing-rule.js";

const suffix = `test-workspace-rule-${crypto.randomUUID().slice(0, 8)}`;
let databaseUrl: string;
let pool: Pool;
let tenant: TenantFixture;
let owner: UserPrincipal;
let storage: R2BundleRepository;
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
  storage = new R2BundleRepository(new TestObjectStorage());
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

async function create(slug: string) {
  const archiveBytes = await createSkillBundleFixture({
    name: slug,
    slug,
    description: "A test skill for workspace rule accounting.",
    tags: [],
    skillMarkdown: "# Test skill\n\nStart with the recorded source.\n",
  });
  return services.skills.create({
    workspaceId: tenant.workspaceId,
    principal: owner,
    archiveBytes,
    visibility: "workspace",
    requestId: `test-create-${slug}`,
    idempotencyKey: `test-create-${slug}`,
  });
}

async function skill(slug: string, rules: readonly TrustedAutoPublishRule[]) {
  const created = await create(slug);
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
    await holdAdvisoryLock(writer);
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

const holdAdvisoryLock = (client: PoolClient) =>
  client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `publishing-rule:${tenant.workspaceId}`,
  ]);

/** Saves or removes the rule while the other side has begun already and waits behind it for the lock. */
async function saveWhile<T>(
  key: string,
  expectedUpdatedAt: string | null,
  next: unknown,
  other: () => Promise<T>,
): Promise<T> {
  const first = await pool.connect();
  let saving: Promise<unknown> | undefined;
  let pending: Promise<T> | undefined;
  try {
    await first.query("BEGIN");
    await holdAdvisoryLock(first);
    saving = new WorkspacePublishingRuleService(pool, new IdempotencyStore(pool)).put({
      principal: owner,
      rule: next,
      expectedUpdatedAt,
      idempotencyKey: `${key}-rule`,
      requestId: `${key}-rule`,
    });
    expect(await waitForWorkspaceLock(`${key}-rule`)).toBe(true);
    pending = other();
    expect(await waitForWorkspaceLock(key)).toBe(true);
    await first.query("COMMIT");
    await saving;
    return await pending;
  } finally {
    await first.query("ROLLBACK");
    first.release();
    await Promise.allSettled([saving, pending]);
  }
}

const fenceOf = async () =>
  (
    await pool.query(
      `SELECT source_epoch, active_epoch, fenced_at
         FROM regional_workspace_migration_fences WHERE workspace_id = $1`,
      [tenant.workspaceId],
    )
  ).rows;

async function activeKey(credentialId: string) {
  await pool.query(
    `INSERT INTO service_principals
       (id, workspace_id, name, role, scopes, created_by_user_id)
     VALUES ($1, $2, $1, 'editor', '{skills:amend,skills:policy}', $3)`,
    [credentialId, tenant.workspaceId, tenant.userId],
  );
}

describe("the daily count of a rule once the workspace rule is gone", () => {
  const keyA = `${suffix}-count-a`;
  const keyB = `${suffix}-count-b`;
  const dropWorkspaceRule = () =>
    pool.query("DELETE FROM workspace_publishing_rules WHERE workspace_id = $1", [
      tenant.workspaceId,
    ]);
  beforeEach(dropWorkspaceRule);

  it("stays with its key after another key removed the rule in front of it", async () => {
    const { skill: created, version } = await skill("test-count-follows-key", [
      rule(keyA, 1),
      rule(keyB, 1),
    ]);
    await setWorkspaceRule([keyA, keyB], 5);
    const first = await amend(
      created.id,
      version.id,
      sender(keyB),
      `${suffix}-count-first`,
    );
    expect(first.policyDecision.matchedRule).toBe(1);
    await pool.query("UPDATE skills SET amendment_policy = $2 WHERE id = $1", [
      created.id,
      { mode: "trusted_auto_publish", rules: [rule(keyB, 1)] },
    ]);
    await dropWorkspaceRule();
    const second = await amend(
      created.id,
      first.candidate.id,
      sender(keyB),
      `${suffix}-count-second`,
    );
    expect(second.policyDecision.reason).toBe("daily_limit_reached");
    expect(second.detail?.limit).toMatchObject({ scope: "skill", used: 1, allowed: 1 });
  });

  it("gives every rule its own number while no rule moves", async () => {
    const { skill: created, version } = await skill("test-count-unmoved", [
      rule(keyA, 1, "patch"),
      rule(keyB, 1),
      rule(keyA, 1, "minor"),
    ]);
    const seen: (number | string)[] = [];
    let base = version.id;
    for (const [index, key] of [keyA, keyB, keyA, keyA, keyB].entries()) {
      const { policyDecision, candidate } = await amend(
        created.id,
        base,
        sender(key),
        `${suffix}-count-unmoved-${String(index)}`,
      );
      seen.push(policyDecision.matchedRule ?? policyDecision.reason);
      if (policyDecision.matchedRule !== null) base = candidate.id;
    }
    expect(seen).toEqual([0, 1, 2, "daily_limit_reached", "daily_limit_reached"]);
  });
});

describe("a rule that is saved while something else has already begun", () => {
  beforeEach(async () => {
    await pool.query("DELETE FROM workspace_publishing_rules WHERE workspace_id = $1", [
      tenant.workspaceId,
    ]);
  });
  const frame = (credentialId: string) => ({
    credentialIds: [credentialId],
    maxBump: "patch",
    dailyLimit: 5,
    newSkillPolicy: { mode: "review_required" },
  });

  it("judges an agent's change by the first rule, and by the skill's own again once it is removed", async () => {
    const credential = `${suffix}-first-amend`;
    await activeKey(credential);
    const { skill: created, version } = await skill("test-first-rule-amend", [
      rule(credential, null),
    ]);
    const before = await fenceOf();
    const first = await saveWhile(`${suffix}-first`, null, frame(credential), () =>
      amend(created.id, version.id, sender(credential), `${suffix}-first`, "minor"),
    );
    expect(first.policyDecision).toMatchObject({
      outcome: "review_required",
      reason: "bump_exceeds_limit",
    });
    expect(first.detail?.rule).toEqual({ source: "workspace", index: null });
    const stored = await new WorkspacePublishingRuleService(
      pool,
      new IdempotencyStore(pool),
    ).get({ principal: owner });
    const second = await saveWhile(
      `${suffix}-removed`,
      stored?.updatedAt ?? null,
      null,
      () =>
        amend(created.id, version.id, sender(credential), `${suffix}-removed`, "minor"),
    );
    expect(second.autoPublished).toBe(true);
    expect(second.detail?.rule).toEqual({ source: "skill", index: 0 });
    expect(await fenceOf()).toEqual(before);
  });

  it("gives a new skill the starting policy of the first rule", async () => {
    const credential = `${suffix}-first-create`;
    await activeKey(credential);
    const newSkillPolicy = {
      mode: "trusted_auto_publish",
      rules: [rule(credential, 3, "patch")],
    };
    const key = "test-create-test-first-rule-create";
    const created = await saveWhile(
      key,
      null,
      { ...frame(credential), newSkillPolicy },
      () => create("test-first-rule-create"),
    );
    const { rows } = await pool.query(
      "SELECT amendment_policy FROM skills WHERE id = $1",
      [created.skill.id],
    );
    expect(rows[0]?.amendment_policy).toEqual(newSkillPolicy);
  });

  it("lets a key set its own rule inside the first rule and refuses it once that is removed", async () => {
    const credential = `${suffix}-first-policy`;
    await activeKey(credential);
    const { skill: created } = await skill("test-first-rule-policy", [
      rule("test-other-key", 1),
    ]);
    const policies = new AmendmentPolicyService(pool, new IdempotencyStore(pool));
    const change = (key: string) => () =>
      policies.update({
        skillId: created.id,
        principal: { ...sender(credential), scopes: ["skills:amend", "skills:policy"] },
        policy: {
          mode: "trusted_auto_publish",
          rules: [rule(credential, 2, "patch")],
        },
        idempotencyKey: key,
        requestId: key,
      });
    const first = `${suffix}-p1`;
    expect(
      (await saveWhile(first, null, frame(credential), change(first))).policy.mode,
    ).toBe("trusted_auto_publish");
    const stored = await new WorkspacePublishingRuleService(
      pool,
      new IdempotencyStore(pool),
    ).get({ principal: owner });
    const removed = `${suffix}-p2`;
    await expect(
      saveWhile(removed, stored?.updatedAt ?? null, null, change(removed)),
    ).rejects.toMatchObject({ code: "AMENDMENT_POLICY_DENIED" });
  });
});

it("lets changes to two skills pass each other", async () => {
  const credential = "test-parallel-key";
  await setWorkspaceRule([credential], 20);
  const { skill: created, version } = await skill("test-parallel", [
    rule(credential, 20),
  ]);
  const other = await pool.connect();
  try {
    await other.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await lockWorkspacePublishingRule(other, tenant.workspaceId, "share");
    const key = `${suffix}-parallel`;
    expect(
      (await amend(created.id, version.id, sender(credential), key)).autoPublished,
    ).toBe(true);
    await other.query("COMMIT");
  } finally {
    await other.query("ROLLBACK");
    other.release();
  }
});

it("publishes nothing and frees the request when every try meets a conflict", async () => {
  const credential = "test-exhausted-key";
  await setWorkspaceRule([credential], 20);
  const { skill: created, version } = await skill("test-exhausted", [
    rule(credential, 20),
  ]);
  const key = `${suffix}-exhausted`;
  let tries = 0;
  const conflicting = new Proxy(pool, {
    get(target, property, receiver) {
      if (property !== "connect") return Reflect.get(target, property, receiver);
      return async (...callback: Parameters<Pool["connect"]> | []) => {
        // Pool.query takes its client through a callback; only transactions get a conflict.
        if (callback.length) return target.connect(...callback);
        const client = await target.connect();
        const query = client.query.bind(client);
        const spy = vi.spyOn(client, "query").mockImplementation((async (
          ...options: Parameters<typeof query>
        ) => {
          if (/regional_workspace_migration_fences/u.test(String(options[0]))) {
            tries += 1;
            throw Object.assign(new Error("test conflict"), { code: "40001" });
          }
          return query(...options);
        }) as never);
        const release = client.release.bind(client);
        client.release = (error) => {
          spy.mockRestore();
          client.release = release;
          release(error);
        };
        return client;
      };
    },
  });
  const amending = new AmendmentService(
    conflicting,
    storage,
    new IdempotencyStore(pool),
  );
  const good = services.amend;
  services.amend = amending;
  try {
    await expect(
      amend(created.id, version.id, sender(credential), key),
    ).rejects.toMatchObject({ code: "40001" });
  } finally {
    services.amend = good;
  }
  expect(tries).toBe(6);
  const { rows } = await pool.query(
    "SELECT id FROM skill_versions WHERE skill_id = $1",
    [created.id],
  );
  expect(rows).toHaveLength(1);
  expect(
    (await amend(created.id, version.id, sender(credential), key)).autoPublished,
  ).toBe(true);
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
