import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool, type PoolClient } from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  closeRegionalTables,
  migrateDatabase,
  resolveTestDatabaseUrl,
  SCHEMA_MIGRATION_LOCK,
} from "../../src/index.js";
import { createAtomicPostgresRateLimiter } from "../../src/rate-limit.js";
import { dropTestDatabase } from "./drop-database.test.support.js";

const id = "0069_control_kv_expiry_index.sql";
const name = `kv_expiry_${randomUUID().replaceAll("-", "").slice(0, 12)}_test`;
let admin: Pool;
let database: Pool;
let url: string;

beforeEach(async () => {
  const address = new URL(await resolveTestDatabaseUrl());
  address.pathname = "/postgres";
  admin = new Pool({ connectionString: address.toString() });
  await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  address.pathname = `/${name}`;
  url = address.toString();
  database = new Pool({ connectionString: url });
  await migrateDatabase(url);
}, 60_000);

afterEach(async () => {
  await database.end();
  await dropTestDatabase(admin, name);
  await admin.end();
}, 30_000);

async function indexValid(): Promise<boolean | undefined> {
  const { rows } = await database.query<{ valid: boolean }>(
    `SELECT indisvalid AS valid FROM pg_index
      WHERE indexrelid = to_regclass('public.sf_kv_expires_at_idx')`,
  );
  return rows[0]?.valid;
}

async function recorded(): Promise<boolean> {
  const { rowCount } = await database.query(
    "SELECT 1 FROM skillplane_schema_migrations WHERE id = $1",
    [id],
  );
  return rowCount === 1;
}

async function forgetMigration(): Promise<void> {
  await database.query("DELETE FROM skillplane_schema_migrations WHERE id = $1", [id]);
}

