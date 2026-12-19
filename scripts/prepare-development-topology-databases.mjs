#!/usr/bin/env node

import { resolve } from "node:path";
import { Pool } from "pg";
import { GLOBAL_CONTROL_TABLES } from "../packages/control-plane/dist/index.js";
import { migrateDatabase } from "../packages/db/dist/src/index.js";
import { backupProductionDatabase } from "./production-backup.mjs";
import {
  assertProductionIsolationConfigured,
  developmentInitialWorkspaceRegion,
  developmentTopologyDatabases,
  verifyDevelopmentTopologyDatabaseOwnership,
} from "./lib/development-topology-deployment.mjs";
import { verifiedDevelopmentCloudflareEnvironment } from "./lib/development-deployment.mjs";
import {
  isMain,
  requireSecretEnvironment,
  root,
} from "./lib/production-deployment.mjs";

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function relationExists(pool, relation) {
  const result = await pool.query("SELECT to_regclass($1)::text AS relation", [
    `public.${relation}`,
  ]);
  return Boolean(result.rows[0]?.relation);
}

async function baseTableNames(pool) {
  const result = await pool.query(
    `SELECT table_name
       FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
  );
  return result.rows.map((row) => row.table_name);
}

export function assertDevelopmentControlDatabaseShape(input) {
  const allowed = new Set([...GLOBAL_CONTROL_TABLES, "skillplane_schema_migrations"]);
  const unexpected = input.tableNames.filter((table) => !allowed.has(table));
  if (
    input.tableNames.length > 0 &&
    (!input.tableNames.includes("workspace_placements") || unexpected.length > 0)
  ) {
    throw new Error(
      `The development control database must be empty or already control-only; unexpected=${unexpected.join(",")}`,
    );
  }
}

export async function prepareDevelopmentTopologyDatabases(options = {}) {
  await verifiedDevelopmentCloudflareEnvironment(options);
  // Fails closed before any URL is parsed when the production identities are
  // missing, as `db:migrate:dev:topology` does.
  let databases = options.databases;
  if (!databases) {
    assertProductionIsolationConfigured();
    databases = developmentTopologyDatabases();
  }
  const controlConfirmation =
    options.confirmControlDatabase ?? argument("--confirm-control-database");
  const regionalConfirmation =
    options.confirmRegionalizeDatabase ?? argument("--confirm-regionalize-database");
  if (controlConfirmation !== databases.control.identity.database) {
    throw new Error("The exact control database name confirmation is required");
  }
  if (regionalConfirmation !== databases.cells["in-south"].identity.database) {
    throw new Error(
      "The exact India database regionalization confirmation is required",
    );
  }

  const controlPool = new Pool({
    connectionString: databases.control.url,
    application_name: "skillplane-dev-topology-control-preflight",
    max: 1,
  });
  try {
    assertDevelopmentControlDatabaseShape({
      tableNames: await baseTableNames(controlPool),
    });
  } finally {
    await controlPool.end();
  }

  const indiaPool = new Pool({
    connectionString: databases.cells["in-south"].url,
    application_name: "skillplane-dev-topology-india-preflight",
    max: 1,
  });
  let needsRegionalization;
  try {
    needsRegionalization = await relationExists(indiaPool, "authfn_users");
  } finally {
    await indiaPool.end();
  }
  let backup = null;
  if (needsRegionalization) {
    backup = await backupProductionDatabase({
      database: databases.cells["in-south"],
      passphrase: requireSecretEnvironment("SKILLPLANE_DEV_BACKUP_ENCRYPTION_KEY"),
      stateDirectory: resolve(root, ".data", "development", "topology"),
    });
  }

  const control = await migrateDatabase(databases.control.url, {
    role: "control",
    initialWorkspaceRegion: developmentInitialWorkspaceRegion,
    workspaceRegions: Object.keys(databases.cells),
  });
  const cells = {};
  for (const [regionId, database] of Object.entries(databases.cells)) {
    cells[regionId] = await migrateDatabase(database.url, { role: "regional" });
  }
  const ownership = await verifyDevelopmentTopologyDatabaseOwnership(databases);
  return {
    ok: true,
    environment: "development",
    backup,
    control,
    cells,
    ownership,
  };
}

if (isMain(import.meta.url)) {
  process.stdout.write(
    `${JSON.stringify(await prepareDevelopmentTopologyDatabases(), null, 2)}\n`,
  );
}
