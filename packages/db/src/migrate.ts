import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import { packageRoot } from "./database-url.js";

import { resolve } from "node:path";
import { physicalOwnershipPlan } from "@skillplane/control-plane/table-ownership";
import {
  assertOnlyKeptRegionalTables,
  listDatafnTables,
  readTopologyMove,
  SCHEMA_MIGRATION_LOCK,
} from "./topology-kept-tables.js";

export { physicalOwnershipPlan } from "@skillplane/control-plane/table-ownership";

const migrationsDirectory = resolve(packageRoot, "migrations");
const migrationPattern = /^\d{4}_[a-z0-9_]+\.sql$/;
const migrationRolesPattern =
  /^-- skillplane:roles=(combined|control|regional)(?:,(combined|control|regional))*$/mu;
const concurrentBuildPattern = /^-- skillplane:build-concurrently$/mu;
const createIndexPattern = /^CREATE INDEX ([a-z0-9_]+)\s+ON ([a-z0-9_]+)\b/mu;

// 0043 was shipped with immediate validation before its NOT VALID repair.
// Both versions install the same constraints; the reconciliation pass below
// validates them. Preserve the original ledger hash and accept only this exact
// historical/current pair, never an arbitrary change to an applied migration.
const placementRegionMigrationHashes = {
  id: "0043_control_placement_region_integrity_followup.sql",
  original: "c98b92689d5e4ff9276c5c28bf414f6818209f387e97d22b58f5b1a950541ed2",
  repaired: "e018ccc5c56eff432246686ea6a24b85cbda5c79bbe49fedb753159e1ce79979",
} as const;

export function migrationHashMatches(
  id: string,
  recorded: string | undefined,
  current: string,
): boolean {
  return (
    recorded === current ||
    (id === placementRegionMigrationHashes.id &&
      recorded === placementRegionMigrationHashes.original &&
      current === placementRegionMigrationHashes.repaired)
  );
}

export type MigrationRole = "combined" | "control" | "regional";

export interface Migration {
  readonly id: string;
  readonly sha256: string;
  readonly sql: string;
  readonly roles: readonly MigrationRole[];
  /** Set when an index on a live table must be built without blocking writes. */
  readonly concurrentIndex?: ConcurrentIndex;
}

export interface ConcurrentIndex {
  readonly name: string;
  readonly table: string;
  readonly sql: string;
}

export interface MigrationResult {
  readonly role: MigrationRole;
  readonly applied: readonly string[];
  readonly alreadyApplied: readonly string[];
}

export interface MigrationNotice {
  readonly migration: string;
  readonly role: MigrationRole;
  readonly message: string;
}

// Standard output carries the JSON result of the migration scripts, so notices
// go to standard error.
function reportMigrationNotice({ migration, role, message }: MigrationNotice): void {
  process.stderr.write(`[migration ${migration}] [${role}] ${message}\n`);
}

export function parseWorkspaceRegions(
  value: string | undefined,
): readonly string[] | undefined {
  return value === undefined || value.trim() === ""
    ? undefined
    : value.split(",").map((region) => region.trim());
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function readConcurrentIndex(id: string, sql: string): ConcurrentIndex | undefined {
  if (!concurrentBuildPattern.test(sql)) return undefined;
  const [, name, table] = createIndexPattern.exec(sql) ?? [];
  if (!name || !table) throw new Error(`CONCURRENT_INDEX_STATEMENT_MISSING:${id}`);
  return {
    name,
    table,
    sql: sql.replace(/^CREATE INDEX /mu, "CREATE INDEX CONCURRENTLY "),
  };
}

export async function loadMigrations(
  directory = migrationsDirectory,
): Promise<readonly Migration[]> {
  const names = (await readdir(directory))
    .filter((name) => migrationPattern.test(name))
    .sort();
  if (names.length === 0) {
    throw new Error(`No migrations found in ${directory}`);
  }
  return Promise.all(
    names.map(async (id) => {
      const sql = await readFile(resolve(directory, id), "utf8");
      const declaration = migrationRolesPattern.exec(sql)?.[0];
      const roles = declaration
        ? (declaration
            .slice("-- skillplane:roles=".length)
            .split(",") as MigrationRole[])
        : (["combined", "control", "regional"] satisfies MigrationRole[]);
      const concurrentIndex = readConcurrentIndex(id, sql);
      return {
        id,
        sha256: createHash("sha256").update(sql).digest("hex"),
        sql,
        roles,
        ...(concurrentIndex ? { concurrentIndex } : {}),
      };
    }),
  );
}

// A concurrent index build waits for every older snapshot, and a statement that
// waits for this lock holds one. Waiting in turns shorter than the server's
// one-second deadlock check lets the build of the current holder go on.
async function acquireMigrationLock(client: PoolClient): Promise<void> {
  for (;;) {
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL lock_timeout = '500ms'");
      // The session keeps this lock after the transaction ends.
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [
        SCHEMA_MIGRATION_LOCK,
      ]);
      await client.query("COMMIT");
      return;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if ((error as { code?: unknown }).code !== "55P03") throw error;
    }
  }
}

