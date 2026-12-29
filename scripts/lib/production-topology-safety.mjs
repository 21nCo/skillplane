import { resolve } from "node:path";
import { Pool } from "pg";
import {
  GLOBAL_CONTROL_TABLES,
  REGIONAL_WORKSPACE_TABLES,
} from "../../packages/control-plane/dist/table-ownership.js";
import {
  assertOnlyKeptRegionalTables,
  readTopologyMove,
  TOPOLOGY_CUTOVER_ID,
} from "../../packages/db/dist/src/topology-kept-tables.js";
import { destinationKey, driverDestination } from "./driver-destination.mjs";
import {
  parseDirectPostgresUrl,
  postgresTlsEvidence,
  productionDatabase,
  productionStateDirectory,
  readJson,
  requireEnvironment,
  sha256,
  writeJsonAtomic,
} from "./production-deployment.mjs";

const backupMaximumAge = 24 * 60 * 60 * 1000;
const migrationMaximumAge = 2 * 60 * 60 * 1000;

export const topologyMigrationStatePath = resolve(
  productionStateDirectory,
  "topology-migration.json",
);

export function topologyBackupStatePath(regionId) {
  if (regionId && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(regionId)) {
    throw new Error("Topology backup region is invalid");
  }
  return resolve(
    productionStateDirectory,
    "topology-backups",
    regionId ? "cells" : "control",
    ...(regionId ? [regionId] : []),
    "backup.json",
  );
}

export function topologyCellEnvironment(regionId, suffix) {
  return `SKILLPLANE_CELL_${regionId.replaceAll("-", "_").toUpperCase()}_${suffix}`;
}

export function topologyFingerprints(databases) {
  return {
    control: databases.control.fingerprint,
    cells: Object.fromEntries(
      Object.entries(databases.cells).map(([regionId, database]) => [
        regionId,
        database.fingerprint,
      ]),
    ),
  };
}

// A fingerprint is made from the address, so it only identifies the database
// when the driver connects there. Its parameters and PGPORT can move it.
function topologyDatabase(url, name) {
  const database = parseDirectPostgresUrl(url, name);
  if (
    destinationKey(driverDestination(database.url)) !==
    destinationKey(database.identity)
  ) {
    throw new Error(
      `${name} connects somewhere other than its URL host, port, and database`,
    );
  }
  return database;
}

export function productionTopologyDatabases(manifest, options = {}) {
  const control = topologyDatabase(
    options.controlDatabaseUrl ?? requireEnvironment("SKILLPLANE_CONTROL_DATABASE_URL"),
    "SKILLPLANE_CONTROL_DATABASE_URL",
  );
  const canonical = options.productionDatabase ?? productionDatabase();
  if (canonical.fingerprint !== control.fingerprint) {
    throw new Error(
      "SKILLPLANE_PRODUCTION_DATABASE_URL must identify the topology control database",
    );
  }
  const cells = Object.fromEntries(
    manifest.cells.map((cell) => {
      const environment = topologyCellEnvironment(cell.regionId, "DATABASE_URL");
      return [
        cell.regionId,
        topologyDatabase(
          options.cells?.[cell.regionId] ?? requireEnvironment(environment),
          environment,
        ),
      ];
    }),
  );
  const all = [control, ...Object.values(cells)];
  if (new Set(all.map((database) => database.fingerprint)).size !== all.length) {
    throw new Error("Control and cell databases must be distinct");
  }
  return { control, cells };
}

export function assertRecentTopologyBackup(backup, database, now = Date.now()) {
  const createdAt = Date.parse(backup?.createdAt);
  if (
    backup?.ok !== true ||
    backup.databaseFingerprint !== database.fingerprint ||
    backup.restoreListVerified !== true ||
    typeof backup.encryptedSha256 !== "string" ||
    !Number.isFinite(createdAt) ||
    now - createdAt < 0 ||
    now - createdAt > backupMaximumAge
  ) {
    throw new Error("A recent verified backup of every topology database is required");
  }
  return backup;
}

export function assertRecentTopologyBackups(backups, databases, now = Date.now()) {
  const control = assertRecentTopologyBackup(backups?.control, databases.control, now);
  const cells = Object.fromEntries(
    Object.entries(databases.cells).map(([regionId, database]) => [
      regionId,
      assertRecentTopologyBackup(backups?.cells?.[regionId], database, now),
    ]),
  );
  if (Object.keys(backups?.cells ?? {}).length !== Object.keys(cells).length) {
    throw new Error("Topology backup evidence contains an unexpected cell set");
  }
  return { control, cells };
}

