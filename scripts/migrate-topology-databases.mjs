#!/usr/bin/env node
import { createR2ConditionalWriter } from "./lib/r2-conditional-create.mjs";

import { dirname } from "node:path";
import {
  backfillLegacyPublicSkillProjections,
  migrateLegacyWorkspaceBatch,
} from "../packages/control-plane/dist/index.js";
import {
  assertOnlyKeptRegionalTables,
  closeRegionalTables,
  migrateDatabase,
  readTopologyMove,
  recordCompletedMove,
} from "../packages/db/dist/src/index.js";
import { GLOBAL_CONTROL_TABLES } from "../packages/control-plane/dist/table-ownership.js";
import { Pool } from "pg";
import {
  isMain,
  productionBucket,
  requireCleanSourceRevision,
  requireEnvironment,
  requireSecretEnvironment,
} from "./lib/production-deployment.mjs";
import {
  assertRecentTopologyBackups,
  productionTopologyDatabases,
  topologyBackupStatePath,
  topologyFingerprints,
  verifyProductionTopologyDatabaseOwnership,
  writeTopologyMigrationSafetyState,
} from "./lib/production-topology-safety.mjs";
import { backupProductionDatabase } from "./production-backup.mjs";
import { readProductionTopology } from "./lib/topology-deployment.mjs";
import {
  requireBucketName,
  WranglerR2MigrationStore,
} from "./lib/wrangler-r2-migration-store.mjs";

function regionBucketEnvironment(regionId) {
  return `SKILLPLANE_CELL_${regionId.replaceAll("-", "_").toUpperCase()}_BUCKET`;
}

export function assertDistinctTopologyCutoverBuckets(
  legacyBucketName,
  initialCellBucketName,
  additionalBucketNames = [],
) {
  const names = [legacyBucketName, initialCellBucketName, ...additionalBucketNames];
  if (new Set(names).size !== names.length) {
    throw new Error("Legacy, public, and regional topology buckets must be distinct");
  }
  return { legacyBucketName, initialCellBucketName };
}

export async function prepareLegacyControlDatabase(
  databaseUrl,
  migrate = migrateDatabase,
  workspaceRegions = ["legacy"],
) {
  // Source-side migrations are required before the first cutover. Select only
  // control migrations after completion while holding the migrator/pruning lock.
  await migrate(databaseUrl, {
    role: "combined",
    initialWorkspaceRegion: "legacy",
    finalizePhysicalOwnership: false,
    skipRegionalAfterCutover: true,
  });
  return migrate(databaseUrl, {
    role: "control",
    initialWorkspaceRegion: "legacy",
    workspaceRegions,
    finalizePhysicalOwnership: false,
  });
}

async function prepareRegionalDatabase(databaseUrl, regionId) {
  await migrateDatabase(databaseUrl, {
    role: "regional",
    finalizePhysicalOwnership: false,
  });
  const pool = new Pool({
    connectionString: databaseUrl,
    application_name: `skillplane-topology-cell-safety-${regionId}`,
    max: 1,
  });
  try {
    for (const table of GLOBAL_CONTROL_TABLES) {
      const relation = await pool.query("SELECT to_regclass($1)::text AS relation", [
        `public.${table}`,
      ]);
      if (!relation.rows[0]?.relation) continue;
      const rows = await pool.query(`SELECT 1 FROM "${table}" LIMIT 1`);
      if (rows.rowCount !== 0) {
        throw new Error(`TOPOLOGY_CELL_GLOBAL_DATA_PRESENT:${regionId}:${table}`);
      }
    }
  } finally {
    await pool.end();
  }
  return migrateDatabase(databaseUrl, { role: "regional" });
}

export async function backupTopologyDatabases(databases, options = {}) {
  const backup = options.backupDatabase ?? backupProductionDatabase;
  const passphrase =
    options.passphrase ?? requireSecretEnvironment("SKILLPLANE_BACKUP_ENCRYPTION_KEY");
  const control = await backup({
    database: databases.control,
    passphrase,
    stateDirectory: dirname(topologyBackupStatePath()),
  });
  const cells = {};
  for (const [regionId, database] of Object.entries(databases.cells)) {
    cells[regionId] = await backup({
      database,
      passphrase,
      stateDirectory: dirname(topologyBackupStatePath(regionId)),
    });
  }
  return assertRecentTopologyBackups({ control, cells }, databases);
}

