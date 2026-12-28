import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  loadMigrations,
  migrateDatabase,
  resolveTestDatabaseUrl,
} from "../../src/index.js";

const ruleMigration = "0064_regional_publishing_rule.sql";
const scopeMigration = "0065_control_policy_scope.sql";
const reviewsMigration = "0066_regional_outdated_reviews.sql";
const noticesMigration = "0067_regional_review_notices.sql";

const database = `skillplane_publishing_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}_test`;
let admin: Pool;
let pool: Pool;
let url: string;

beforeAll(async () => {
  const testUrl = new URL(await resolveTestDatabaseUrl());
  testUrl.pathname = "/postgres";
  admin = new Pool({ connectionString: testUrl.toString(), max: 1 });
  await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  testUrl.pathname = `/${database}`;
  url = testUrl.toString();
  await migrateDatabase(url, { role: "combined" });
  pool = new Pool({ connectionString: url, max: 1 });
}, 120_000);

afterAll(async () => {
  await pool?.end();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.end();
  }
});

async function ledgerHas(migration: string): Promise<boolean> {
  const result = await pool.query(
    "SELECT id FROM skillplane_schema_migrations WHERE id = $1",
    [migration],
  );
  return result.rowCount === 1;
}

async function rollback(migration: string): Promise<string[]> {
  const sql = await readFile(
    new URL(`../../migrations/rollback/${migration}`, import.meta.url),
    "utf8",
  );
  const client = await pool.connect();
  const messages: string[] = [];
  const notice = (message: { readonly message?: string | undefined }) => {
    if (message.message) messages.push(message.message);
  };
  client.on("notice", notice);
  try {
    await client.query(sql);
    return messages;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.off("notice", notice);
    client.release();
  }
}

async function expectFences(tables: string[]): Promise<void> {
  const { rows } = await pool.query<{ table_name: string; tgname: string }>(
    `SELECT tgrelid::regclass::text AS table_name, tgname FROM pg_trigger
      WHERE NOT tgisinternal AND tgrelid::regclass::text = ANY($1::text[])
      ORDER BY table_name, tgname`,
    [tables],
  );
  expect(rows).toEqual(
    tables.toSorted().flatMap((table_name) => [
      { table_name, tgname: `fence_legacy_workspace_write_${table_name}` },
      { table_name, tgname: `${table_name}_migration_fence` },
    ]),
  );
}

it("round-trips publishing rules and enforces their constraints", async () => {
  await rollback(reviewsMigration);
  await rollback(ruleMigration);
  expect(await ledgerHas(ruleMigration)).toBe(false);
  const { applied } = await migrateDatabase(url, { role: "combined" });
  expect(applied).toEqual([ruleMigration, reviewsMigration]);
  await expectFences(["workspace_publishing_rules"]);

  const insert = (
    ids: string[],
    bump: string,
    dailyLimit: number | null,
    policy: string,
  ) =>
    pool.query(
      `INSERT INTO workspace_publishing_rules
         (workspace_id, credential_ids, max_bump, daily_limit, new_skill_policy, updated_at, updated_by)
       VALUES ('test-rule-workspace', $1, $2, $3, $4, now(), 'test-user')`,
      [ids, bump, dailyLimit, policy],
    );
  const credentials = ["test-key"];
  for (const ids of [[], Array.from({ length: 51 }, (_, i) => `test-key-${i}`)]) {
    await expect(insert(ids, "patch", null, "{}")).rejects.toMatchObject({
      constraint: "workspace_publishing_rules_credentials_check",
    });
  }
  await expect(insert(credentials, "large", null, "{}")).rejects.toMatchObject({
    constraint: "workspace_publishing_rules_max_bump_check",
  });
  for (const limit of [0, 10_001]) {
    await expect(insert(credentials, "patch", limit, "{}")).rejects.toMatchObject({
      constraint: "workspace_publishing_rules_daily_limit_check",
    });
  }
  for (const policy of ["[]", "null"]) {
    await expect(insert(credentials, "patch", null, policy)).rejects.toMatchObject({
      constraint: "workspace_publishing_rules_new_skill_policy_check",
    });
  }
  await insert(credentials, "patch", null, '{"mode":"review_required"}');
  await expect(insert(credentials, "major", 10_000, "{}")).rejects.toMatchObject({
    constraint: "workspace_publishing_rules_pkey",
  });
  await expect(rollback(ruleMigration)).rejects.toThrow(
    "publishing rules or review decision details exist",
  );
  expect(await ledgerHas(ruleMigration)).toBe(true);
  await pool.query("DELETE FROM workspace_publishing_rules");
});