async function concurrentIndexState(
  client: PoolClient,
  { name, table }: ConcurrentIndex,
): Promise<"missing" | "invalid" | "valid"> {
  const { rows } = await client.query<{ usable: boolean; on_table: boolean }>(
    `SELECT indisvalid AND indisready AS usable,
            indrelid = to_regclass($2) AS on_table
       FROM pg_index
      WHERE indexrelid = to_regclass($1)`,
    [`public.${quoteIdentifier(name)}`, `public.${quoteIdentifier(table)}`],
  );
  const [index] = rows;
  if (!index) return "missing";
  if (!index.on_table) throw new Error(`CONCURRENT_INDEX_NAME_TAKEN:${name}`);
  return index.usable ? "valid" : "invalid";
}

// Builds the index outside a transaction, so writes to the table go on. An
// interrupted build leaves an invalid index, which the next run replaces.
// Returns false when the table does not exist yet: the migration that creates it
// is pending too, and the index is then made with it in the transaction.
async function buildIndexConcurrently(
  client: PoolClient,
  index: ConcurrentIndex,
): Promise<boolean> {
  const present = await client.query<{ relation: string | null }>(
    "SELECT to_regclass($1)::text AS relation",
    [`public.${quoteIdentifier(index.table)}`],
  );
  if (!present.rows[0]?.relation) return false;
  const state = await concurrentIndexState(client, index);
  if (state === "valid") return true;
  if (state === "invalid") {
    await client.query(
      `DROP INDEX CONCURRENTLY public.${quoteIdentifier(index.name)}`,
    );
  }
  await client.query(index.sql);
  if ((await concurrentIndexState(client, index)) !== "valid") {
    throw new Error(`CONCURRENT_INDEX_INVALID:${index.name}`);
  }
  return true;
}

