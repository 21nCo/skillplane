import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resolveTestDatabaseUrl } from "../../src/database-url.js";
import {
  createAtomicPostgresRateLimiter,
  sweepExpiredRateLimitCounters,
} from "../../src/rate-limit.js";

const schema = `rate_limit_retention_${randomUUID().replaceAll("-", "")}`;
let admin: Pool;
let pool: Pool;

async function resolveRetentionTestAddress(): Promise<URL> {
  const url = new URL(await resolveTestDatabaseUrl());
  // Escape bare percent signs without double-encoding existing escapes.
  url.password = url.password.replace(/%(?![0-9a-f]{2})/giu, "%25");
  return url;
}

// pg lets address values win over pool options for the search path and name.
function openOwnSchemaPool(address: string): Pool {
  const url = new URL(address);
  const options = url.searchParams.getAll("options").at(-1);
  const ownSearchPath = `-c search_path=${schema}`;
  url.searchParams.set("options", options ? `${options} ${ownSearchPath}` : ownSearchPath);
  url.searchParams.set("application_name", schema);
  return new Pool({
    connectionString: url.toString(),
    statement_timeout: 10_000,
  });
}

async function emptyOwnSchema(target: Pool): Promise<void> {
  const { rows } = await target.query<{ active: string | null }>(
    "SELECT current_schema() AS active",
  );
  if (rows[0]?.active !== schema)
    throw new Error(
      `Refusing to empty sf_kv: the active schema is ${rows[0]?.active}, not ${schema}`,
    );
  await target.query("TRUNCATE sf_kv");
}

beforeAll(async () => {
  const migration = await readFile(
    new URL("../../migrations/0059_control_atomic_kv.sql", import.meta.url),
    "utf8",
  );
  const table = migration.match(/CREATE TABLE IF NOT EXISTS sf_kv \([\s\S]*?;/u)?.[0];
  if (!table)
    throw new Error("Missing sf_kv DDL in the control and combined migration");

  const connectionString = (await resolveRetentionTestAddress()).toString();
  admin = new Pool({ connectionString });
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = openOwnSchemaPool(connectionString);
  await pool.query(table);
});

beforeEach(async () => {
  await emptyOwnSchema(pool);
});

afterAll(async () => {
  try {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await admin?.end();
  }
});

it("does not empty another schema named by options= in the address", async () => {
  const other = `${schema}_other`;
  const address = await resolveRetentionTestAddress();
  address.searchParams.set("options", `-c search_path=${other}`);
  // A pool option loses to the address, so this pool is on the other schema.
  const elsewhere = new Pool({
    connectionString: address.toString(),
    options: `-c search_path=${schema}`,
  });
  const own = openOwnSchemaPool(address.toString());
  try {
    await admin.query(`CREATE SCHEMA ${other}`);
    await admin.query(
      `CREATE TABLE ${other}.sf_kv (LIKE ${schema}.sf_kv INCLUDING ALL)`,
    );
    await admin.query(
      `INSERT INTO ${other}.sf_kv (key, value) VALUES ('test-kept', 'test-value')`,
    );

    await expect(emptyOwnSchema(elsewhere)).rejects.toThrow("Refusing to empty sf_kv");
    await emptyOwnSchema(own);

    const kept = await admin.query(`SELECT key FROM ${other}.sf_kv`);
    expect(kept.rows).toEqual([{ key: "test-kept" }]);
  } finally {
    await Promise.all([elsewhere.end(), own.end()]);
    await admin.query(`DROP SCHEMA IF EXISTS ${other} CASCADE`);
  }
});

it("sweeps one batch at a time and preserves other KV entries and live quotas", async () => {
  await pool.query(`
    INSERT INTO sf_kv (key, value, expires_at) VALUES
      ('ratelimit-epoch:test-expired-a', '3', 1),
      ('ratelimit-epoch:test-expired-b', '3', 1),
      ('ratelimit-epoch:test-expired-c', '3', 1),
      ('ratelimit-epoch-neighbor:test', 'keep expired', 1),
      ('oauth:lifecycle-copy', 'test-copy-position', NULL)
  `);
  const limiter = createAtomicPostgresRateLimiter(pool, 3, 60);
  const now = new Date();
  await expect(limiter("test-active", now)).resolves.toMatchObject({ remaining: 2 });

  const liveEntries = () =>
    pool.query<{ key: string; value: string; expires_at: string | null }>(`
      SELECT key, value, expires_at FROM sf_kv
      WHERE key NOT LIKE 'ratelimit-epoch:test-expired-%'
      ORDER BY key
    `);
  const before = (await liveEntries()).rows;
  expect(before).toEqual([
    { key: "oauth:lifecycle-copy", value: "test-copy-position", expires_at: null },
    { key: "ratelimit-epoch-neighbor:test", value: "keep expired", expires_at: "1" },
    {
      key: expect.stringMatching(/^ratelimit-epoch:/u),
      value: "1",
      expires_at: expect.any(String),
    },
  ]);

  await expect(sweepExpiredRateLimitCounters(pool, 2)).resolves.toBe(2);
  expect(await pool.query("SELECT key FROM sf_kv")).toHaveProperty("rowCount", 4);
  await expect(sweepExpiredRateLimitCounters(pool, 2)).resolves.toBe(1);
  await expect(sweepExpiredRateLimitCounters(pool, 2)).resolves.toBe(0);
  expect((await liveEntries()).rows).toEqual(before);
  await expect(limiter("test-active", now)).resolves.toMatchObject({
    allowed: true,
    remaining: 1,
  });
});

it("preserves a counter renewed while the sweep waits for its row lock", async () => {
  const limiter = createAtomicPostgresRateLimiter(pool, 3, 60);
  const now = new Date();
  await limiter("test-renewed", now);
  await pool.query("UPDATE sf_kv SET expires_at = 1");
  await pool.query(
    "INSERT INTO sf_kv (key, value, expires_at) VALUES ('ratelimit-epoch:test-expired', '3', 1)",
  );

  const writer = await pool.connect();
  try {
    await writer.query("BEGIN");
    const pid = (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
      .rows[0]?.pid;
    await writer.query(`
      UPDATE sf_kv
      SET value = '2', expires_at = floor(extract(epoch FROM now()) * 1000) + 120000
      WHERE key <> 'ratelimit-epoch:test-expired'
    `);

    const sweep = sweepExpiredRateLimitCounters(pool, 2);
    const commitWhenBlocked = vi
      .waitFor(
        async () => {
          const { rows } = await pool.query<{ blocked: boolean }>(
            `SELECT EXISTS (
               SELECT FROM pg_stat_activity
               WHERE application_name = $1 AND $2 = ANY(pg_blocking_pids(pid))
             ) AS blocked`,
            [schema, pid],
          );
          expect(rows[0]?.blocked).toBe(true);
        },
        { timeout: 5_000 },
      )
      .then(() => writer.query("COMMIT"));
    try {
      const [deleted] = await Promise.all([sweep, commitWhenBlocked]);
      expect(deleted).toBe(1);
    } finally {
      await writer.query("ROLLBACK");
      await Promise.allSettled([sweep, commitWhenBlocked]);
    }
  } finally {
    writer.release();
  }

  await expect(limiter("test-renewed", now)).resolves.toMatchObject({
    allowed: true,
    remaining: 0,
  });
}, 15_000);