it("round-trips the key scope and refuses rollback for active or revoked holders", async () => {
  const insertKey = (scope: string) =>
    pool.query(
      `INSERT INTO service_principals (id, workspace_id, name, scopes)
       VALUES ('test-key', 'test-scope-workspace', 'Test key', ARRAY[$1]::text[])`,
      [scope],
    );
  await pool.query(
    `INSERT INTO workspaces (id, workspace_id, slug, name)
     VALUES ('test-scope-workspace', 'test-scope-workspace', 'test-scope-workspace', 'Test workspace')`,
  );
  await insertKey("skills:policy");
  await expect(rollback(scopeMigration)).rejects.toThrow("still holds skills:policy");
  await pool.query(
    "UPDATE service_principals SET revoked_at = now() WHERE id = 'test-key'",
  );
  await expect(rollback(scopeMigration)).rejects.toThrow("still holds skills:policy");
  expect(await ledgerHas(scopeMigration)).toBe(true);
  await pool.query("DELETE FROM service_principals WHERE id = 'test-key'");
  await rollback(scopeMigration);
  expect(await ledgerHas(scopeMigration)).toBe(false);
  await expect(insertKey("skills:policy")).rejects.toMatchObject({
    constraint: "service_principals_scopes_allowed",
  });
  expect((await migrateDatabase(url, { role: "combined" })).applied).toEqual([
    scopeMigration,
  ]);
  await insertKey("skills:policy");
});

it("round-trips notice settings and deliveries with their checks and fences", async () => {
  await rollback(noticesMigration);
  expect(await ledgerHas(noticesMigration)).toBe(false);
  expect((await migrateDatabase(url, { role: "combined" })).applied).toEqual([
    noticesMigration,
  ]);
  await expectFences(["workspace_review_notices", "review_notice_deliveries"]);

  const insertNotice = (recipients: string, members: string[], active: boolean) =>
    pool.query(
      `INSERT INTO workspace_review_notices
         (workspace_id, recipients, member_ids, active_since, updated_at, updated_by)
       VALUES ('test-notice-workspace', $1, $2, CASE WHEN $3 THEN now() END, now(), 'test-user')`,
      [recipients, members, active],
    );
  await expect(insertNotice("everyone", [], false)).rejects.toMatchObject({
    constraint: "workspace_review_notices_recipients_check",
  });
  for (const [recipients, members] of [
    ["members", []],
    ["members", Array.from({ length: 51 }, (_, i) => `test-member-${i}`)],
    ["owners_and_admins", ["test-member"]],
    ["nobody", ["test-member"]],
  ] as const) {
    await expect(insertNotice(recipients, [...members], false)).rejects.toMatchObject({
      constraint: "workspace_review_notices_members_check",
    });
  }
  await expect(insertNotice("nobody", [], true)).rejects.toMatchObject({
    constraint: "workspace_review_notices_active_since_check",
  });
  await insertNotice("members", ["test-member"], true);
  await expect(insertNotice("nobody", [], false)).rejects.toMatchObject({
    constraint: "workspace_review_notices_pkey",
  });
  const result = await pool.query<{ member_ids: string[] }>(
    `INSERT INTO workspace_review_notices
         (workspace_id, recipients, updated_at, updated_by)
     VALUES ('test-default-workspace', 'nobody', now(), 'test-user') RETURNING member_ids`,
  );
  expect(result.rows).toEqual([{ member_ids: [] }]);

  const insertDelivery = (id: string, state: string) =>
    pool.query(
      `INSERT INTO review_notice_deliveries (review_id, workspace_id, batch_id, state, created_at)
       VALUES ($1, 'test-notice-workspace', 'test-batch', $2, now())`,
      [id, state],
    );
  await expect(insertDelivery("test-review", "error")).rejects.toMatchObject({
    constraint: "review_notice_deliveries_state_check",
  });
  for (const state of ["queued", "claimed", "sent", "skipped"]) {
    await insertDelivery(`test-review-${state}`, state);
  }
  await expect(insertDelivery("test-review-queued", "sent")).rejects.toMatchObject({
    constraint: "review_notice_deliveries_pkey",
  });
  const index = await pool.query<{ indexdef: string }>(
    "SELECT indexdef FROM pg_indexes WHERE indexname = 'review_notice_deliveries_workspace_batch_idx'",
  );
  expect(index.rows[0]?.indexdef).toContain("(workspace_id, batch_id)");
  await expect(rollback(noticesMigration)).rejects.toThrow(
    "review notice settings or deliveries exist",
  );
  expect(await ledgerHas(noticesMigration)).toBe(true);
});

interface ReviewFixture {
  name: string;
  base?: "current" | "none" | "unpublished" | "newer";
  publishedByOtherPath?: boolean;
  decided?: boolean;
  archived?: boolean;
  noHead?: boolean;
  epoch?: number;
  fenced?: boolean;
  detail?: Record<string, unknown>;
  reason?: string;
}

