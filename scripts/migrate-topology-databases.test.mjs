import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertDistinctTopologyCutoverBuckets,
  backupTopologyDatabases,
  completeTopologyCutover,
  prepareLegacyControlDatabase,
} from "./migrate-topology-databases.mjs";

const move = {
  sourceCommit: "a".repeat(40),
  databaseFingerprints: { control: "control", cells: { "in-south": "in-south" } },
};

// What the catalog queries of a control database with one old table return.
function catalogRows(sql, completed = false) {
  if (sql.includes("pg_try_advisory")) return [{ acquired: true, limit_ms: 0 }];
  if (sql.includes("to_regclass")) return [{ relation: "topology_cutover_state" }];
  if (sql.includes("to_jsonb")) {
    return [
      {
        record: completed
          ? { state: "complete", kept_tables: ["skills"] }
          : { state: "copying" },
      },
    ];
  }
  if (sql.includes("pg_trigger")) return [{ table_name: "skills" }];
  if (sql.includes("__datafn_")) return [];
  if (sql.includes("information_schema.tables")) return [{ table_name: "skills" }];
  return undefined;
}

describe("topology cutover preparation", () => {
  it("applies combined source migrations before control ownership", async () => {
    const calls = [];
    const result = await prepareLegacyControlDatabase(
      "postgresql://fixture.invalid/skillplane",
      async (_databaseUrl, options) => {
        calls.push(options);
        return { role: options.role };
      },
      ["legacy", "in-south", "us-east"],
    );

    assert.deepEqual(
      calls.map((options) => options.role),
      ["combined", "control"],
    );
    assert.equal(
      calls.every((options) => options.finalizePhysicalOwnership === false),
      true,
    );
    assert.deepEqual(calls[1].workspaceRegions, ["legacy", "in-south", "us-east"]);
    assert.equal(calls[0].skipRegionalAfterCutover, true);
    assert.deepEqual(result, { role: "control" });
  });

  it("rejects a cutover that points legacy and regional stores at one bucket", () => {
    assert.throws(
      () =>
        assertDistinctTopologyCutoverBuckets("skillplane-legacy", "skillplane-legacy"),
      /must be distinct/u,
    );
    assert.deepEqual(
      assertDistinctTopologyCutoverBuckets("skillplane-legacy", "skillplane-in-south"),
      {
        legacyBucketName: "skillplane-legacy",
        initialCellBucketName: "skillplane-in-south",
      },
    );
  });
});

describe("topology database backups", () => {
  it("backs up and verifies the control database and every cell", async () => {
    const databases = {
      control: { fingerprint: "control" },
      cells: {
        "in-south": { fingerprint: "in-south" },
        "us-east": { fingerprint: "us-east" },
      },
    };
    const calls = [];
    const backups = await backupTopologyDatabases(databases, {
      passphrase: "test-passphrase",
      backupDatabase: async ({ database, stateDirectory }) => {
        calls.push({ fingerprint: database.fingerprint, stateDirectory });
        return {
          ok: true,
          createdAt: new Date().toISOString(),
          databaseFingerprint: database.fingerprint,
          encryptedSha256: `${database.fingerprint}-digest`,
          restoreListVerified: true,
        };
      },
    });

    assert.deepEqual(
      calls.map((call) => call.fingerprint),
      ["control", "in-south", "us-east"],
    );
    assert.equal(new Set(calls.map((call) => call.stateDirectory)).size, 3);
    assert.equal(backups.cells["us-east"].encryptedSha256, "us-east-digest");
  });
});

describe("topology cutover completion", () => {
  it("locks the cutover fence while checking placements and committing completion", async () => {
    const calls = [];
    const client = {
      async query(sql, values) {
        calls.push({ sql, values });
        const completed = calls.some((call) => call.sql.includes("state = 'complete'"));
        const rows = catalogRows(sql, completed);
        if (rows) return { rows };
        if (sql.includes("SELECT state")) return { rows: [{ state: "copying" }] };
        if (sql.includes("SELECT count")) return { rows: [{ count: "0" }] };
        if (sql.includes("RETURNING id"))
          return { rowCount: 1, rows: [{ id: "legacy-to-cells" }] };
        return { rows: [] };
      },
      release() {
        calls.push({ sql: "RELEASE" });
      },
    };

    await completeTopologyCutover({ connect: async () => client }, "in-south", move);

    const order = [
      /^BEGIN ISOLATION LEVEL READ COMMITTED$/u,
      /pg_try_advisory_xact_lock/u,
      /LOCK TABLE public\."skills"/u,
      /CREATE TRIGGER refuse_kept_table_write/u,
      /ENABLE ALWAYS TRIGGER/u,
      /FOR UPDATE/u,
      /LEFT JOIN workspace_placements/u,
      /rollbackTested/u,
      /state = 'complete'/u,
      /FROM pg_trigger/u,
      /^COMMIT$/u,
      /^RELEASE$/u,
    ].map((pattern) => calls.findIndex(({ sql }) => pattern.test(sql)));
    assert.equal(order.includes(-1), false);
    assert.deepEqual(
      order,
      [...order].sort((left, right) => left - right),
    );
    assert.deepEqual(calls[order[6]].values, ["in-south"]);
    assert.deepEqual(calls[order[8]].values, [
      "in-south",
      move.sourceCommit,
      JSON.stringify(move.databaseFingerprints),
      ["skills"],
    ]);
  });

  it("rolls back without completing when a workspace is not placed", async () => {
    const calls = [];
    const client = {
      async query(sql) {
        calls.push(sql);
        const rows = catalogRows(sql);
        if (rows) return { rows };
        if (sql.includes("SELECT state")) return { rows: [{ state: "copying" }] };
        if (sql.includes("SELECT count")) return { rows: [{ count: "1" }] };
        return { rows: [] };
      },
      release() {
        calls.push("RELEASE");
      },
    };

    await assert.rejects(
      completeTopologyCutover({ connect: async () => client }, "in-south", move),
      /TOPOLOGY_CUTOVER_PLACEMENTS_INCOMPLETE/u,
    );
    assert.equal(calls.at(-2), "ROLLBACK");
    assert.equal(calls.at(-1), "RELEASE");
    assert.equal(
      calls.some((sql) => sql.includes?.("state = 'complete'")),
      false,
    );
  });
});
