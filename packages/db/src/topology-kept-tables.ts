import { setTimeout as delay } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import { physicalOwnershipPlan } from "@skillplane/control-plane/table-ownership";

type Queryable = Pick<Pool | PoolClient, "query">;

const writeGuard = "refuse_kept_table_write";
// Logical replication fires no statement trigger, so rows have their own guard.
const rowWriteGuard = "refuse_kept_table_row_write";
const writeGuardFunction = "skillplane_refuse_kept_table_write";

export const TOPOLOGY_CUTOVER_ID = "legacy-to-cells";

// Held by every schema migration, by the completion of the move and by the
// removal of the old tables, so none of them sees another one half done.
export const SCHEMA_MIGRATION_LOCK = "skillplane-schema-migrations-v1";
const lockRetryMs = 100;

/**
 * Takes the lock for the session, or for the current transaction. It asks again
 * and again instead of waiting inside a statement: the holder may be building an
 * index concurrently, which waits for every older snapshot, and a waiting
 * statement holds one. A transaction must be READ COMMITTED and hold no snapshot
 * yet. The lock's name stands in the text: with a parameter, the driver leaves a
 * portal open that keeps the snapshot of each attempt until the transaction ends.
 * The connection's own lock_timeout limits the whole wait; 0 means no limit.
 */
export async function acquireSchemaMigrationLock(
  client: PoolClient,
  scope: "session" | "transaction",
): Promise<void> {
  const attempt =
    scope === "session" ? "pg_try_advisory_lock" : "pg_try_advisory_xact_lock";
  const startedAt = performance.now();
  for (;;) {
    const { rows } = await client.query<{ acquired: boolean; limit_ms: number }>(
      `SELECT ${attempt}(hashtext('${SCHEMA_MIGRATION_LOCK}')) AS acquired,
              (SELECT setting::integer FROM pg_settings WHERE name = 'lock_timeout')
                AS limit_ms`,
    );
    const [answer] = rows;
    if (!answer) throw new Error("SCHEMA_MIGRATION_LOCK_UNANSWERED");
    if (answer.acquired) return;
    const left =
      answer.limit_ms > 0
        ? answer.limit_ms - (performance.now() - startedAt)
        : lockRetryMs;
    if (left <= 0) {
      throw Object.assign(
        new Error("Schema migration lock not available within lock_timeout"),
        { code: "55P03" },
      );
    }
    await delay(Math.min(left, lockRetryMs));
  }
}

export interface TopologyDatabaseFingerprints {
  readonly control: string;
  readonly cells: Readonly<Record<string, string>>;
}

export interface TopologyMove {
  readonly state: "inactive" | "copying" | "complete";
  readonly completedAt: string | null;
  readonly sourceCommit: string | null;
  readonly databaseFingerprints: TopologyDatabaseFingerprints | null;
  /** Every table the move kept, also after their removal; null if it kept none. */
  readonly recordedTables: readonly string[] | null;
  /** The tables that must still be there: empty before the move and after the removal. */
  readonly keptTables: readonly string[];
  readonly removedAt: string | null;
}

interface TopologyMoveRecord {
  readonly state: TopologyMove["state"];
  readonly completed_at?: string | null;
  readonly source_commit?: string | null;
  readonly database_fingerprints?: TopologyDatabaseFingerprints | null;
  readonly kept_tables?: readonly string[] | null;
  readonly kept_tables_removed_at?: string | null;
}

function publicTable(name: string): string {
  return `public."${name.replaceAll('"', '""')}"`;
}