async function seedReview(fixture: ReviewFixture): Promise<void> {
  const { name } = fixture;
  const workspaceId = `test-workspace-${name}`;
  const skillId = `test-skill-${name}`;
  const oldest = `${skillId}-old`;
  const head = `${skillId}-head`;
  const candidate = `${skillId}-candidate`;
  const basePublished = fixture.base !== "unpublished";
  await pool.query(
    `INSERT INTO skills (id, workspace_id, slug, name, archived_at)
     VALUES ($1, $2, $3, $3, CASE WHEN $4 THEN now() END)`,
    [skillId, workspaceId, name, fixture.archived ?? false],
  );
  const version = (
    id: string,
    revision: number,
    base: string | null,
    status: string,
    semantic: string | null,
    published: string | null,
  ) =>
    pool.query(
      `INSERT INTO skill_versions (id, workspace_id, skill_id, revision, base_version_id,
         status, semantic_version, published_at, source, content_digest, r2_object_key,
         bundle_byte_size, manifest, created_by_actor_type, created_by_actor_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'import', $9, $10, 1, '{}', 'system', 'test-user')`,
      [
        id,
        workspaceId,
        skillId,
        revision,
        base,
        status,
        semantic,
        published,
        `sha256:${"0".repeat(64)}`,
        `workspaces/${workspaceId}/skills/${skillId}/bundles/sha256/${"0".repeat(64)}.zip`,
      ],
    );
  if (fixture.base !== "none") {
    await version(
      oldest,
      1,
      null,
      basePublished ? "published" : "draft",
      basePublished ? "1.0.0" : null,
      basePublished
        ? fixture.base === "newer"
          ? "2026-12-28T00:00:00Z"
          : "2026-12-01T00:00:00Z"
        : null,
    );
    await version(head, 2, oldest, "published", "1.5.0", "2026-12-15T00:00:00Z");
  }
  await version(
    candidate,
    fixture.base === "none" ? 1 : 3,
    fixture.base === "none" ? null : fixture.base === "current" ? head : oldest,
    fixture.publishedByOtherPath ? "published" : "pending_review",
    fixture.publishedByOtherPath ? "1.6.0" : null,
    fixture.publishedByOtherPath ? "2026-12-20T00:00:00Z" : null,
  );
  if (!fixture.noHead && fixture.base !== "none") {
    await pool.query(
      "UPDATE skills SET current_published_version_id = $2 WHERE id = $1",
      [skillId, fixture.publishedByOtherPath ? candidate : head],
    );
  }
  await pool.query(
    `INSERT INTO amendment_reviews (id, workspace_id, skill_id, proposed_version_id, status,
         decision_reason, decision_detail, requested_by_actor_type, requested_by_actor_id,
         reviewed_at, reviewed_by_actor_type, reviewed_by_actor_id, updated_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN 'rejected' ELSE 'pending' END,
         $6, $7, 'system', 'test-user', CASE WHEN $5 THEN now() END,
         CASE WHEN $5 THEN 'system' END, CASE WHEN $5 THEN 'test-reviewer' END,
         '2026-12-22 01:02:03.123456+00')`,
    [
      `test-review-${name}`,
      workspaceId,
      skillId,
      candidate,
      fixture.decided ?? false,
      fixture.reason ?? null,
      fixture.detail ?? null,
    ],
  );
  if (fixture.epoch || fixture.fenced) {
    await pool.query(
      `UPDATE regional_workspace_migration_fences SET source_epoch = $2, active_epoch = $3
        WHERE workspace_id = $1`,
      [workspaceId, fixture.fenced ? 3 : 0, fixture.epoch ?? 1],
    );
  }
}

async function snapshot() {
  const { rows } = await pool.query<{
    id: string;
    review: Record<string, unknown>;
    version: Record<string, unknown>;
    skill: Record<string, unknown>;
  }>(
    `SELECT review.id, to_jsonb(review) AS review, to_jsonb(version) AS version,
            to_jsonb(skill) AS skill
       FROM amendment_reviews review
       JOIN skills skill ON skill.id = review.skill_id
       JOIN skill_versions version ON version.id = review.proposed_version_id
      ORDER BY review.id`,
  );
  return new Map(rows.map(({ id, ...row }) => [id, row]));
}

async function publishedVersions() {
  const { rows } = await pool.query(
    `SELECT to_jsonb(version) AS version FROM skill_versions version
      WHERE status = 'published' OR published_at IS NOT NULL ORDER BY id`,
  );
  return rows;
}

