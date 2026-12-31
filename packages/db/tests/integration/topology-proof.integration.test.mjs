import assert from "node:assert/strict";
import { it } from "vitest";
import {
  migrateDatabase,
  readTopologyMove,
  resolveTestDatabaseUrl,
} from "../../src/index.js";
import { Pool } from "pg";
import {
  completeTopologyCutover,
  prepareLegacyControlDatabase,
} from "../../../../scripts/migrate-topology-databases.mjs";
import { dropTestDatabase } from "./drop-database.test.support.js";

const move = {
  sourceCommit: "a".repeat(40),
  databaseFingerprints: { control: "control", cells: { "in-south": "cell" } },
};

it("rejects uncertified legacy migration evidence before completing cutover", async () => {
  const baseUrl = await resolveTestDatabaseUrl();
  const admin = new Pool({ connectionString: baseUrl, max: 1 });
  const name = `skillplane_proof_${crypto.randomUUID().replaceAll("-", "")}_test`;
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  let pool;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    await prepareLegacyControlDatabase(url.href, migrateDatabase, [
      "legacy",
      "in-south",
    ]);
    pool = new Pool({ connectionString: url.href, max: 1 });
    await pool.query(`INSERT INTO workspaces (id, workspace_id, slug, name)
      VALUES ('w', 'w', 'w', 'W')`);
    await pool.query(`INSERT INTO workspace_placements
        (workspace_id, region_id, previous_region_id, epoch, state)
      VALUES ('w', 'in-south', 'legacy', 5, 'active')`);
    await pool.query(`INSERT INTO workspace_migration_runs
        (id, workspace_id, source_region_id, target_region_id, source_epoch,
         final_epoch, status, phase, recovery_fence, evidence)
      VALUES ('run', 'w', 'legacy', 'in-south', 3, 5, 'completed', 'complete', 1,
              '{"rollbackTested":false}')`);
    await pool.query(
      "UPDATE topology_cutover_state SET state = 'copying', target_region_id = 'in-south'",
    );
    await assert.rejects(
      completeTopologyCutover(pool, "in-south", move),
      /ROLLBACK_PROOF_REQUIRED/u,
    );
    assert.equal(
      (await pool.query("SELECT state FROM topology_cutover_state")).rows[0].state,
      "copying",
    );
    await pool.query(
      `UPDATE workspace_migration_runs SET evidence = '{"rollbackTested":true}', final_epoch = 4`,
    );
    await assert.rejects(
      completeTopologyCutover(pool, "in-south", move),
      /ROLLBACK_PROOF_REQUIRED/u,
    );
    await pool.query("UPDATE workspace_migration_runs SET final_epoch = 5");
    await completeTopologyCutover(pool, "in-south", move);
    assert.equal(
      (await pool.query("SELECT state FROM topology_cutover_state")).rows[0].state,
      "complete",
    );
  } finally {
    await pool?.end();
    await dropTestDatabase(admin, name);
    await admin.end();
  }
}, 30_000);

it("applies only control migrations when refreshing a completed pruned cutover", async () => {
  const baseUrl = await resolveTestDatabaseUrl();
  const admin = new Pool({ connectionString: baseUrl, max: 1 });
  const name = `skillplane_refresh_${crypto.randomUUID().replaceAll("-", "")}_test`;
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  let control;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    await prepareLegacyControlDatabase(url.href);
    control = new Pool({ connectionString: url.href, max: 1 });
    await control.query(
      "UPDATE topology_cutover_state SET state = 'copying', target_region_id = 'in-south' WHERE id = 'legacy-to-cells'",
    );
    await completeTopologyCutover(control, "in-south", move);
    // The state after the separate removal command, which has its own tests.
    const { keptTables } = await readTopologyMove(control);
    await control.query(`BEGIN;
      DROP TABLE ${keptTables.map((table) => `"${table}"`).join(", ")};
      UPDATE topology_cutover_state
         SET kept_tables_removed_at = now(), kept_tables_comparison = '{}'::jsonb;
      COMMIT;`);
    await migrateDatabase(url.href, {
      role: "control",
      initialWorkspaceRegion: "in-south",
      workspaceRegions: ["in-south"],
    });
    assert.equal(
      (
        await control.query(
          "SELECT to_regclass('public.regional_projection_outbox') AS relation",
        )
      ).rows[0].relation,
      null,
    );
    // Simulate a pending regional ALTER TABLE after physical ownership pruning.
    await control.query(
      "DELETE FROM skillplane_schema_migrations WHERE id = '0039_regional_generation_safety_hardening.sql'",
    );
    await assert.rejects(
      migrateDatabase(url.href, { role: "combined", finalizePhysicalOwnership: false }),
      /regional_projection_outbox/,
    );
    await prepareLegacyControlDatabase(url.href, migrateDatabase, [
      "legacy",
      "in-south",
    ]);
    // Another executor finishes cutover while this one waits for the schema
    // lock. The role decision must be made after that wait, not before it.
    const blocker = await control.connect();
    let retry;
    try {
      await blocker.query(
        "SELECT pg_advisory_lock(hashtext('skillplane-schema-migrations-v1'))",
      );
      await blocker.query(
        `UPDATE topology_cutover_state
            SET state = 'copying', kept_tables = NULL, kept_tables_removed_at = NULL
          WHERE id = 'legacy-to-cells'`,
      );
      retry = prepareLegacyControlDatabase(url.href, migrateDatabase, [
        "legacy",
        "in-south",
      ]);
      // Attach immediately so an unexpected early failure is not unhandled.
      let retryFailure;
      retry.catch((error) => {
        retryFailure = { error };
      });
      const deadline = Date.now() + 5000;
      for (;;) {
        const waiting = await admin.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND application_name = 'skillplane-migrator' AND query LIKE '%pg_try_advisory_lock%'",
          [name],
        );
        if (retryFailure) throw retryFailure.error;
        if (waiting.rows.length) break;
        if (Date.now() >= deadline)
          throw new Error("Migration did not wait for schema lock");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await blocker.query(
        "UPDATE topology_cutover_state SET state = 'complete' WHERE id = 'legacy-to-cells'",
      );
    } finally {
      await blocker.query(
        "SELECT pg_advisory_unlock(hashtext('skillplane-schema-migrations-v1'))",
      );
      blocker.release();
    }
    await retry;
    const pending = await control.query(
      "SELECT id FROM skillplane_schema_migrations WHERE id = '0039_regional_generation_safety_hardening.sql'",
    );
    assert.equal(pending.rows.length, 0);
    assert.equal(
      (
        await control.query(
          "SELECT state FROM topology_cutover_state WHERE id = 'legacy-to-cells'",
        )
      ).rows[0].state,
      "complete",
    );
  } finally {
    await control?.end();
    await dropTestDatabase(admin, name);
    await admin.end();
  }
}, 30000);
