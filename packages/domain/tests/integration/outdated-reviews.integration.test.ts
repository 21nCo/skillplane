import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveTestDatabaseUrl } from "../../../db/src/database-url.js";
import { loadMigrations, migrateDatabase } from "../../../db/src/migrate.js";
import {
  seedTenantFixture,
  type TenantFixture,
} from "../../../testing/src/fixtures.js";
import { runReviewNoticeJob } from "../../src/review-notice.js";
import { supersedeOutdatedReviews } from "../../src/reviews.js";

const database = `skillplane_outdated_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}_test`;
const early = "2026-12-01T00:00:00Z";
const late = "2026-12-15T00:00:00Z";
const cases = [
  { name: "higher", base: "1.9.0", head: "1.10.0", outdated: true },
  {
    name: "clocks-turned-round",
    base: "1.9.0",
    head: "1.10.0",
    baseAt: late,
    headAt: early,
    outdated: true,
  },
  { name: "higher-major", base: "9.9.9", head: "10.0.0", outdated: true },
  { name: "base-higher", base: "1.10.0", head: "1.9.0", outdated: false },
  { name: "base-suffix", base: "1.0.0-beta.1", head: "1.1.0", outdated: false },
  { name: "head-suffix", base: "1.0.0", head: "1.1.0-rc.1", outdated: false },
  { name: "head-build", base: "1.0.0", head: "1.1.0+test", outdated: false },
];
const expected = Object.fromEntries(
  cases.map(({ name, outdated }) => [name, outdated]).sort(),
);
let admin: Pool;
let pool: Pool;
let tenant: TenantFixture;

beforeAll(async () => {
  const url = new URL(await resolveTestDatabaseUrl());
  url.pathname = "/postgres";
  admin = new Pool({ connectionString: url.toString(), max: 1 });
  await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  url.pathname = `/${database}`;
  await migrateDatabase(url.toString());
  pool = new Pool({ connectionString: url.toString(), max: 3 });
  tenant = await seedTenantFixture(url.toString(), "test-outdated-owner");
  for (const entry of cases) {
    await pool.query(
      "INSERT INTO skills (id, workspace_id, slug, name) VALUES ($1, $2, $1, $1)",
      [entry.name, tenant.workspaceId],
    );
    const versions = [
      ["base", 1, null, "published", entry.base, entry.baseAt ?? early],
      ["head", 2, "base", "published", entry.head, entry.headAt ?? late],
      ["change", 3, "base", "pending_review", null, null],
    ] as const;
    for (const [id, revision, base, status, semantic, publishedAt] of versions) {
      await pool.query(
        `INSERT INTO skill_versions (id, workspace_id, skill_id, revision, base_version_id,
           status, semantic_version, published_at, source, content_digest, r2_object_key,
           bundle_byte_size, manifest, created_by_actor_type, created_by_actor_id)
         SELECT $1, workspace_id, $2, $3, $4, $5, $6, $7, 'import', content_digest,
                r2_object_key, bundle_byte_size, manifest, 'system', 'test-user'
           FROM skill_versions WHERE skill_id = $8 LIMIT 1`,
        [
          `${entry.name}-${id}`,
          entry.name,
          revision,
          base && `${entry.name}-${base}`,
          status,
          semantic,
          publishedAt,
          tenant.skillId,
        ],
      );
    }
    await pool.query(
      "UPDATE skills SET current_published_version_id = $1 || '-head' WHERE id = $1",
      [entry.name],
    );
    await pool.query(
      `INSERT INTO amendment_reviews (id, workspace_id, skill_id, proposed_version_id, status,
         requested_by_actor_type, requested_by_actor_id)
       VALUES ($1, $2, $1, $1 || '-change', 'pending', 'system', 'test-user')`,
      [entry.name, tenant.workspaceId],
    );
  }
}, 120_000);

afterAll(async () => {
  await pool?.end();
  await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await admin?.end();
});

/** Runs `mark`, reads which changes it closed, and takes everything back. */
async function closedBy(mark: (client: PoolClient) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query(
      "BEGIN; SELECT set_config('skillplane.workspace_routing_epoch', '1', true)",
    );
    await mark(client);
    const { rows } = await client.query<{ id: string; closed: boolean }>(
      "SELECT id, status = 'superseded' AS closed FROM amendment_reviews ORDER BY id",
    );
    return Object.fromEntries(rows.map(({ id, closed }) => [id, closed]));
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

it("closes the same outdated changes in the migration", async () => {
  const migration = (await loadMigrations()).find(({ id }) => id.startsWith("0066_"));
  expect(
    await closedBy(async (client) => {
      await client.query(migration?.sql ?? "");
    }),
  ).toEqual(expected);
});

it("closes the same outdated changes after a publication", async () => {
  expect(
    await closedBy(async (client) => {
      for (const { name, head } of cases) {
        await supersedeOutdatedReviews(client, {
          workspaceId: tenant.workspaceId,
          skillId: name,
          currentVersionId: `${name}-head`,
          currentSemanticVersion: head,
        });
      }
    }),
  ).toEqual(expected);
});

it("leaves the same outdated changes out of the mail", async () => {
  await pool.query(
    `INSERT INTO review_notice_deliveries (review_id, workspace_id, batch_id, state, created_at)
     SELECT id, workspace_id, 'test-batch', 'queued', now() FROM amendment_reviews`,
  );
  const { workspaceId } = tenant;
  await runReviewNoticeJob(
    {
      regionalPool: pool,
      controlPool: pool,
      appAuthority: "https://app.example.test",
      defaultRecipients: "owners_and_admins",
      defaultSince: "2000-01-01T00:00:00Z",
      send: () => Promise.resolve("sent"),
    },
    {
      id: "test-outdated-job",
      kind: "review.notice",
      workspaceId,
      payload: { workspaceId, batchId: "test-batch" },
      attempt: 1,
      signal: new AbortController().signal,
    },
  );
  const { rows } = await pool.query<{ review_id: string; skipped: boolean }>(
    "SELECT review_id, state = 'skipped' AS skipped FROM review_notice_deliveries ORDER BY review_id",
  );
  expect(
    Object.fromEntries(rows.map(({ review_id, skipped }) => [review_id, skipped])),
  ).toEqual(expected);
});