function backupEvidence(backups) {
  const evidence = (backup) => ({
    sha256: backup.encryptedSha256,
    createdAt: backup.createdAt,
  });
  return {
    control: evidence(backups.control),
    cells: Object.fromEntries(
      Object.entries(backups.cells).map(([regionId, backup]) => [
        regionId,
        evidence(backup),
      ]),
    ),
  };
}

function bucketEvidence(manifest, buckets) {
  const regions = manifest.cells.map((cell) => cell.regionId).sort();
  const names = [buckets?.public, ...regions.map((region) => buckets?.cells?.[region])];
  if (
    !/^[a-f0-9]{32}$/u.test(buckets?.accountId ?? "") ||
    JSON.stringify(Object.keys(buckets?.cells ?? {}).sort()) !==
      JSON.stringify(regions) ||
    names.some(
      (name) =>
        typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(name),
    ) ||
    new Set(names).size !== names.length
  )
    throw new Error("Topology bucket identities must match the complete resource set");
  return {
    accountId: buckets.accountId,
    public: buckets.public,
    cells: Object.fromEntries(regions.map((region) => [region, buckets.cells[region]])),
  };
}

export function createTopologyMigrationSafetyState(input) {
  return {
    schemaVersion: 3,
    ok: true,
    createdAt: input.createdAt ?? new Date().toISOString(),
    applicationCommit: input.sourceRevision.commit,
    topologySha256: sha256(JSON.stringify(input.manifest)),
    databaseFingerprints: topologyFingerprints(input.databases),
    bucketIdentities: bucketEvidence(input.manifest, input.buckets),
    backups: backupEvidence(input.backups),
    controlRole: input.control.role,
    cellRoles: Object.fromEntries(
      Object.entries(input.cells).map(([regionId, result]) => [regionId, result.role]),
    ),
    cutoverComplete: input.cutoverComplete,
    // The move itself. A later release writes its own applicationCommit above,
    // while the comparison of before and after stays bound to these values.
    ...(input.move
      ? {
          cutover: {
            id: TOPOLOGY_CUTOVER_ID,
            completedAt: input.move.completedAt,
            sourceCommit: input.move.sourceCommit,
            databaseFingerprints: input.move.databaseFingerprints,
          },
        }
      : {}),
  };
}

export function assertRecentTopologyMigrationState(input) {
  const { state, backups, manifest, databases, sourceRevision } = input;
  const now = input.now ?? Date.now();
  const createdAt = Date.parse(state?.createdAt);
  const expectedFingerprints = topologyFingerprints(databases);
  const expectedCells = Object.fromEntries(
    manifest.cells.map((cell) => [cell.regionId, "regional"]),
  );
  if (
    state?.schemaVersion !== 3 ||
    state.ok !== true ||
    state.applicationCommit !== sourceRevision.commit ||
    state.topologySha256 !== sha256(JSON.stringify(manifest)) ||
    JSON.stringify(state.databaseFingerprints) !==
      JSON.stringify(expectedFingerprints) ||
    JSON.stringify(state.backups) !== JSON.stringify(backupEvidence(backups)) ||
    JSON.stringify(state.bucketIdentities) !==
      JSON.stringify(bucketEvidence(manifest, input.buckets)) ||
    state.controlRole !== "control" ||
    JSON.stringify(state.cellRoles) !== JSON.stringify(expectedCells) ||
    state.cutoverComplete !== true ||
    !Number.isFinite(createdAt) ||
    now - createdAt < 0 ||
    now - createdAt > migrationMaximumAge
  ) {
    throw new Error(
      "Topology migration safety evidence is stale or does not match this commit and resource set",
    );
  }
  return state;
}

// Reads one database in a single snapshot, so that a removal of the old tables
// that commits meanwhile is seen completely or not at all.
async function inspectDatabase(database, applicationName, tlsEvidence, inspect) {
  const pool = new Pool({
    connectionString: database.url,
    application_name: applicationName,
    max: 1,
    connectionTimeoutMillis: 10_000,
  });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const ssl = await client.query(
        "SELECT ssl, version, cipher, bits FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
      );
      const result = await client.query(
        `SELECT table_name
           FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
          ORDER BY table_name`,
      );
      const tables = new Set(result.rows.map((row) => row.table_name));
      const tls = await tlsEvidence(client, ssl.rows[0]);
      const details = await inspect(client, tables);
      await client.query("COMMIT");
      return { tableCount: tables.size, ...details, tls };
    } finally {
      // Closes the connection, and with it a transaction that an error left open.
      client.release(true);
    }
  } finally {
    await pool.end();
  }
}

