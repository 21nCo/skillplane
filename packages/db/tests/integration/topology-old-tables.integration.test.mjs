import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
  listRegionalTablesInControl,
  migrateDatabase,
  readTopologyMove,
  resolveTestDatabaseUrl,
  verifyDatabase,
} from "../../src/index.js";
import { projectRoot } from "../../src/database-url.js";
import {
  assertDevelopmentTopologyPrepared,
  verifyDevelopmentTopologyDatabaseOwnership,
} from "../../../../scripts/lib/development-topology-deployment.mjs";
import { sha256 } from "../../../../scripts/lib/production-deployment.mjs";
import {
  createTopologyMigrationSafetyState,
  verifyProductionTopologyDatabaseOwnership,
} from "../../../../scripts/lib/production-topology-safety.mjs";
import {
  completeTopologyCutover,
  migrateTopologyDatabases,
} from "../../../../scripts/migrate-topology-databases.mjs";
import { removeOldTopologyTables } from "../../../../scripts/remove-old-topology-tables.mjs";
import { dropTestDatabase } from "./drop-database.test.support.js";

const manifest = { cells: [{ regionId: "in-south" }, { regionId: "us-east" }] };
const moveCommit = "a".repeat(40);
const laterCommit = "b".repeat(40);
const workspaceId = "workspace:old-tables";
const labels = ["control", "in-south", "us-east"];
// The test server has no TLS; the production check of it is not under test.
const tlsEvidence = () => ({ enabled: true });

class MemoryObjects {
  objects = new Map();

  async read(input) {
    const bytes = this.objects.get(typeof input === "string" ? input : input.key);
    if (!bytes) throw new Error("Missing object");
    return bytes.slice();
  }

  async put(key, bytes) {
    this.objects.set(key, bytes.slice());
  }

  async putIfAbsent({ key, bytes }) {
    if (this.objects.has(key)) return "exists";
    this.objects.set(key, bytes.slice());
    return "created";
  }

  async delete(key) {
    this.objects.delete(key);
  }
}

let admin;
let names;
let databases;
let control;
let legacyObjects;
let regionalObjects;
let publicObjects;
let directory;
let accountId;

function fixtureDatabase(url, label) {
  return { url, fingerprint: sha256(`fixture ${label}`) };
}

// One workspace with a published skill, and a dynamic DataFn table.
async function seed() {
  const bundle = new TextEncoder().encode("made-up public bundle");
  const digest = sha256(bundle);
  const key = `workspaces/${workspaceId}/skills/skill:old/bundles/sha256/${digest}.zip`;
  legacyObjects.objects.set(key, bundle);
  await control.query(
    "INSERT INTO workspaces (id, workspace_id, slug, name) VALUES ($1, $1, 'old-tables', 'Old tables')",
    [workspaceId],
  );
  await control.query(
    `INSERT INTO workspace_placements (workspace_id, region_id, epoch, state)
     VALUES ($1, 'legacy', 1, 'active')`,
    [workspaceId],
  );
  await control.query(
    `INSERT INTO skills (id, workspace_id, slug, name, visibility)
     VALUES ('skill:old', $1, 'old', 'Old', 'public')`,
    [workspaceId],
  );
  await control.query(
    `INSERT INTO skill_versions
       (id, workspace_id, skill_id, revision, semantic_version, status, source,
        content_digest, r2_object_key, bundle_byte_size, manifest, change_summary,
        created_by_actor_type, created_by_actor_id, published_at)
     VALUES ('version:old', $1, 'skill:old', 1, '1.0.0', 'published', 'import',
             $2, $3, $4, $5::jsonb, 'Made up', 'system', 'fixture', now())`,
    [
      workspaceId,
      `sha256:${digest}`,
      key,
      bundle.byteLength,
      JSON.stringify({
        formatVersion: 1,
        digest: `sha256:${digest}`,
        byteSize: bundle.byteLength,
        expandedByteSize: bundle.byteLength,
        fileCount: 1,
        files: [],
      }),
    ],
  );
  await control.query(
    "UPDATE skills SET current_published_version_id = 'version:old' WHERE id = 'skill:old'",
  );
  await control.query(
    "CREATE TABLE datafn_fixture_records (__ns text NOT NULL, id text NOT NULL, PRIMARY KEY (__ns, id))",
  );
  await control.query("INSERT INTO datafn_fixture_records VALUES ($1, 'record')", [
    workspaceId,
  ]);
}