function isoTimestamp(value: string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * Reads the move from the control database. The row is read as JSON so that a
 * database from before migration 0068 reports a move without kept tables
 * instead of failing on a missing column.
 */
export async function readTopologyMove(
  client: Queryable,
): Promise<TopologyMove | null> {
  const relation = await client.query<{ relation: string | null }>(
    "SELECT to_regclass('public.topology_cutover_state')::text AS relation",
  );
  if (!relation.rows[0]?.relation) return null;
  const result = await client.query<{ record: TopologyMoveRecord }>(
    `SELECT to_jsonb(cutover) AS record
       FROM public.topology_cutover_state AS cutover
      WHERE id = $1`,
    [TOPOLOGY_CUTOVER_ID],
  );
  const record = result.rows[0]?.record;
  if (!record) return null;
  const recordedTables = record.kept_tables ?? null;
  const removedAt = isoTimestamp(record.kept_tables_removed_at);
  return {
    state: record.state,
    completedAt: isoTimestamp(record.completed_at),
    sourceCommit: record.source_commit ?? null,
    databaseFingerprints: record.database_fingerprints ?? null,
    recordedTables,
    keptTables: recordedTables && !removedAt ? recordedTables : [],
    removedAt,
  };
}

async function publicTables(client: Queryable): Promise<readonly string[]> {
  const result = await client.query<{ table_name: string }>(
    `SELECT table_name
       FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
  );
  return result.rows.map((row) => row.table_name);
}

/** Dynamic DataFn tables: internal ones and those with a namespace column. */
export async function listDatafnTables(client: Queryable): Promise<readonly string[]> {
  const result = await client.query<{ table_name: string }>(
    `SELECT table_name
         FROM information_schema.tables AS candidate
        WHERE table_schema = 'public'
          AND table_type = 'BASE TABLE'
          AND (
            left(table_name, 9) = '__datafn_'
            OR EXISTS (
              SELECT 1
                FROM information_schema.columns AS column_definition
               WHERE column_definition.table_schema = candidate.table_schema
                 AND column_definition.table_name = candidate.table_name
                 AND column_definition.column_name = '__ns'
            )
          )
        ORDER BY table_name`,
  );
  return result.rows.map((row) => row.table_name);
}

/** The regional tables that are in the control database right now. */
export async function listRegionalTablesInControl(
  client: Queryable,
): Promise<readonly string[]> {
  const present = new Set(await publicTables(client));
  const plan = physicalOwnershipPlan("control", await listDatafnTables(client));
  return plan.unowned.filter((table) => present.has(table)).sort();
}

/**
 * Refuses a control database that lost a kept table or where one can be
 * written to. Inheritance and partitions may not reach outside the kept tables:
 * a child takes writes of its own and a partition goes with its parent, and a
 * write to a parent changes rows of its children without firing their guard.
 */
export async function assertKeptTablesClosed(
  client: Queryable,
  kept: readonly string[],
): Promise<void> {
  if (kept.length === 0) return;
  const tables = await publicTables(client);
  const missing = kept.find((table) => !tables.includes(table));
  if (missing) throw new Error(`CONTROL_KEPT_TABLE_MISSING:${missing}`);
  // tgtype 62: BEFORE, per statement, for INSERT, DELETE, UPDATE and TRUNCATE.
  // tgtype 31: BEFORE, per row, for INSERT, DELETE and UPDATE; a partitioned
  // table (relkind 'p') holds no rows of its own.
  // tgenabled 'A': also when replication triggers are switched off.
  const guarded = await client.query<{ table_name: string }>(
    `SELECT relation.relname AS table_name
       FROM pg_trigger AS guard
       JOIN pg_class AS relation ON relation.oid = guard.tgrelid
      WHERE relation.relnamespace = 'public'::regnamespace
        AND guard.tgfoid = to_regproc($3)
        AND guard.tgenabled = 'A'
        AND ((guard.tgname = $1 AND guard.tgtype = 62)
             OR (guard.tgname = $2 AND guard.tgtype = 31))
      GROUP BY relation.oid, relation.relname, relation.relkind
     HAVING bool_or(guard.tgname = $1)
        AND (relation.relkind = 'p' OR bool_or(guard.tgname = $2))`,
    [writeGuard, rowWriteGuard, `public.${writeGuardFunction}`],
  );
  const names = new Set(guarded.rows.map((row) => row.table_name));
  const writable = kept.find((table) => !names.has(table));
  if (writable) throw new Error(`CONTROL_KEPT_TABLE_WRITABLE:${writable}`);
  const linked = await client.query<{ table_name: string }>(
    `WITH relations AS (
       SELECT oid, relname,
              relnamespace = 'public'::regnamespace AND relname = ANY($1::text[])
                AS kept
         FROM pg_class
     )
     SELECT CASE WHEN parent.kept THEN parent.relname ELSE child.relname END
              AS table_name
       FROM pg_inherits AS inheritance
       JOIN relations AS parent ON parent.oid = inheritance.inhparent
       JOIN relations AS child ON child.oid = inheritance.inhrelid
      WHERE parent.kept <> child.kept
      ORDER BY table_name
      LIMIT 1`,
    [kept],
  );
  const table = linked.rows[0]?.table_name;
  if (table) throw new Error(`CONTROL_KEPT_TABLE_INHERITANCE:${table}`);
}

/**
 * Refuses a control database whose regional tables are not exactly the ones
 * the move kept, or where one of those can be written to. Without kept tables
 * this is the strict rule: no regional table at all.
 */
export async function assertOnlyKeptRegionalTables(
  client: Queryable,
  move: TopologyMove | null,
): Promise<void> {
  const kept = move?.keptTables ?? [];
  const present = await listRegionalTablesInControl(client);
  const other = present.find((table) => !kept.includes(table));
  if (other) throw new Error(`CONTROL_TABLE_PRESENT:${other}`);
  await assertKeptTablesClosed(client, kept);
}

/**
 * Blocks writes to every regional table in the control database. Call it at
 * the start of the READ COMMITTED transaction that completes the move: the locks
 * wait for writers that are still running.
 */
export async function closeRegionalTables(
  client: PoolClient,
): Promise<readonly string[]> {
  await acquireSchemaMigrationLock(client, "transaction");
  const move = await readTopologyMove(client);
  if (move?.state !== "copying") throw new Error("TOPOLOGY_CUTOVER_NOT_COPYING");
  const tables = await listRegionalTablesInControl(client);
  if (tables.length === 0) throw new Error("TOPOLOGY_OLD_TABLES_MISSING");
  await client.query(
    `LOCK TABLE ${tables.map(publicTable).join(", ")} IN SHARE ROW EXCLUSIVE MODE`,
  );
  const partitioned = await client.query<{ table_name: string }>(
    `SELECT relname AS table_name
       FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind = 'p'`,
  );
  const withoutRows = new Set(partitioned.rows.map((row) => row.table_name));
  for (const table of tables) {
    await client.query(
      `CREATE TRIGGER ${writeGuard}
         BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${publicTable(table)}
         FOR EACH STATEMENT EXECUTE FUNCTION ${writeGuardFunction}()`,
    );
    await client.query(
      `ALTER TABLE ${publicTable(table)} ENABLE ALWAYS TRIGGER ${writeGuard}`,
    );
    if (withoutRows.has(table)) continue;
    await client.query(
      `CREATE TRIGGER ${rowWriteGuard}
         BEFORE INSERT OR UPDATE OR DELETE ON ${publicTable(table)}
         FOR EACH ROW EXECUTE FUNCTION ${writeGuardFunction}()`,
    );
    await client.query(
      `ALTER TABLE ${publicTable(table)} ENABLE ALWAYS TRIGGER ${rowWriteGuard}`,
    );
  }
  return tables;
}

/** Marks the move complete and records it, in the caller's transaction. */
export async function recordCompletedMove(
  client: PoolClient,
  move: {
    readonly targetRegionId: string;
    readonly sourceCommit: string;
    readonly databaseFingerprints: TopologyDatabaseFingerprints;
    readonly keptTables: readonly string[];
  },
): Promise<void> {
  // Whole milliseconds, so the ISO 8601 text of completed_at identifies it.
  const completed = await client.query(
    `UPDATE topology_cutover_state
        SET state = 'complete', target_region_id = $1,
            completed_at = date_trunc('milliseconds', now()), updated_at = now(),
            source_commit = $2, database_fingerprints = $3::jsonb, kept_tables = $4
      WHERE id = '${TOPOLOGY_CUTOVER_ID}' AND state = 'copying'
      RETURNING id`,
    [
      move.targetRegionId,
      move.sourceCommit,
      JSON.stringify(move.databaseFingerprints),
      move.keptTables,
    ],
  );
  if (completed.rowCount !== 1) {
    throw new Error("TOPOLOGY_CUTOVER_COMPLETION_CONFLICT");
  }
}