// The text is a parameter, so that this query does not find itself.
async function backendPid(lastStatement: string): Promise<number> {
  return vi.waitFor(
    async () => {
      const { rows } = await database.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND query LIKE $1`,
        [lastStatement],
      );
      const pid = rows[0]?.pid;
      if (pid === undefined) throw new Error("No such connection yet");
      return pid;
    },
    { timeout: 10_000, interval: 20 },
  );
}

const building = "%INDEX CONCURRENTLY%";
// Nobody waits inside a statement: between two attempts the connection is idle
// and this stays its last statement. Look for it only once the holder is building.
const queued = "%SELECT pg_%advisory%lock(%";

// Starts a build, holds it open with an unfinished write until `queue` has asked
// for the lock, and then lets both go on.
async function duringBuild(queue: () => Promise<unknown>): Promise<unknown[]> {
  await database.query("DROP INDEX sf_kv_expires_at_idx");
  await forgetMigration();
  const writer = await database.connect();
  const runs: Promise<unknown>[] = [];
  try {
    await writer.query("BEGIN");
    await writer.query("INSERT INTO sf_kv (key, value) VALUES ('test-open', '1')");
    runs.push(migrateDatabase(url).catch((error: unknown) => error));
    await backendPid(building);
    runs.push(queue().catch((error: unknown) => error));
    await backendPid(queued);
    await writer.query("COMMIT");
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await Promise.all(runs);
  }
  return Promise.all(runs);
}

it("creates the index with a new table and records a finished one without a rebuild", async () => {
  expect(await indexValid()).toBe(true);
  const before = await database.query(
    "SELECT 'sf_kv_expires_at_idx'::regclass::oid AS oid",
  );
  await forgetMigration();
  await expect(migrateDatabase(url)).resolves.toMatchObject({ applied: [id] });
  const after = await database.query(
    "SELECT 'sf_kv_expires_at_idx'::regclass::oid AS oid",
  );
  expect(after.rows).toEqual(before.rows);
  await expect(migrateDatabase(url)).resolves.toMatchObject({ applied: [] });
});

it("finishes an interrupted build on the next run while requests go on", async () => {
  await database.query("DROP INDEX sf_kv_expires_at_idx");
  await forgetMigration();
  const limiter = createAtomicPostgresRateLimiter(database, 3, 60);
  const now = new Date();
  // The build has to wait for this open write, which keeps it running.
  const writer: PoolClient = await database.connect();
  let runs: Promise<unknown>[] = [];
  try {
    await writer.query("BEGIN");
    await writer.query("INSERT INTO sf_kv (key, value) VALUES ('test-open', '1')");

    const first = migrateDatabase(url);
    runs = [first.catch(() => undefined)];
    const pid = await backendPid(building);
    await expect(limiter("test-live", now)).resolves.toMatchObject({ remaining: 2 });
    await database.query("SELECT pg_cancel_backend($1)", [pid]);
    await expect(first).rejects.toMatchObject({ code: "57014" });
    expect(await indexValid()).toBe(false);
    expect(await recorded()).toBe(false);

    // The next run drops the invalid index and builds it again. Another run
    // that queues behind it must not stop the build.
    const second = migrateDatabase(url);
    runs.push(second.catch(() => undefined));
    await backendPid(building);
    const third = migrateDatabase(url);
    runs.push(third.catch(() => undefined));
    await backendPid(queued);
    await expect(limiter("test-live", now)).resolves.toMatchObject({ remaining: 1 });
    expect(await recorded()).toBe(false);

    await writer.query("COMMIT");
    await expect(second).resolves.toMatchObject({ applied: [id] });
    await expect(third).resolves.toMatchObject({ applied: [] });
    expect(await indexValid()).toBe(true);
    expect(await recorded()).toBe(true);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
    await Promise.all(runs);
  }
}, 60_000);

it("refuses to record the migration when the name belongs to another table", async () => {
  await database.query("DROP INDEX sf_kv_expires_at_idx");
  await database.query(
    "CREATE INDEX sf_kv_expires_at_idx ON api_rate_limits (expires_at)",
  );
  await forgetMigration();
  await expect(migrateDatabase(url)).rejects.toThrow("CONCURRENT_INDEX_NAME_TAKEN");
  expect(await recorded()).toBe(false);
});

it.each([
  ["a finished", true],
  ["an unfinished", false],
])("refuses %s index of that name on another column", async (_state, valid) => {
  await database.query("DROP INDEX sf_kv_expires_at_idx");
  await database.query("CREATE INDEX sf_kv_expires_at_idx ON sf_kv (key)");
  await database.query(
    `UPDATE pg_index SET indisvalid = $1
      WHERE indexrelid = 'sf_kv_expires_at_idx'::regclass`,
    [valid],
  );
  await forgetMigration();
  await expect(migrateDatabase(url)).rejects.toThrow(
    "CONCURRENT_INDEX_DEFINITION_MISMATCH:sf_kv_expires_at_idx",
  );
  expect(await recorded()).toBe(false);
  expect(await indexValid()).toBe(valid);
  const { rows } = await database.query<{ definition: string }>(
    "SELECT pg_get_indexdef('sf_kv_expires_at_idx'::regclass) AS definition",
  );
  expect(rows[0]?.definition).toContain("(key)");
});

it("lets a build finish beside a queued run when the deadlock check is quick", async () => {
  await database.query(`ALTER DATABASE "${name}" SET deadlock_timeout = '100ms'`);
  expect(await duringBuild(() => migrateDatabase(url))).toMatchObject([
    { applied: [id] },
    { applied: [] },
  ]);
}, 30_000);

it("lets a build finish beside a queued completion of the move", async () => {
  await database.query(
    "UPDATE topology_cutover_state SET state = 'copying', target_region_id = 'in-south'",
  );
  const [build, closed] = await duringBuild(async () => {
    const client = await database.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      return await closeRegionalTables(client);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
  expect(build).toMatchObject({ applied: [id] });
  expect(closed).toEqual(expect.arrayContaining(["skills"]));
}, 30_000);

it("stops waiting for the lock after the connection's own lock_timeout", async () => {
  await database.query(`ALTER DATABASE "${name}" SET lock_timeout = '700ms'`);
  const holder = await database.connect();
  let run: Promise<unknown> | undefined;
  try {
    await holder.query("SELECT pg_advisory_lock(hashtext($1))", [
      SCHEMA_MIGRATION_LOCK,
    ]);
    const startedAt = performance.now();
    run = migrateDatabase(url).catch((error: unknown) => error);
    const outcome = await Promise.race([run, delay(5000, "still waiting")]);
    expect(outcome).toMatchObject({ code: "55P03" });
    expect(performance.now() - startedAt).toBeGreaterThan(650);
  } finally {
    await holder.query("SELECT pg_advisory_unlock_all()");
    holder.release();
    await run;
  }
}, 30_000);
