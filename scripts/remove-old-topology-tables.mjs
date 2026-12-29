#!/usr/bin/env node

import { resolve } from "node:path";
import { Pool } from "pg";
import {
  assertOnlyKeptRegionalTables,
  dropKeptTables,
  readTopologyMove,
  SCHEMA_MIGRATION_LOCK,
} from "../packages/db/dist/src/index.js";
import { isMain } from "./lib/production-deployment.mjs";
import {
  assertWorkspacesPlaced,
  productionTopologyDatabases,
  topologyFingerprints,
  verifyProductionTopologyDatabaseOwnership,
} from "./lib/production-topology-safety.mjs";
import {
  assertComparisonMatchesMove,
  readTopologyComparison,
} from "./lib/topology-comparison.mjs";
import { readProductionTopology } from "./lib/topology-deployment.mjs";
import { assertTopologyRollbackProof } from "./migrate-topology-databases.mjs";

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

// Removes the regional tables that `db:migrate:topology` kept in the control
// database. A person runs it, after the independent comparison of before and
// after the move has passed; no workflow or other script may call it.
export async function removeOldTopologyTables(options = {}) {
  const path = options.comparisonPath ?? argument("--comparison");
  const { comparison, sha256 } = await readTopologyComparison(path && resolve(path));
  const manifest = options.manifest ?? (await readProductionTopology());
  const databases = options.databases ?? productionTopologyDatabases(manifest);
  const verify = () =>
    verifyProductionTopologyDatabaseOwnership(manifest, databases, {
      tlsEvidence: options.tlsEvidence,
    });
  // Before anything is dropped, every cell must hold its regional tables.
  await verify();

  const pool = new Pool({
    connectionString: databases.control.url,
    application_name: "skillplane-topology-old-table-removal",
    max: 1,
  });
  let removed;
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        SCHEMA_MIGRATION_LOCK,
      ]);
      await client.query(
        "SELECT id FROM topology_cutover_state WHERE id = 'legacy-to-cells' FOR UPDATE",
      );
      const move = await readTopologyMove(client);
      if (move?.state !== "complete" || !move.recordedTables) {
        throw new Error("TOPOLOGY_KEPT_TABLES_NOT_RECORDED");
      }
      assertComparisonMatchesMove(comparison, move, topologyFingerprints(databases));
      if (move.removedAt) {
        removed = [];
      } else {
        await assertWorkspacesPlaced(
          client,
          manifest.cells.map((cell) => cell.regionId),
        );
        await assertTopologyRollbackProof(client);
        await assertOnlyKeptRegionalTables(client, move);
        removed = await dropKeptTables(client, move, {
          sha256,
          comparedAt: comparison.comparedAt,
          before: comparison.before.sha256,
          after: comparison.after.sha256,
        });
        await assertOnlyKeptRegionalTables(client, await readTopologyMove(client));
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
  const ownership = await verify();
  return { ok: true, alreadyRemoved: removed.length === 0, removed, ownership };
}

if (isMain(import.meta.url)) {
  process.stdout.write(`${JSON.stringify(await removeOldTopologyTables(), null, 2)}\n`);
}