function move(overrides = {}) {
  return migrateTopologyDatabases({
    manifest,
    sourceRevision: { commit: moveCommit },
    databases,
    legacyBucketName: "legacy-bundles",
    publicBucketName: "public-bundles",
    cellBucketNames: { "in-south": "in-south-bundles", "us-east": "us-east-bundles" },
    sourceObjects: legacyObjects,
    regionalObjects,
    publicObjects,
    backupPassphrase: "test-passphrase",
    backupDatabase: async ({ database }) => ({
      ok: true,
      createdAt: new Date().toISOString(),
      databaseFingerprint: database.fingerprint,
      encryptedSha256: "c".repeat(64),
      restoreListVerified: true,
    }),
    tlsEvidence,
    writeSafetyState: async (input) => createTopologyMigrationSafetyState(input),
    ...overrides,
  });
}

function verifyOwnership() {
  return verifyProductionTopologyDatabaseOwnership(manifest, databases, {
    tlsEvidence,
  });
}

// What the independent comparison writes after it has passed.
function passingComparison(safety) {
  return {
    schemaVersion: 1,
    kind: "skillplane-topology-comparison",
    result: "pass",
    differences: 0,
    comparedAt: new Date().toISOString(),
    sourceCommit: safety.cutover.sourceCommit,
    cutover: { id: safety.cutover.id, completedAt: safety.cutover.completedAt },
    databaseFingerprints: safety.cutover.databaseFingerprints,
    before: { sha256: "d".repeat(64) },
    after: { sha256: "e".repeat(64) },
  };
}

async function removeWith(comparison, overrides = {}) {
  const comparisonPath = join(directory, "comparison.json");
  await writeFile(comparisonPath, JSON.stringify(comparison));
  return removeOldTopologyTables({
    comparisonPath,
    manifest,
    databases,
    tlsEvidence,
    ...overrides,
  });
}

// Every old table with a checksum of its rows.
async function oldTables() {
  const state = {};
  for (const table of await listRegionalTablesInControl(control)) {
    const result = await control.query(
      `SELECT count(*)::integer AS rows,
              md5(coalesce(string_agg(to_jsonb(value)::text, ',' ORDER BY to_jsonb(value)::text), '')) AS checksum
         FROM "${table}" AS value`,
    );
    state[table] = result.rows[0];
  }
  return state;
}

beforeEach(async () => {
  const address = new URL(await resolveTestDatabaseUrl());
  address.pathname = "/postgres";
  admin = new Pool({ connectionString: address.href, max: 1 });
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  names = labels.map(
    (label) => `skillplane_old_${label.replace("-", "")}_${suffix}_test`,
  );
  const entries = [];
  for (const [index, name] of names.entries()) {
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    address.pathname = `/${name}`;
    entries.push([labels[index], fixtureDatabase(address.href, labels[index])]);
  }
  const { control: controlDatabase, ...cells } = Object.fromEntries(entries);
  databases = { control: controlDatabase, cells };
  legacyObjects = new MemoryObjects();
  regionalObjects = new MemoryObjects();
  publicObjects = new MemoryObjects();
  directory = await mkdtemp(join(tmpdir(), "skillplane-old-tables-"));
  accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  process.env.CLOUDFLARE_ACCOUNT_ID = "0".repeat(32);
  await migrateDatabase(databases.control.url);
  control = new Pool({ connectionString: databases.control.url, max: 2 });
  await seed();
}, 120_000);