export async function assertTopologyRollbackProof(control) {
  const unverified = await control.query(
    `SELECT placement.workspace_id FROM workspace_placements placement
     WHERE placement.previous_region_id = 'legacy'
     AND NOT EXISTS (SELECT 1 FROM workspace_migration_runs run
       WHERE run.workspace_id = placement.workspace_id
       AND run.source_region_id = 'legacy' AND run.target_region_id = placement.region_id
       AND run.final_epoch = placement.epoch AND run.status = 'completed'
       AND run.evidence->>'rollbackTested' = 'true') LIMIT 1`,
  );
  if (unverified.rows.length > 0)
    throw new Error("TOPOLOGY_CUTOVER_ROLLBACK_PROOF_REQUIRED");
}

// Checks the copy and, in one transaction, closes the old tables for writing,
// records exactly which ones stay, and marks the cutover complete. The old
// tables are removed only by scripts/remove-old-topology-tables.mjs.
export async function completeTopologyCutover(controlPool, targetRegionId, move) {
  const client = await controlPool.connect();
  try {
    // The checks must see what was committed while this waited for its locks.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const keptTables = await closeRegionalTables(client);
    const state = await client.query(
      `SELECT state
         FROM topology_cutover_state
        WHERE id = 'legacy-to-cells'
        FOR UPDATE`,
    );
    if (state.rows[0]?.state !== "copying") {
      throw new Error("TOPOLOGY_CUTOVER_NOT_COPYING");
    }
    const incomplete = await client.query(
      `SELECT count(*)::text AS count
         FROM workspaces workspace
         LEFT JOIN workspace_placements placement
           ON placement.workspace_id = workspace.id
        WHERE placement.workspace_id IS NULL
           OR placement.state <> 'active'
           OR placement.region_id <> $1`,
      [targetRegionId],
    );
    if (incomplete.rows[0]?.count !== "0") {
      throw new Error("TOPOLOGY_CUTOVER_PLACEMENTS_INCOMPLETE");
    }
    await assertTopologyRollbackProof(client);
    await recordCompletedMove(client, {
      targetRegionId,
      sourceCommit: move.sourceCommit,
      databaseFingerprints: move.databaseFingerprints,
      keptTables,
    });
    await assertOnlyKeptRegionalTables(client, await readTopologyMove(client));
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function migrateTopologyDatabases(options = {}) {
  const manifest = options.manifest ?? (await readProductionTopology());
  const sourceRevision = options.sourceRevision ?? requireCleanSourceRevision();
  const databases =
    options.databases ??
    productionTopologyDatabases(manifest, {
      controlDatabaseUrl: options.controlDatabaseUrl,
      cells: options.cells,
      productionDatabase: options.productionDatabase,
    });
  const initialWorkspaceRegion = manifest.cells[0]?.regionId;
  if (!initialWorkspaceRegion) {
    throw new Error("The topology must declare an initial workspace cell");
  }
  const topologyBuckets = {
    legacy: requireBucketName(
      options.legacyBucketName ??
        process.env.SKILLPLANE_LEGACY_BUCKET ??
        productionBucket,
      "SKILLPLANE_LEGACY_BUCKET",
    ),
    public: requireBucketName(
      options.publicBucketName ??
        process.env.SKILLPLANE_PUBLIC_BUCKET ??
        "skillplane-public-bundles",
      "SKILLPLANE_PUBLIC_BUCKET",
    ),
    cells: Object.fromEntries(
      manifest.cells.map((cell) => [
        cell.regionId,
        requireBucketName(
          options.cellBucketNames?.[cell.regionId] ??
            (cell.regionId === initialWorkspaceRegion
              ? options.initialCellBucketName
              : undefined) ??
            requireEnvironment(regionBucketEnvironment(cell.regionId)),
          regionBucketEnvironment(cell.regionId),
        ),
      ]),
    ),
  };
  assertDistinctTopologyCutoverBuckets(
    topologyBuckets.legacy,
    topologyBuckets.cells[initialWorkspaceRegion],
    [
      topologyBuckets.public,
      ...Object.entries(topologyBuckets.cells)
        .filter(([regionId]) => regionId !== initialWorkspaceRegion)
        .map(([, name]) => name),
    ],
  );
  // Validate atomic publication credentials before any schema/data mutation.
  const publicObjects =
    options.publicObjects ??
    new WranglerR2MigrationStore(topologyBuckets.public, {
      conditionalWriter: createR2ConditionalWriter(),
    });
  // Capture and verify every database before the first schema or data mutation.
  // The resulting digests are bound into the exact-commit migration evidence.
  const backups = await backupTopologyDatabases(databases, {
    backupDatabase: options.backupDatabase,
    passphrase: options.backupPassphrase,
  });
  const controlUrl = databases.control.url;
  const cellUrls = Object.fromEntries(
    manifest.cells.map((cell) => [cell.regionId, databases.cells[cell.regionId].url]),
  );

  const cells = {};
  for (const cell of manifest.cells) {
    cells[cell.regionId] = await prepareRegionalDatabase(
      cellUrls[cell.regionId],
      cell.regionId,
    );
  }

  await prepareLegacyControlDatabase(controlUrl, migrateDatabase, [
    "legacy",
    ...manifest.cells.map((cell) => cell.regionId),
  ]);
  const controlPool = new Pool({
    connectionString: controlUrl,
    application_name: "skillplane-topology-cutover-control",
    max: 3,
  });
  const targetPool = new Pool({
    connectionString: cellUrls[initialWorkspaceRegion],
    application_name: "skillplane-topology-cutover-target",
    max: 3,
  });
  let cutover;
  let projection;
  let alreadyComplete = false;
  let move;
  try {
    const current = await readTopologyMove(controlPool);
    if (current?.state === "complete") {
      // A repeated move or a later release: nothing is copied, and the old
      // tables stay as the completed move left them.
      await assertTopologyRollbackProof(controlPool);
      alreadyComplete = true;
    } else {
      const started = await controlPool.query(
        `UPDATE topology_cutover_state
            SET state = 'copying', target_region_id = $1,
                started_at = COALESCE(started_at, now()),
                completed_at = NULL, updated_at = now()
          WHERE id = 'legacy-to-cells' AND state <> 'complete'`,
        [initialWorkspaceRegion],
      );
      if (started.rowCount !== 1) throw new Error("TOPOLOGY_CUTOVER_START_CONFLICT");
      const cutoverBuckets = assertDistinctTopologyCutoverBuckets(
        topologyBuckets.legacy,
        topologyBuckets.cells[initialWorkspaceRegion],
        [topologyBuckets.public],
      );
      const sourceObjects =
        options.sourceObjects ??
        new WranglerR2MigrationStore(cutoverBuckets.legacyBucketName);
      const regionalObjects =
        options.regionalObjects ??
        new WranglerR2MigrationStore(cutoverBuckets.initialCellBucketName);
      cutover = await migrateLegacyWorkspaceBatch({
        control: controlPool,
        source: controlPool,
        target: targetPool,
        sourceObjects,
        targetObjects: regionalObjects,
        targetRegionId: initialWorkspaceRegion,
      });
      projection = await backfillLegacyPublicSkillProjections({
        control: controlPool,
        regional: targetPool,
        regionalObjects,
        publicObjects,
        regionId: initialWorkspaceRegion,
      });
      await completeTopologyCutover(controlPool, initialWorkspaceRegion, {
        sourceCommit: sourceRevision.commit,
        databaseFingerprints: topologyFingerprints(databases),
      });
    }
    move = await readTopologyMove(controlPool);
  } finally {
    await Promise.allSettled([controlPool.end(), targetPool.end()]);
  }

  const control = await migrateDatabase(controlUrl, {
    role: "control",
    initialWorkspaceRegion,
    workspaceRegions: manifest.cells.map((cell) => cell.regionId),
  });
  await verifyProductionTopologyDatabaseOwnership(manifest, databases, {
    tlsEvidence: options.tlsEvidence,
  });
  const writeSafetyState =
    options.writeSafetyState ?? writeTopologyMigrationSafetyState;
  const safety = await writeSafetyState({
    sourceRevision,
    manifest,
    databases,
    backups,
    buckets: {
      accountId: requireEnvironment("CLOUDFLARE_ACCOUNT_ID"),
      legacy: topologyBuckets.legacy,
      public: topologyBuckets.public,
      cells: topologyBuckets.cells,
    },
    control,
    cells,
    cutoverComplete: true,
    move,
  });
  return {
    ok: true,
    control,
    cells,
    cutover: cutover ?? { migrated: [], verifiedExisting: [] },
    projection: projection ?? { projected: 0, reconciledWorkspaces: 0 },
    alreadyComplete,
    keptTables: move.keptTables,
    keptTablesRemovedAt: move.removedAt,
    safety,
  };
}

if (isMain(import.meta.url)) {
  process.stdout.write(
    `${JSON.stringify(await migrateTopologyDatabases(), null, 2)}\n`,
  );
}