async function ensureLedger(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS skillplane_schema_migrations (
      id text PRIMARY KEY,
      sha256 text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      execution_ms integer NOT NULL CHECK (execution_ms >= 0)
    )
  `);
}

// A control database may only lose regional tables that never held a row, such
// as the ones the shared early migrations create in a new database. Tables the
// move kept stay until the separate removal command drops them.
async function pruneRegionalTables(
  client: PoolClient,
  unowned: readonly string[],
): Promise<readonly string[]> {
  const move = await readTopologyMove(client);
  if (move?.state === "copying") {
    throw new Error("TOPOLOGY_CUTOVER_IN_PROGRESS");
  }
  const kept = move?.keptTables ?? [];
  // Rows that a row security policy hides must fail the check below, not make
  // the table look empty.
  await client.query("SET LOCAL row_security = off");
  const empty: string[] = [];
  for (const table of unowned) {
    if (kept.includes(table)) continue;
    const relation = `public.${quoteIdentifier(table)}`;
    const present = await client.query<{ relation: string | null }>(
      "SELECT to_regclass($1)::text AS relation",
      [relation],
    );
    if (!present.rows[0]?.relation) continue;
    await client.query(`LOCK TABLE ${relation} IN ACCESS EXCLUSIVE MODE`);
    const rows = await client.query(`SELECT 1 FROM ${relation} LIMIT 1`);
    if (rows.rows.length > 0) {
      throw new Error(`CONTROL_REGIONAL_TABLE_HAS_ROWS:${table}`);
    }
    empty.push(relation);
  }
  // Together and without CASCADE: they may refer to each other, but a table
  // that stays and refers to one of them stops the migration unchanged.
  if (empty.length > 0) await client.query(`DROP TABLE ${empty.join(", ")}`);
  await assertOnlyKeptRegionalTables(client, move);
  return kept;
}

async function enforcePhysicalOwnership(
  client: PoolClient,
  role: Exclude<MigrationRole, "combined">,
): Promise<void> {
  const plan = physicalOwnershipPlan(role, await listDatafnTables(client));
  let kept: readonly string[] = [];
  if (role === "regional") {
    await client.query(
      "DROP TRIGGER IF EXISTS audit_events_public_stats_counter_insert ON audit_events",
    );
    await client.query(
      "DROP FUNCTION IF EXISTS skillplane_increment_public_agent_skill_uses()",
    );
  }
  if (role === "control") {
    kept = await pruneRegionalTables(client, plan.unowned);
  } else {
    for (const table of plan.unowned) {
      await client.query(`DROP TABLE IF EXISTS ${quoteIdentifier(table)} CASCADE`);
    }
  }
  const expected = new Set<string>([...plan.expected, ...kept]);
  const actual = await client.query<{ table_name: string }>(
    `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
          AND table_name <> 'skillplane_schema_migrations'
        ORDER BY table_name`,
  );
  const unexpected = actual.rows
    .map((row) => row.table_name)
    .filter((table) => !expected.has(table));
  const missing = [...expected].filter(
    (table) => !actual.rows.some((row) => row.table_name === table),
  );
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(
      `DATABASE_OWNERSHIP_INVALID:${role}:unexpected=${unexpected.join(",")}:missing=${missing.join(",")}`,
    );
  }
}

export async function migrateDatabase(
  databaseUrl: string,
  options: {
    readonly role?: MigrationRole;
    readonly initialWorkspaceRegion?: string;
    readonly workspaceRegions?: readonly string[];
    readonly finalizePhysicalOwnership?: boolean;
    readonly skipRegionalAfterCutover?: boolean;
    readonly onNotice?: (notice: MigrationNotice) => void;
  } = {},
): Promise<MigrationResult> {
  const role = options.role ?? "combined";
  const onNotice = options.onNotice ?? reportMigrationNotice;
  const initialWorkspaceRegion =
    options.initialWorkspaceRegion ?? (role === "combined" ? "legacy" : undefined);
  if (
    initialWorkspaceRegion !== undefined &&
    !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(initialWorkspaceRegion)
  ) {
    throw new Error("INITIAL_WORKSPACE_REGION_INVALID");
  }
  if (
    options.workspaceRegions !== undefined &&
    (options.workspaceRegions.length === 0 ||
      new Set(options.workspaceRegions).size !== options.workspaceRegions.length ||
      options.workspaceRegions.some(
        (region) => !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(region),
      ))
  ) {
    throw new Error("WORKSPACE_REGIONS_INVALID");
  }
  if (role === "control" && initialWorkspaceRegion === undefined) {
    throw new Error("INITIAL_WORKSPACE_REGION_REQUIRED");
  }
  if (
    role === "control" &&
    initialWorkspaceRegion !== "legacy" &&
    options.workspaceRegions === undefined
  ) {
    throw new Error("WORKSPACE_REGIONS_REQUIRED");
  }
  if (
    initialWorkspaceRegion !== undefined &&
    options.workspaceRegions !== undefined &&
    !options.workspaceRegions.includes(initialWorkspaceRegion)
  ) {
    throw new Error("INITIAL_WORKSPACE_REGION_UNDECLARED");
  }
  let migrations = (await loadMigrations()).filter(
    (migration) => role === "combined" || migration.roles.includes(role),
  );
  const pool = new Pool({
    connectionString: databaseUrl,
    application_name: "skillplane-migrator",
    max: 1,
  });
  const client = await pool.connect();
  const applied: string[] = [];
  const alreadyApplied: string[] = [];
  try {
    if (initialWorkspaceRegion !== undefined) {
      await client.query(
        "SELECT set_config('skillplane.initial_workspace_region', $1, false)",
        [initialWorkspaceRegion],
      );
    }
    await acquireMigrationLock(client);
    // Regional migrations would change the old tables that the move kept, and
    // the regional role would drop the control tables beside them.
    if (
      role === "regional" ||
      (role === "combined" && !options.skipRegionalAfterCutover)
    ) {
      const move = await readTopologyMove(client);
      if (move && move.keptTables.length > 0) {
        throw new Error(`TOPOLOGY_KEPT_TABLES_REQUIRE_CONTROL_ROLE:${role}`);
      }
    }
    // Decide under the same lock used by physical ownership pruning. A caller
    // waiting behind another cutover must observe its completed state here.
    if (role === "combined" && options.skipRegionalAfterCutover) {
      const relation = await client.query<{ relation: string | null }>(
        "SELECT to_regclass('public.topology_cutover_state')::text AS relation",
      );
      if (relation.rows[0]?.relation) {
        const cutover = await client.query<{ state: string }>(
          "SELECT state FROM topology_cutover_state WHERE id = 'legacy-to-cells'",
        );
        if (cutover.rows[0]?.state === "complete") {
          migrations = migrations.filter((migration) =>
            migration.roles.includes("control"),
          );
        }
      }
    }
    await ensureLedger(client);
    const ledger = await client.query<{ id: string; sha256: string }>(
      "SELECT id, sha256 FROM skillplane_schema_migrations ORDER BY id",
    );
    const known = new Map(ledger.rows.map((row) => [row.id, row.sha256]));

    // Under the same lock, but outside the transaction below, which records the
    // migration only after its index is valid.
    const indexBuildMs = new Map<string, number>();
    for (const { id, concurrentIndex } of migrations) {
      if (!concurrentIndex || known.has(id)) continue;
      const startedAt = performance.now();
      if (await buildIndexConcurrently(client, concurrentIndex)) {
        indexBuildMs.set(id, performance.now() - startedAt);
      }
    }

    // Backfills must observe writers that commit while a migration waits for a
    // table lock, even when the connection's default isolation is stricter.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try {
      // Historical projection backfills must not race a live projector. Take
      // the same parent-before-projection lock order used by publication.
      if (
        migrations.some(
          (migration) =>
            !known.has(migration.id) &&
            [
              "0025_control_projection_ordering.sql",
              "0032_control_public_skill_heads.sql",
              "0038_multi_region_safety_hardening.sql",
              "0040_control_plane_safety_followup.sql",
            ].includes(migration.id),
        )
      ) {
        for (const table of [
          "public_skill_projection_heads",
          "public_skill_projections",
        ]) {
          const present = await client.query<{ relation: string | null }>(
            "SELECT to_regclass($1)::text AS relation",
            [table],
          );
          if (present.rows[0]?.relation)
            await client.query(
              `LOCK TABLE ${quoteIdentifier(table)} IN SHARE ROW EXCLUSIVE MODE`,
            );
        }
      }
      for (const migration of migrations) {
        const previousHash = known.get(migration.id);
        if (previousHash !== undefined) {
          if (!migrationHashMatches(migration.id, previousHash, migration.sha256)) {
            throw new Error(
              `Applied migration ${migration.id} no longer matches its recorded hash`,
            );
          }
          alreadyApplied.push(migration.id);
          continue;
        }
        const indexMs = indexBuildMs.get(migration.id);
        const startedAt = performance.now() - (indexMs ?? 0);
        // 0044 removes a seed from a fresh regional cell. A combined database
        // owns the real counter, even when it is still zero. A regional retry
        // may have already pruned the whole control table.
        const skipRegionalControlSeed =
          migration.id === "0044_regional_remove_control_seed.sql" &&
          (role === "combined" || (
            await client.query<{ relation: string | null }>(
              "SELECT to_regclass('public.public_stats_counters')::text AS relation",
            )
          ).rows[0]?.relation === null);
        let appliedAt: string | null = null;
        if (!skipRegionalControlSeed && indexMs === undefined) {
          const listener = ({ message = "" }: { message?: string | undefined }) => {
            onNotice({ migration: migration.id, role, message });
          };
          client.on("notice", listener);
          try {
            if (migration.id === "0059_control_atomic_kv.sql") {
              // Every statement in this simple-query message uses the same
              // statement_timestamp(), including the rate-limit backfill.
              // pg answers a message of several statements with one result each.
              const results: unknown = await client.query(
                `SELECT statement_timestamp()::text AS backfill_at;
${migration.sql}`,
              );
              const [first] = (Array.isArray(results) ? results : []) as readonly {
                rows: readonly { backfill_at?: unknown }[];
              }[];
              const backfillAt = first?.rows[0]?.backfill_at;
              if (typeof backfillAt !== "string") {
                throw new Error("ATOMIC_RATE_LIMIT_BACKFILL_TIME_MISSING");
              }
              appliedAt = backfillAt;
            } else {
              await client.query(migration.sql);
            }
          } finally {
            client.off("notice", listener);
          }
        }
        await client.query(
          `INSERT INTO skillplane_schema_migrations
             (id, sha256, execution_ms, applied_at)
           VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()))`,
          [
            migration.id,
            migration.sha256,
            Math.max(0, Math.round(performance.now() - startedAt)),
            appliedAt,
          ],
        );
        applied.push(migration.id);
      }
      if (role === "control" && initialWorkspaceRegion !== undefined) {
        const workspaceRegions = options.workspaceRegions ?? [initialWorkspaceRegion];
        // Disable only regions absent from the configured set. Transiently
        // disabling a retained region queues a deferred `enabled = false` row
        // image that `workspace_regions_protect_placements` rejects at commit
        // whenever that region still has placements, even though the final
        // state re-enables it. Truly removed regions that still hold placements
        // remain correctly rejected.
        await client.query(
          `UPDATE workspace_regions
              SET enabled = false, updated_at = now()
            WHERE region_id <> ALL($1::text[])`,
          [workspaceRegions],
        );
        await client.query(
          `INSERT INTO workspace_regions (region_id, enabled, updated_at)
           SELECT region_id, true, now()
             FROM unnest($1::text[]) AS region(region_id)
           ON CONFLICT (region_id)
           DO UPDATE SET enabled = true, updated_at = now()`,
          [workspaceRegions],
        );
        await client.query(
          `UPDATE workspace_placements
              SET region_id = $1, updated_at = now()
            WHERE region_id = 'legacy'`,
          [initialWorkspaceRegion],
        );
      }
      // Validate the placement region foreign keys (added NOT VALID in 0043)
      // now that the declared regions are reconciled. On a populated
      // pre-control-plane upgrade the constraint would otherwise abort mid-loop
      // when 0043 scanned placements already remapped to a not-yet-seeded
      // region. Only pending (unvalidated) constraints are scanned, so steady
      // state reruns stay cheap.
      if (role !== "regional") {
        const pendingConstraints = await client.query<{ conname: string }>(
          `SELECT conname
             FROM pg_constraint
            WHERE conrelid = to_regclass('public.workspace_placements')
              AND conname IN (
                'workspace_placements_region_id_fkey',
                'workspace_placements_moving_to_region_id_fkey'
              )
              AND NOT convalidated
            ORDER BY conname`,
        );
        for (const { conname } of pendingConstraints.rows) {
          await client.query(
            `ALTER TABLE workspace_placements VALIDATE CONSTRAINT ${quoteIdentifier(conname)}`,
          );
        }
      }
      if (role !== "combined" && options.finalizePhysicalOwnership !== false) {
        await enforcePhysicalOwnership(client, role);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    return { role, applied, alreadyApplied };
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(hashtext($1))", [SCHEMA_MIGRATION_LOCK])
      .catch(() => undefined);
    client.release();
    await pool.end();
  }
}
