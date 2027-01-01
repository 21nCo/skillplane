import assert from "node:assert/strict";
import { describe, it } from "node:test";
import pg from "pg";
import {
  assertDistinctMigrationDatabases,
  assertDistinctMigrationBuckets,
  assertMigrationBucketRegions,
  assertMigrationDatabaseRegions,
  migrateConfiguredWorkspace,
  migrationSourceRegionId,
  withVerifiedRollback,
} from "./migrate-workspace.mjs";

it("rejects missing R2 credentials before changing a workspace", async (t) => {
  const originalEnvironment = process.env;
  process.env = {
    ...originalEnvironment,
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    SKILLPLANE_WORKSPACE_ID: "test-workspace",
    SKILLPLANE_TARGET_REGION_ID: "test-second",
    SKILLPLANE_SOURCE_BUCKET: "test-source",
    SKILLPLANE_TARGET_BUCKET: "test-target",
    SKILLPLANE_CELL_TEST_FIRST_BUCKET: "test-source",
    SKILLPLANE_CELL_TEST_SECOND_BUCKET: "test-target",
    SKILLPLANE_CONTROL_DATABASE_URL: "postgres://test:test-password@127.0.0.1:1/test_control",
    SKILLPLANE_SOURCE_DATABASE_URL: "postgres://test:test-password@127.0.0.1:1/test_source",
    SKILLPLANE_TARGET_DATABASE_URL: "postgres://test:test-password@127.0.0.1:1/test_target",
    SKILLPLANE_CELL_TEST_FIRST_DATABASE_URL: "postgres://test:test-password@127.0.0.1:1/test_source",
    SKILLPLANE_CELL_TEST_SECOND_DATABASE_URL: "postgres://test:test-password@127.0.0.1:1/test_target",
  };
  delete process.env.SKILLPLANE_R2_ACCESS_KEY_ID;
  delete process.env.SKILLPLANE_R2_SECRET_ACCESS_KEY;
  t.after(() => { process.env = originalEnvironment; });
  const queries = [];
  t.mock.method(pg.Pool.prototype, "connect", () => assert.fail("Unexpected database connection"));
  t.mock.method(pg.Pool.prototype, "query", async (sql) => {
    if (sql.trimStart().startsWith("SELECT") && sql.includes("FROM workspace_placements")) {
      queries.push("placement");
      return { rows: [{ workspace_id: "test-workspace", region_id: "test-first",
        state: "active", epoch: 1, updated_at: new Date() }] };
    }
    if (sql.trimStart().startsWith("SELECT") && sql.includes("FROM workspace_migration_runs")) {
      queries.push("pending completion");
      return { rows: [] };
    }
    assert.fail("Unexpected workspace migration query");
  });
  await assert.rejects(migrateConfiguredWorkspace(), /R2_CONDITIONAL_CREATE_CREDENTIALS_REQUIRED/u);
  assert.deepEqual(queries, ["placement", "pending completion"]);
});

