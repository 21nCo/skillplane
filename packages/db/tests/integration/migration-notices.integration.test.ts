import { Pool, type PoolClient } from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  loadMigrations,
  migrateDatabase,
  resolveTestDatabaseUrl,
  type MigrationNotice,
} from "../../src/index.js";

// 0059 creates sf_kv only when it is missing, so with the table in place the
// database reports that it skipped it. It then locks api_rate_limits.
const id = "0059_control_atomic_kv.sql";
const message = 'relation "sf_kv" already exists, skipping';

const name = `notices_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}_test`;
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
  database = new Pool({ connectionString: url, max: 1 });
  // Every other migration counts as applied, so only 0059 runs.
  await database.query(`CREATE TABLE skillplane_schema_migrations (
    id text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(),
    execution_ms integer NOT NULL)`);
  for (const migration of await loadMigrations()) {
    if (migration.id === id) continue;
    await database.query(
      "INSERT INTO skillplane_schema_migrations (id, sha256, execution_ms) VALUES ($1, $2, 0)",
      [migration.id, migration.sha256],
    );
  }
  await database.query(
    "CREATE TABLE sf_kv (key text PRIMARY KEY, value text NOT NULL, expires_at bigint)",
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await database.end();
  await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  await admin.end();
});

async function migrateAndCountListeners(onNotice?: (notice: MigrationNotice) => void) {
  const connect = vi.spyOn(Pool.prototype, "connect");
  const [outcome] = await Promise.allSettled([
    migrateDatabase(url, onNotice ? { onNotice } : {}),
  ]);
  const client = (await connect.mock.results[0]?.value) as unknown as PoolClient;
  return { outcome, listeners: client.listenerCount("notice") };
}

it("writes a notice once to standard error with its migration and role", async () => {
  await database.query(`CREATE TABLE api_rate_limits (
    bucket_hash text, window_started_at timestamptz, request_count integer, expires_at timestamptz)`);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

  const { outcome, listeners } = await migrateAndCountListeners();
  const written = stderr.mock.calls.map(([chunk]) => chunk);
  const printed = stdout.mock.calls.length;
  vi.restoreAllMocks();

  expect(outcome).toMatchObject({ status: "fulfilled", value: { applied: [id] } });
  expect(written).toEqual([`[migration ${id}] [combined] ${message}\n`]);
  expect(printed).toBe(0);
  expect(listeners).toBe(0);
});

it("reports the notice and removes the listener when the migration fails", async () => {
  const notices: MigrationNotice[] = [];
  const { outcome, listeners } = await migrateAndCountListeners((notice) =>
    notices.push(notice),
  );

  expect(outcome).toMatchObject({
    status: "rejected",
    reason: { message: 'relation "api_rate_limits" does not exist' },
  });
  expect(notices).toEqual([{ migration: id, role: "combined", message }]);
  expect(listeners).toBe(0);
});