it("marks only proven outdated reviews, preserves skills, and restores only unchanged marks", async () => {
  await rollback(reviewsMigration);
  const changed = "test-review-changed";
  const versionChanged = "test-review-version-changed";
  const outdated = [
    { name: "outdated" },
    { name: "empty-detail", detail: {} },
    { name: "changed", epoch: 4 },
    { name: "version-changed" },
    {
      name: "moved",
      epoch: 7,
      reason: "test-original-reason",
      detail: { earlier: true },
    },
    { name: "archived-outdated", archived: true },
  ];
  const pending: ReviewFixture[] = [
    { name: "current", base: "current" },
    { name: "no-base", base: "none" },
    { name: "other-path", publishedByOtherPath: true },
    { name: "decided", decided: true },
    { name: "archived-current", archived: true, base: "current" },
    { name: "no-head", noHead: true },
    { name: "unpublished-base", base: "unpublished" },
    { name: "newer-base", base: "newer" },
    { name: "fenced-source", fenced: true },
  ];
  for (const fixture of [...outdated, ...pending]) await seedReview(fixture);
  await expect(
    pool.query(
      "UPDATE amendment_reviews SET decision_detail = '[]' WHERE id = 'test-review-current'",
    ),
  ).rejects.toMatchObject({ constraint: "amendment_reviews_decision_detail_object" });

  const before = await snapshot();
  const published = await publishedVersions();
  const migration = (await loadMigrations()).find(({ id }) => id === reviewsMigration);
  if (!migration) throw new Error("Missing outdated reviews migration");
  const client = await pool.connect();
  const messages: string[] = [];
  const notice = (message: { readonly message?: string | undefined }) => {
    if (message.message) messages.push(message.message);
  };
  client.on("notice", notice);
  try {
    await client.query(`BEGIN;
      SET LOCAL lock_timeout = '7s';
      SET LOCAL statement_timeout = '55s';
      SET LOCAL TimeZone = 'America/New_York';
      SET LOCAL skillplane.workspace_routing_epoch = '19';`);
    await client.query(migration.sql);
    const settings = await client.query(`
      SELECT current_setting('lock_timeout') AS lock_timeout,
             current_setting('statement_timeout') AS statement_timeout,
             current_setting('TimeZone') AS timezone,
             current_setting('skillplane.workspace_routing_epoch') AS epoch`);
    expect(settings.rows).toEqual([
      {
        lock_timeout: "7s",
        statement_timeout: "55s",
        timezone: "America/New_York",
        epoch: "19",
      },
    ]);
    await client.query(
      "INSERT INTO skillplane_schema_migrations (id, sha256, execution_ms) VALUES ($1, $2, 0)",
      [migration.id, migration.sha256],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.off("notice", notice);
    client.release();
  }

  expect(messages).toContain(`0066 marked ${outdated.length} outdated reviews`);
  const marked = await snapshot();
  expect(await publishedVersions()).toEqual(published);
  for (const { name } of pending) {
    expect(marked.get(`test-review-${name}`)).toEqual(
      before.get(`test-review-${name}`),
    );
  }
  for (const { name } of outdated) {
    const id = `test-review-${name}`;
    expect(marked.get(id)).toMatchObject({
      skill: before.get(id)?.skill,
      review: {
        status: "superseded",
        reviewed_by_actor_type: "system",
        reviewed_by_actor_id: "migration:0066",
        decision_reason: `Superseded by version 1.5.0 (test-skill-${name}-head)`,
        decision_detail: {
          outdatedBy0066: { updatedAt: expect.stringContaining(".123456") },
        },
      },
      version: { status: "rejected", published_at: null, semantic_version: null },
    });
  }
  await pool.query(
    `BEGIN;
     SET LOCAL skillplane.workspace_routing_epoch = '4';
     UPDATE amendment_reviews SET decision_reason = 'test-new-decision'
      WHERE id = 'test-review-changed';
     UPDATE skill_versions SET change_summary = 'test-new-summary'
      WHERE id = 'test-skill-version-changed-candidate';
     COMMIT;`,
  );
  const edited = await snapshot();
  expect(await rollback(reviewsMigration)).toContain(
    "0066 restored 4 outdated reviews, skipped 2",
  );
  expect(await ledgerHas(reviewsMigration)).toBe(false);
  const restored = new Map(before);
  for (const id of [changed, versionChanged]) {
    const row = edited.get(id);
    if (!row) throw new Error(`missing ${id}`);
    restored.set(id, row);
  }
  expect(await snapshot()).toEqual(restored);
  expect(await publishedVersions()).toEqual(published);

  expect((await migrateDatabase(url, { role: "combined" })).applied).toEqual([
    reviewsMigration,
  ]);
  const reapplied = await snapshot();
  expect(await publishedVersions()).toEqual(published);
  for (const { name } of outdated) {
    expect(reapplied.get(`test-review-${name}`)?.review.status).toBe("superseded");
  }
  for (const { name } of pending) {
    expect(reapplied.get(`test-review-${name}`)).toEqual(
      before.get(`test-review-${name}`),
    );
  }
  expect(reapplied.get(changed)).toEqual(edited.get(changed));
  expect(reapplied.get(versionChanged)).toEqual(edited.get(versionChanged));
});