describe("workspace migration bucket safety", () => {
  it("accepts separate source and target buckets", () => {
    assert.deepEqual(
      assertDistinctMigrationBuckets("skillplane-in-south", "skillplane-us-east"),
      {
        sourceBucket: "skillplane-in-south",
        targetBucket: "skillplane-us-east",
      },
    );
  });

  it("rejects the same bucket before migration operations start", () => {
    assert.throws(
      () =>
        assertDistinctMigrationBuckets("skillplane-in-south", "skillplane-in-south"),
      /must be distinct/u,
    );
  });

  it("accepts buckets bound to their placement regions", () => {
    assert.deepEqual(
      assertMigrationBucketRegions({
        sourceRegionId: "in-south",
        targetRegionId: "us-east",
        buckets: {
          sourceBucket: "skillplane-in-south-bundles",
          targetBucket: "skillplane-us-east-bundles",
        },
        regionalBuckets: {
          "in-south": "skillplane-in-south-bundles",
          "us-east": "skillplane-us-east-bundles",
        },
      }),
      { sourceRegionId: "in-south", targetRegionId: "us-east" },
    );
  });

  it("rejects a source or target bucket bound to the wrong region", () => {
    const input = {
      sourceRegionId: "in-south",
      targetRegionId: "us-east",
      buckets: {
        sourceBucket: "skillplane-in-south-bundles",
        targetBucket: "skillplane-eu-west-bundles",
      },
      regionalBuckets: {
        "in-south": "skillplane-in-south-bundles",
        "us-east": "skillplane-us-east-bundles",
      },
    };
    assert.throws(
      () => assertMigrationBucketRegions(input),
      /TARGET_BUCKET must name the us-east cell bucket/u,
    );
    assert.throws(
      () =>
        assertMigrationBucketRegions({
          ...input,
          buckets: {
            sourceBucket: "skillplane-eu-west-bundles",
            targetBucket: "skillplane-us-east-bundles",
          },
        }),
      /SOURCE_BUCKET must name the in-south cell bucket/u,
    );
  });
});

describe("workspace migration database safety", () => {
  it("rejects a control database aliased to either regional database", () => {
    assert.throws(
      () =>
        assertDistinctMigrationDatabases({
          control: { fingerprint: "same" },
          source: { fingerprint: "same" },
          target: { fingerprint: "target" },
        }),
      /control, source, and target databases must be distinct/u,
    );
  });

  it("binds source and target databases to their requested regions", () => {
    assert.deepEqual(
      assertMigrationDatabaseRegions({
        placement: { regionId: "in-south", state: "active" },
        targetRegionId: "us-east",
        databases: {
          source: { fingerprint: "india-database" },
          target: { fingerprint: "us-database" },
        },
        regionalDatabases: {
          "in-south": { fingerprint: "india-database" },
          "us-east": { fingerprint: "us-database" },
        },
      }),
      { sourceRegionId: "in-south", targetRegionId: "us-east" },
    );
  });

  it("rejects source or target databases bound to the wrong region", () => {
    const input = {
      placement: { regionId: "in-south", state: "active" },
      targetRegionId: "us-east",
      databases: {
        source: { fingerprint: "wrong-database" },
        target: { fingerprint: "us-database" },
      },
      regionalDatabases: {
        "in-south": { fingerprint: "india-database" },
        "us-east": { fingerprint: "us-database" },
      },
    };
    assert.throws(
      () => assertMigrationDatabaseRegions(input),
      /SOURCE_DATABASE_URL must identify the in-south cell database/u,
    );
    assert.throws(
      () =>
        assertMigrationDatabaseRegions({
          ...input,
          databases: {
            source: { fingerprint: "india-database" },
            target: { fingerprint: "wrong-database" },
          },
        }),
      /TARGET_DATABASE_URL must identify the us-east cell database/u,
    );
  });

  it("uses the persisted source region while recovering a move", () => {
    assert.equal(
      migrationSourceRegionId({
        regionId: "us-east",
        previousRegionId: "in-south",
        state: "active",
        migration: {
          phase: "resume-target",
          sourceRegionId: "in-south",
        },
      }),
      "in-south",
    );
  });
});

it("certifies rollback only after this invocation completes its drill", async () => {
  for (const state of ["active", "moving"]) {
    let drilled = false;
    const result = await withVerifiedRollback({
      placement: { state },
      finalizingCompletion: false,
      drill: async () => {
        drilled = true;
      },
      migrate: async (rollbackTested) => rollbackTested,
    });
    assert.equal(result, true);
    assert.equal(drilled, true);
  }
  await assert.rejects(
    withVerifiedRollback({
      placement: { state: "active" },
      finalizingCompletion: false,
      drill: async () => {
        throw new Error("interrupted drill");
      },
      migrate: async () => {
        assert.fail("Must not migrate after a failed drill");
      },
    }),
    /interrupted drill/u,
  );
});