function requireTables(tables, required, label) {
  for (const table of required) {
    if (!tables.has(table)) throw new Error(`${label}_TABLE_MISSING:${table}`);
  }
}

function forbidTables(tables, forbidden, label) {
  for (const table of forbidden) {
    if (tables.has(table)) throw new Error(`${label}_TABLE_PRESENT:${table}`);
  }
}

export async function assertWorkspacesPlaced(client, allowedRegions) {
  const placements = await client.query(
    `SELECT count(*)::integer AS count
       FROM workspaces AS workspace
       LEFT JOIN workspace_placements AS placement
         ON placement.workspace_id = workspace.id
      WHERE placement.workspace_id IS NULL
         OR placement.state <> 'active'
         OR NOT (placement.region_id = ANY($1::text[]))`,
    [allowedRegions],
  );
  if (Number(placements.rows[0]?.count ?? 0) !== 0) {
    throw new Error("TOPOLOGY_WORKSPACE_PLACEMENT_INVALID");
  }
}

// The control database holds no regional table, except the old tables that the
// move recorded: those must all be there, closed for writing, until
// `db:remove-old-tables:topology` has dropped them.
export async function verifyProductionTopologyDatabaseOwnership(
  manifest,
  databases,
  options = {},
) {
  const tlsEvidence = options.tlsEvidence ?? postgresTlsEvidence;
  const allowedRegions = manifest.cells.map((cell) => cell.regionId);
  const control = await inspectDatabase(
    databases.control,
    "skillplane-production-topology-control-preflight",
    tlsEvidence,
    async (client, tables) => {
      requireTables(tables, GLOBAL_CONTROL_TABLES, "CONTROL");
      const move = await readTopologyMove(client);
      await assertOnlyKeptRegionalTables(client, move);
      const cutover = await client.query(
        `SELECT state, target_region_id
           FROM topology_cutover_state
          WHERE id = 'legacy-to-cells'`,
      );
      if (
        cutover.rows[0]?.state !== "complete" ||
        !allowedRegions.includes(cutover.rows[0]?.target_region_id)
      ) {
        throw new Error("TOPOLOGY_CUTOVER_INCOMPLETE");
      }
      await assertWorkspacesPlaced(client, allowedRegions);
      return { keptTableCount: move?.keptTables.length ?? 0 };
    },
  );

  const cells = {};
  for (const { regionId } of manifest.cells) {
    cells[regionId] = await inspectDatabase(
      databases.cells[regionId],
      `skillplane-production-topology-${regionId}-preflight`,
      tlsEvidence,
      (_client, tables) => {
        requireTables(tables, REGIONAL_WORKSPACE_TABLES, `CELL_${regionId}`);
        forbidTables(tables, GLOBAL_CONTROL_TABLES, `CELL_${regionId}`);
      },
    );
  }
  return { control, cells };
}

export async function readAndAssertTopologySafety(input) {
  const now = input.now ?? Date.now();
  const backups = assertRecentTopologyBackups(
    input.backups ?? {
      control: await readJson(topologyBackupStatePath()),
      cells: Object.fromEntries(
        await Promise.all(
          input.manifest.cells.map(async (cell) => [
            cell.regionId,
            await readJson(topologyBackupStatePath(cell.regionId)),
          ]),
        ),
      ),
    },
    input.databases,
    now,
  );
  const state = assertRecentTopologyMigrationState({
    state: input.state ?? (await readJson(topologyMigrationStatePath)),
    backups,
    manifest: input.manifest,
    databases: input.databases,
    buckets: input.buckets,
    sourceRevision: input.sourceRevision,
    now,
  });
  const ownership = await verifyProductionTopologyDatabaseOwnership(
    input.manifest,
    input.databases,
  );
  return { backups, migration: state, ownership };
}

export async function writeTopologyMigrationSafetyState(input) {
  const state = createTopologyMigrationSafetyState(input);
  await writeJsonAtomic(topologyMigrationStatePath, state, { mode: 0o600 });
  return state;
}
