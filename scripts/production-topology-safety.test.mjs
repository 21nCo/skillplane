import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDirectPostgresUrl } from "./lib/production-deployment.mjs";
import {
  assertRecentTopologyBackups,
  assertRecentTopologyMigrationState,
  createTopologyMigrationSafetyState,
  productionTopologyDatabases,
} from "./lib/production-topology-safety.mjs";

const now = Date.parse("2026-08-30T12:00:00.000Z");
const manifest = {
  version: 1,
  mode: "multi-cell",
  cells: [{ regionId: "in-south" }, { regionId: "us-east" }],
};
const databases = {
  control: { fingerprint: "control" },
  cells: {
    "in-south": { fingerprint: "in-south" },
    "us-east": { fingerprint: "us-east" },
  },
};
const buckets = {
  accountId: "a".repeat(32),
  public: "public-bundles",
  cells: { "in-south": "in-south-bundles", "us-east": "us-east-bundles" },
};
const sourceRevision = { commit: "a".repeat(40) };
const backup = (databaseFingerprint) => ({
  ok: true,
  createdAt: "2026-08-30T11:00:00.000Z",
  databaseFingerprint,
  encryptedSha256: `${databaseFingerprint}-backup-digest`,
  restoreListVerified: true,
});
const backups = {
  control: backup("control"),
  cells: {
    "in-south": backup("in-south"),
    "us-east": backup("us-east"),
  },
};

function databaseUrl(name) {
  const url = new URL(`postgresql://${name}.db.example/skillplane`);
  url.username = "test-user";
  url.password = "test-password";
  return url.href;
}

function state(overrides = {}, bucketNames = buckets) {
  return {
    ...createTopologyMigrationSafetyState({
      createdAt: "2026-08-30T11:30:00.000Z",
      sourceRevision,
      manifest,
      databases,
      buckets: bucketNames,
      backups,
      control: { role: "control" },
      cells: {
        "in-south": { role: "regional" },
        "us-east": { role: "regional" },
      },
      cutoverComplete: true,
    }),
    ...overrides,
  };
}

describe("production topology safety evidence", () => {
  it("accepts a fresh backup and exact-commit migration record", () => {
    assert.deepEqual(assertRecentTopologyBackups(backups, databases, now), backups);
    assert.equal(
      assertRecentTopologyMigrationState({
        state: state(),
        backups,
        manifest,
        databases,
        buckets,
        sourceRevision,
        now,
      }).applicationCommit,
      sourceRevision.commit,
    );
  });

  it("refuses an address that the driver would not connect to", () => {
    const read = (control, cell) =>
      productionTopologyDatabases(
        { cells: [{ regionId: "in-south" }] },
        {
          controlDatabaseUrl: control,
          productionDatabase: { fingerprint: databaseFingerprint },
          cells: { "in-south": cell },
        },
      );
    const databaseFingerprint = parseDirectPostgresUrl(databaseUrl("control")).fingerprint;
    assert.equal(
      read(databaseUrl("control"), databaseUrl("cell")).control.fingerprint,
      databaseFingerprint,
    );
    for (const parameter of ["host=other.example", "port=6543"]) {
      assert.throws(
        () => read(databaseUrl("control"), `${databaseUrl("cell")}?${parameter}`),
        /SKILLPLANE_CELL_IN_SOUTH_DATABASE_URL connects somewhere other/u,
      );
      assert.throws(
        () => read(`${databaseUrl("control")}?${parameter}`, databaseUrl("cell")),
        /SKILLPLANE_CONTROL_DATABASE_URL connects somewhere other/u,
      );
    }
  });

  it("refuses a control character that could name a second database", () => {
    assert.throws(
      () =>
        productionTopologyDatabases(
          { cells: [] },
          {
            controlDatabaseUrl:
              `${databaseUrl("control")}?application_name=x%00database%00other`,
            productionDatabase: { fingerprint: "unused" },
          },
        ),
      /SKILLPLANE_CONTROL_DATABASE_URL must not contain a control character/u,
    );
  });

  it("names the completed move beside the commit of this release", () => {
    const cutover = {
      id: "legacy-to-cells",
      completedAt: "2026-08-01T00:00:00.000Z",
      sourceCommit: "c".repeat(40),
      databaseFingerprints: { control: "d".repeat(64), cells: {} },
    };
    const record = createTopologyMigrationSafetyState({
      sourceRevision,
      manifest,
      databases,
      buckets,
      backups,
      control: { role: "control" },
      cells: {},
      cutoverComplete: true,
      move: cutover,
    });
    assert.equal(record.applicationCommit, sourceRevision.commit);
    assert.deepEqual(record.cutover, cutover);
  });

  it("rejects a migration from another application commit", () => {
    assert.throws(
      () =>
        assertRecentTopologyMigrationState({
          state: state({ applicationCommit: "b".repeat(40) }),
          backups,
          manifest,
          databases,
          buckets,
          sourceRevision,
          now,
        }),
      /does not match this commit/u,
    );
  });

  it("rejects a stale migration record", () => {
    assert.throws(
      () =>
        assertRecentTopologyMigrationState({
          state: state({ createdAt: "2026-08-30T09:00:00.000Z" }),
          backups,
          manifest,
          databases,
          buckets,
          sourceRevision,
          now,
        }),
      /stale/u,
    );
  });

  it("rejects missing cell backup evidence", () => {
    assert.throws(
      () =>
        assertRecentTopologyBackups(
          {
            control: backups.control,
            cells: { "in-south": backups.cells["in-south"] },
          },
          databases,
          now,
        ),
      /every topology database/u,
    );
  });
});

it("rejects changed public, regional, or account bucket identities and old evidence", () => {
  for (const changed of [
    { ...buckets, public: "other-public" },
    ...Object.keys(buckets.cells).map((region) => ({
      ...buckets,
      cells: { ...buckets.cells, [region]: "other-cell" },
    })),
    { ...buckets, accountId: "b".repeat(32) },
  ]) {
    assert.throws(
      () =>
        assertRecentTopologyMigrationState({
          state: state(),
          manifest,
          databases,
          backups,
          sourceRevision,
          buckets: changed,
          now,
        }),
      /resource set/,
    );
  }
  assert.throws(
    () =>
      assertRecentTopologyMigrationState({
        state: state({ schemaVersion: 2 }),
        manifest,
        databases,
        backups,
        sourceRevision,
        buckets,
        now,
      }),
    /resource set/,
  );
});

it("binds comparison to the legacy bucket recorded for the move", () => {
  const moveBuckets = { ...buckets, legacy: "test-legacy-bundles" };
  const record = state({}, moveBuckets);
  const input = { state: record, manifest, databases, backups, sourceRevision, now };
  assert.equal(record.bucketIdentities.legacy, moveBuckets.legacy);
  assert.equal(assertRecentTopologyMigrationState({ ...input, buckets: moveBuckets }), record);
  assert.equal(assertRecentTopologyMigrationState({ ...input, buckets }), record);
  assert.throws(
    () => assertRecentTopologyMigrationState({ ...input, buckets: { ...moveBuckets, legacy: "other-legacy-bundles" } }),
    /resource set/u,
  );
  assert.throws(
    () => assertRecentTopologyMigrationState({ ...input, state: state(), buckets: moveBuckets }),
    /resource set/u,
  );
  assert.throws(() => state({}, { ...buckets, legacy: buckets.public }), /resource set/u);
});
