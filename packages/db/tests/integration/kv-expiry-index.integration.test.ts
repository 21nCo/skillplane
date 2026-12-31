import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrateDatabase, resolveTestDatabaseUrl } from "../../src/index.js";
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

async function migratorPid(condition: string): Promise<number> {
  return vi.waitFor(
    async () => {
      const { rows } = await database.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = 'skillplane-migrator'
            AND wait_event_type = 'Lock' AND ${condition}`,
      );
      const pid = rows[0]?.pid;
      if (pid === undefined) throw new Error("No migrator is waiting");
      return pid;
    },
    { timeout: 10_000, interval: 20 },
  );
}

const building = "query LIKE '%CREATE INDEX CONCURRENTLY%'";
const queued = "wait_event = 'advisory'";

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
    const pid = await migratorPid(building);
    await expect(limiter("test-live", now)).resolves.toMatchObject({ remaining: 2 });
    await database.query("SELECT pg_cancel_backend($1)", [pid]);
    await expect(first).rejects.toMatchObject({ code: "57014" });
    expect(await indexValid()).toBe(false);
    expect(await recorded()).toBe(false);

    // The next run drops the invalid index and builds it again. Another run
    // that queues behind it must not stop the build.
    const second = migrateDatabase(url);
    runs.push(second.catch(() => undefined));
    await vi.waitFor(async () => {
      const { rowCount } = await database.query(
        `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      expect(rowCount).toBe(1);
    });
    const third = migrateDatabase(url);
    runs.push(third.catch(() => undefined));
    await migratorPid(queued);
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