afterEach(async () => {
  if (accountId === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
  else process.env.CLOUDFLARE_ACCOUNT_ID = accountId;
  await control?.end();
  for (const name of names) {
    await dropTestDatabase(admin, name);
  }
  await admin.end();
  await rm(directory, { recursive: true, force: true });
}, 60_000);

describe("old tables after the move to regional cells", () => {
  it("keeps them with their rows through the move, a second move and a later release", async () => {
    const first = await move();
    const kept = await oldTables();
    assert.equal(first.alreadyComplete, false);
    assert.equal(first.cutover.migrated.length, 1);
    assert.deepEqual([...first.keptTables].sort(), Object.keys(kept));
    assert.equal(kept.skills.rows, 1);
    assert.equal(kept.skill_versions.rows, 1);
    assert.equal(kept.datafn_fixture_records.rows, 1);
    const recorded = await readTopologyMove(control);
    assert.equal(recorded.sourceCommit, moveCommit);
    assert.deepEqual(first.safety.cutover, {
      id: "legacy-to-cells",
      completedAt: recorded.completedAt,
      sourceCommit: moveCommit,
      databaseFingerprints: first.safety.databaseFingerprints,
    });

    const second = await move();
    assert.equal(second.alreadyComplete, true);
    assert.deepEqual(await oldTables(), kept);

    const release = await move({ sourceRevision: { commit: laterCommit } });
    assert.equal(release.safety.applicationCommit, laterCommit);
    assert.deepEqual(release.safety.cutover, first.safety.cutover);
    assert.deepEqual(await oldTables(), kept);
    assert.deepEqual(await readTopologyMove(control), recorded);

    // The commands beside the move that check or migrate the control database.
    await migrateDatabase(databases.control.url, {
      role: "control",
      initialWorkspaceRegion: "in-south",
      workspaceRegions: ["in-south", "us-east"],
    });
    await verifyDatabase(databases.control.url, { role: "control" });
    await verifyDevelopmentTopologyDatabaseOwnership(databases);
    await assertDevelopmentTopologyPrepared(databases);
    for (const role of ["combined", "regional"]) {
      await assert.rejects(
        migrateDatabase(databases.control.url, { role }),
        new RegExp(`TOPOLOGY_KEPT_TABLES_REQUIRE_CONTROL_ROLE:${role}`, "u"),
      );
    }
    assert.deepEqual(await oldTables(), kept);
  }, 180_000);

  it("refuses every write to them, for the owner and for another role", async () => {
    const { keptTables } = await move();
    const kept = await oldTables();
    const role = `old_tables_writer_${crypto.randomUUID().slice(0, 8)}`;
    const client = await control.connect();
    try {
      await client.query(`CREATE ROLE "${role}"`);
      await client.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${role}"`);
      for (const actor of [null, role]) {
        if (actor) await client.query(`SET ROLE "${actor}"`);
        for (const table of keptTables) {
          for (const statement of [
            `INSERT INTO "${table}" DEFAULT VALUES`,
            `DELETE FROM "${table}"`,
            `TRUNCATE "${table}" CASCADE`,
          ]) {
            await assert.rejects(
              client.query(statement),
              (error) =>
                error.code === "55000" && /kept read-only/u.test(error.message),
              `${actor ?? "owner"}: ${statement}`,
            );
          }
        }
        await assert.rejects(client.query("UPDATE skills SET name = 'changed'"), {
          code: "55000",
        });
        if (actor) await client.query("RESET ROLE");
      }
      // Logical replication fires no statement trigger, only those per row.
      await client.query("ALTER TABLE skills DISABLE TRIGGER refuse_kept_table_write");
      await client.query("SET session_replication_role = replica");
      await assert.rejects(client.query("DELETE FROM skills"), { code: "55000" });
      await client.query("RESET session_replication_role");
      await client.query(
        "ALTER TABLE skills ENABLE ALWAYS TRIGGER refuse_kept_table_write",
      );
      // Switching replication triggers off does not open them either.
      await client.query("SET session_replication_role = replica");
      await assert.rejects(client.query("DELETE FROM skills"), { code: "55000" });
      await client.query("RESET session_replication_role");
    } finally {
      await client.query("RESET ROLE");
      await client.query(`DROP OWNED BY "${role}"`);
      await client.query(`DROP ROLE "${role}"`);
      client.release();
    }
    assert.deepEqual(await oldTables(), kept);

    // The control tables beside them stay writable.
    await control.query(`BEGIN;
      INSERT INTO workspaces (id, workspace_id, slug, name)
      VALUES ('workspace:new', 'workspace:new', 'new', 'New');
      INSERT INTO workspace_placements (workspace_id, region_id, epoch, state)
      VALUES ('workspace:new', 'us-east', 1, 'active');
      COMMIT;`);
    await control.query("DELETE FROM workspaces WHERE id = 'workspace:new'");
  }, 180_000);

  it("removes nothing without a passing comparison of this move", async () => {
    const { safety } = await move();
    const kept = await oldTables();
    const passing = passingComparison(safety);
    const withoutResult = { ...passing };
    delete withoutResult.result;
    const other = "f".repeat(64);
    const cases = [
      [{ ...passing, result: "fail", differences: 1 }, /NOT_PASSED/u],
      [{ ...passing, differences: 1 }, /NOT_PASSED/u],
      [{ ...passing, result: "fail" }, /NOT_PASSED/u],
      [withoutResult, /INVALID:result-file\.result/u],
      [{ ...passing, note: "extra" }, /INVALID:result-file\.unknown-field/u],
      [{ ...passing, schemaVersion: 2 }, /INVALID:schemaVersion/u],
      [{ ...passing, sourceCommit: laterCommit }, /OTHER_MOVE:sourceCommit/u],
      [
        {
          ...passing,
          cutover: { ...passing.cutover, completedAt: "2026-01-01T00:00:00.000Z" },
        },
        /OTHER_MOVE:cutover\.completedAt/u,
      ],
      [
        { ...passing, cutover: { ...passing.cutover, id: "other" } },
        /OTHER_MOVE:cutover\.id/u,
      ],
      [
        { ...passing, comparedAt: "2026-01-01T00:00:00.000Z" },
        /OTHER_MOVE:comparedAt/u,
      ],
      [
        {
          ...passing,
          databaseFingerprints: { ...passing.databaseFingerprints, control: other },
        },
        /OTHER_MOVE:databaseFingerprints/u,
      ],
      [
        {
          ...passing,
          databaseFingerprints: {
            ...passing.databaseFingerprints,
            cells: { ...passing.databaseFingerprints.cells, "us-east": other },
          },
        },
        /OTHER_MOVE:databaseFingerprints/u,
      ],
    ];
    for (const [comparison, expected] of cases) {
      await assert.rejects(removeWith(comparison), expected);
    }
    await assert.rejects(
      removeOldTopologyTables({ manifest, databases, tlsEvidence }),
      /TOPOLOGY_COMPARISON_REQUIRED/u,
    );
    await assert.rejects(
      removeOldTopologyTables({
        comparisonPath: join(directory, "absent.json"),
        manifest,
        databases,
        tlsEvidence,
      }),
      /TOPOLOGY_COMPARISON_REQUIRED/u,
    );
    // The databases in use are not the ones the move wrote to.
    await assert.rejects(
      removeWith(passing, {
        databases: {
          ...databases,
          control: { ...databases.control, fingerprint: other },
        },
      }),
      /TOPOLOGY_MOVE_DATABASES_CHANGED/u,
    );

    await control.query(
      "UPDATE workspace_placements SET state = 'moving', moving_to_region_id = 'us-east'",
    );
    await assert.rejects(removeWith(passing), /WORKSPACE_PLACEMENT_INVALID/u);
    await control.query("DELETE FROM workspace_placements");
    await assert.rejects(removeWith(passing), /WORKSPACE_PLACEMENT_INVALID/u);

    assert.deepEqual(await oldTables(), kept);
    assert.equal((await readTopologyMove(control)).removedAt, null);
  }, 180_000);

  it("removes exactly the old tables, and then the strict check applies", async () => {
    const { safety, keptTables } = await move();
    // A later release in between does not change which comparison is needed.
    const release = await move({ sourceRevision: { commit: laterCommit } });
    assert.deepEqual(passingComparison(release.safety), {
      ...passingComparison(safety),
      comparedAt: passingComparison(release.safety).comparedAt,
    });
    const tablesBefore = await control.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    );
    const comparison = passingComparison(safety);
    const result = await removeWith(comparison);
    assert.deepEqual(result.removed, keptTables);
    const tablesAfter = await control.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    );
    const remaining = new Set(tablesAfter.rows.map((row) => row.tablename));
    assert.deepEqual(
      tablesBefore.rows
        .map((row) => row.tablename)
        .filter((table) => !remaining.has(table))
        .sort(),
      [...keptTables].sort(),
    );
    assert.equal((await verifyOwnership()).control.keptTableCount, 0);
    await verifyDatabase(databases.control.url, { role: "control" });

    const repeated = await removeWith(comparison);
    assert.equal(repeated.alreadyRemoved, true);
    const next = await move({ sourceRevision: { commit: laterCommit } });
    assert.equal(next.alreadyComplete, true);
    assert.deepEqual(next.keptTables, []);

    await control.query("CREATE TABLE skills (id text PRIMARY KEY)");
    await assert.rejects(verifyOwnership(), /CONTROL_TABLE_PRESENT:skills/u);
  }, 180_000);

  it("allows only the kept tables between the move and their removal", async () => {
    const { safety } = await move();
    assert.ok((await verifyOwnership()).control.keptTableCount > 0);

    await control.query("CREATE TABLE datafn_other_records (__ns text, id text)");
    await control.query("INSERT INTO datafn_other_records VALUES ('n', 'i')");
    await assert.rejects(
      verifyOwnership(),
      /CONTROL_TABLE_PRESENT:datafn_other_records/u,
    );
    // Development keeps its own rule: it looks at the known regional tables.
    await assertDevelopmentTopologyPrepared(databases);
    await verifyDevelopmentTopologyDatabaseOwnership(databases);
    await assert.rejects(
      removeWith(passingComparison(safety)),
      /CONTROL_TABLE_PRESENT:datafn_other_records/u,
    );
    await assert.rejects(
      move(),
      /CONTROL_REGIONAL_TABLE_HAS_ROWS:datafn_other_records/u,
    );
    await control.query("DROP TABLE datafn_other_records");

    await control.query("ALTER TABLE skills DISABLE TRIGGER refuse_kept_table_write");
    await assert.rejects(verifyOwnership(), /CONTROL_KEPT_TABLE_WRITABLE:skills/u);
    await assert.rejects(
      removeWith(passingComparison(safety)),
      /CONTROL_KEPT_TABLE_WRITABLE:skills/u,
    );
    for (const check of [
      verifyDevelopmentTopologyDatabaseOwnership,
      assertDevelopmentTopologyPrepared,
    ]) {
      await assert.rejects(check(databases), /CONTROL_KEPT_TABLE_WRITABLE:skills/u);
    }
    await control.query(
      "ALTER TABLE skills ENABLE ALWAYS TRIGGER refuse_kept_table_write",
    );

    await control.query(
      "ALTER TABLE skills DISABLE TRIGGER refuse_kept_table_row_write",
    );
    await assert.rejects(verifyOwnership(), /CONTROL_KEPT_TABLE_WRITABLE:skills/u);
    await control.query(
      "ALTER TABLE skills ENABLE ALWAYS TRIGGER refuse_kept_table_row_write",
    );

    // An empty table that nothing recorded may be pruned, but not when a kept
    // table refers to it: that would change the kept table.
    await control.query(`CREATE TABLE datafn_empty (__ns text PRIMARY KEY);
      ALTER TABLE datafn_fixture_records
        ADD CONSTRAINT refers_to_empty FOREIGN KEY (__ns)
        REFERENCES datafn_empty (__ns) NOT VALID;`);
    await assert.rejects(move(), { code: "2BP01" });
    await control.query(
      "ALTER TABLE datafn_fixture_records DROP CONSTRAINT refers_to_empty",
    );
    await move();
    assert.equal(
      (await listRegionalTablesInControl(control)).includes("datafn_empty"),
      false,
    );

    // A child elsewhere takes writes of its own, and a write to a parent
    // elsewhere reaches the kept table.
    for (const [link, unlink] of [
      [
        "CREATE TABLE elsewhere.records () INHERITS (public.datafn_fixture_records)",
        "DROP TABLE elsewhere.records",
      ],
      [
        `CREATE TABLE elsewhere.records (__ns text NOT NULL);
         ALTER TABLE public.datafn_fixture_records INHERIT elsewhere.records`,
        "ALTER TABLE public.datafn_fixture_records NO INHERIT elsewhere.records",
      ],
    ]) {
      await control.query(`CREATE SCHEMA elsewhere; ${link};`);
      for (const check of [
        verifyOwnership,
        () => removeWith(passingComparison(safety)),
      ]) {
        await assert.rejects(
          check(),
          /CONTROL_KEPT_TABLE_INHERITANCE:datafn_fixture_records/u,
        );
      }
      await control.query(`${unlink}; DROP SCHEMA elsewhere CASCADE;`);
    }

    // A record changed by hand to name a control table is refused too.
    await control.query(
      "UPDATE topology_cutover_state SET kept_tables = kept_tables || ARRAY['workspaces']",
    );
    await assert.rejects(
      removeWith(passingComparison(safety)),
      /CONTROL_KEPT_TABLE_WRITABLE:workspaces/u,
    );
    await control.query(
      "UPDATE topology_cutover_state SET kept_tables = array_remove(kept_tables, 'workspaces')",
    );

    await control.query("DROP TABLE skill_group_members");
    await assert.rejects(
      verifyOwnership(),
      /CONTROL_KEPT_TABLE_MISSING:skill_group_members/u,
    );
  }, 180_000);

  it("checks one snapshot while a removal commits, and removes once", async () => {
    const { safety, keptTables } = await move();
    const comparison = passingComparison(safety);
    let removal;
    const during = await verifyProductionTopologyDatabaseOwnership(
      manifest,
      databases,
      {
        tlsEvidence: async () => {
          removal ??= await removeWith(comparison);
          return { enabled: true };
        },
      },
    );
    assert.deepEqual(removal.removed, keptTables);
    assert.equal(during.control.keptTableCount, keptTables.length);
    assert.equal((await verifyOwnership()).control.keptTableCount, 0);
  }, 180_000);

  it("sees a partition that is attached while the removal waits for its locks", async () => {
    await control.query(
      "CREATE TABLE datafn_parts (__ns text NOT NULL, id text NOT NULL) PARTITION BY LIST (__ns)",
    );
    const { safety } = await move();
    // A stricter default must not make the last check read an older snapshot.
    await control.query(
      `ALTER DATABASE "${names[0]}" SET default_transaction_isolation = 'repeatable read'`,
    );
    const kept = Object.keys(await oldTables());
    const other = await control.connect();
    try {
      await other.query(`BEGIN;
        CREATE SCHEMA elsewhere;
        CREATE TABLE elsewhere.records (LIKE public.datafn_parts);
        INSERT INTO elsewhere.records VALUES ('late', 'record');
        ALTER TABLE public.datafn_parts
          ATTACH PARTITION elsewhere.records FOR VALUES IN ('late');`);
      const removal = assert.rejects(
        removeWith(passingComparison(safety)),
        /CONTROL_KEPT_TABLE_INHERITANCE:datafn_parts/u,
      );
      for (let waiting = 0; waiting === 0;) {
        const locks = await other.query(
          `SELECT count(*)::integer AS waiting FROM pg_locks
            WHERE NOT granted AND relation = 'datafn_parts'::regclass`,
        );
        waiting = locks.rows[0].waiting;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await other.query("COMMIT");
      await removal;
    } finally {
      other.release();
    }
    const late = await control.query("SELECT id FROM elsewhere.records");
    assert.equal(late.rows.length, 1);
    assert.deepEqual(Object.keys(await oldTables()), kept);
  }, 60_000);

  it("does not prune a table whose rows a policy hides", async () => {
    await move();
    const role = `old_tables_migrator_${crypto.randomUUID().slice(0, 8)}`;
    await control.query(`CREATE ROLE "${role}";
      GRANT ALL ON SCHEMA public TO "${role}";
      GRANT ALL ON ALL TABLES IN SCHEMA public TO "${role}";
      CREATE TABLE datafn_hidden (__ns text);
      INSERT INTO datafn_hidden VALUES ('n');
      ALTER TABLE datafn_hidden ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
      ALTER TABLE datafn_hidden OWNER TO "${role}";`);
    try {
      const url = new URL(databases.control.url);
      url.searchParams.set("options", `-c role=${role}`);
      await assert.rejects(
        migrateDatabase(url.href, {
          role: "control",
          initialWorkspaceRegion: "in-south",
          workspaceRegions: ["in-south", "us-east"],
        }),
        /row-level security policy for table "datafn_hidden"/u,
      );
      const rows = await control.query("SELECT * FROM datafn_hidden");
      assert.equal(rows.rows.length, 1);
    } finally {
      await control.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
    }
  }, 60_000);

  it("completes no move with a child table outside the recorded ones", async () => {
    await control.query(`CREATE SCHEMA elsewhere;
      CREATE TABLE elsewhere.records () INHERITS (public.datafn_fixture_records);`);
    await assert.rejects(
      move(),
      /CONTROL_KEPT_TABLE_INHERITANCE:datafn_fixture_records/u,
    );
    const stopped = await readTopologyMove(control);
    assert.equal(stopped.state, "copying");
    assert.equal(stopped.recordedTables, null);
    await control.query("DROP SCHEMA elsewhere CASCADE");
    assert.equal((await move()).alreadyComplete, false);
  }, 180_000);

  it("resumes a move and a removal that stopped in the middle", async () => {
    // Stopped before the completion: the state stays at copying, nothing is
    // closed or recorded, and a control migration may not prune the source.
    const stopped = new Error("fixture stop");
    const failingObjects = new MemoryObjects();
    failingObjects.putIfAbsent = () => Promise.reject(stopped);
    await assert.rejects(move({ publicObjects: failingObjects }), stopped);
    const copying = await readTopologyMove(control);
    assert.equal(copying.state, "copying");
    assert.equal(copying.recordedTables, null);
    await assert.rejects(
      migrateDatabase(databases.control.url, {
        role: "control",
        initialWorkspaceRegion: "in-south",
        workspaceRegions: ["in-south", "us-east"],
      }),
      /TOPOLOGY_CUTOVER_IN_PROGRESS/u,
    );
    assert.equal((await oldTables()).skills.rows, 1);

    // Stopped after the completion, before the safety record.
    await assert.rejects(
      move({ writeSafetyState: () => Promise.reject(stopped) }),
      stopped,
    );
    const kept = await oldTables();
    assert.equal((await readTopologyMove(control)).state, "complete");
    await assert.rejects(
      completeTopologyCutover(control, "in-south", {
        sourceCommit: laterCommit,
        databaseFingerprints: {},
      }),
      /TOPOLOGY_CUTOVER_NOT_COPYING/u,
    );
    const { safety, keptTables } = await move({
      sourceRevision: { commit: laterCommit },
    });
    assert.equal(safety.cutover.sourceCommit, moveCommit);
    assert.deepEqual(await oldTables(), kept);

    // Something else depends on an old table: the removal is one transaction,
    // so it drops nothing.
    const comparison = passingComparison(safety);
    await control.query("CREATE VIEW depends_on_skills AS SELECT id FROM skills");
    await assert.rejects(removeWith(comparison), { code: "2BP01" });
    assert.deepEqual(await oldTables(), kept);
    assert.equal((await readTopologyMove(control)).removedAt, null);
    await control.query("DROP VIEW depends_on_skills");
    assert.deepEqual((await removeWith(comparison)).removed, keptTables);
  }, 180_000);
});

it("does not prune regional tables with rows before the move", async () => {
  await assert.rejects(
    migrateDatabase(databases.control.url, {
      role: "control",
      initialWorkspaceRegion: "in-south",
      workspaceRegions: ["in-south", "us-east"],
    }),
    /CONTROL_REGIONAL_TABLE_HAS_ROWS/u,
  );
  assert.equal((await oldTables()).skills.rows, 1);
}, 60_000);

it("is not called by a workflow or another command", async () => {
  const workflows = resolve(projectRoot, ".github", "workflows");
  for (const name of await readdir(workflows)) {
    const workflow = await readFile(join(workflows, name), "utf8");
    assert.doesNotMatch(workflow, /remove-old/u, name);
  }
  const { scripts } = JSON.parse(
    await readFile(resolve(projectRoot, "package.json"), "utf8"),
  );
  assert.deepEqual(
    Object.keys(scripts).filter((name) => /remove-old/u.test(scripts[name])),
    ["db:remove-old-tables:topology"],
  );
});
