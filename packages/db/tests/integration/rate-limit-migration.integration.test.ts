import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool, type PoolClient } from "pg";
import { expect, it } from "vitest";
import { resolveTestDatabaseUrl } from "../../src/database-url.js";
import { loadMigrations, migrateDatabase } from "../../src/migrate.js";
import { createAtomicPostgresRateLimiter } from "../../src/rate-limit.js";
import { consumeRateLimit } from "./legacy-rate-limit.test.support.js";

it.each(["lock", "backfill"])(
  "rolls back a stalled %s before it can block quota writes indefinitely",
  async (stall) => {
    const connectionString = await resolveTestDatabaseUrl();
    const schema = `rate_limit_timeout_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString, max: 1 });
    const pool = new Pool({
      connectionString,
      options: `-c search_path=${schema}`,
      max: 2,
    });
    let blocker: PoolClient | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      const migrations = await loadMigrations();
      const legacyTable = migrations
        .find((entry) => entry.id === "0002_skillplane_domain.sql")
        ?.sql.match(/CREATE TABLE api_rate_limits \([\s\S]*?;/u)?.[0];
      const migration = migrations.find(
        (entry) => entry.id === "0059_control_atomic_kv.sql",
      );
      if (!legacyTable || !migration) throw new Error("Rate-limit schema is missing");
      await pool.query(legacyTable);
      const now = new Date();
      await consumeRateLimit(pool, "test-stalled-migration", 5, 900, now);
      blocker = await pool.connect();
      if (stall === "lock") {
        await blocker.query("BEGIN; LOCK TABLE api_rate_limits IN ROW EXCLUSIVE MODE");
      } else {
        // A view delays the backfill SELECT without relying on a large fixture.
        await pool.query(`
          ALTER TABLE api_rate_limits RENAME TO legacy_counters;
          CREATE VIEW api_rate_limits AS
            SELECT counters.* FROM legacy_counters AS counters,
              LATERAL (SELECT pg_sleep(60)) AS slow_backfill;
        `);
      }
      const migrator = await pool.connect();
      try {
        await migrator.query("BEGIN");
        await expect(migrator.query(migration.sql)).rejects.toMatchObject({
          code: stall === "lock" ? "55P03" : "57014",
        });
        await migrator.query("ROLLBACK");
        expect(
          (await migrator.query("SELECT to_regclass('sf_kv') AS relation")).rows[0]
            ?.relation,
        ).toBeNull();
      } finally {
        await migrator.query("ROLLBACK");
        migrator.release();
      }
      await blocker.query("ROLLBACK");
      blocker.release();
      blocker = undefined;
      if (stall === "backfill") {
        await pool.query(
          "DROP VIEW api_rate_limits; ALTER TABLE legacy_counters RENAME TO api_rate_limits",
        );
      }
      expect(
        (await consumeRateLimit(pool, "test-stalled-migration", 5, 900, now)).remaining,
      ).toBe(3);
    } finally {
      if (blocker) {
        await blocker.query("ROLLBACK");
        blocker.release();
      }
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  },
  45_000,
);

it.each(
  [60, 900].flatMap((windowSeconds) =>
    [
      "table",
      "columns",
      "public-columns",
      "group-table",
      "group-columns",
      "split-columns",
    ].map((grants) => ({ windowSeconds, grants })),
  ),
)(
  "preserves active $windowSeconds-second quotas with $grants grants and mixed Worker versions",
  async ({ windowSeconds, grants }) => {
    const connectionString = await resolveTestDatabaseUrl();
    const admin = new Pool({ connectionString, max: 1 });
    const schema = `rate_limit_test_${randomUUID().replaceAll("-", "")}`;
    const role = `${schema}_runtime`;
    const readerRole = `${schema}_reader`;
    const writerRole = `${schema}_writer`;
    const migrationPool = new Pool({
      connectionString,
      options: `-c search_path=${schema}`,
      max: 1,
    });
    const pool = new Pool({
      connectionString,
      options: `-c search_path=${schema} -c role=${role}`,
      max: 20,
    });
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await admin.query(`CREATE ROLE "${role}" NOLOGIN`);
      await admin.query(`CREATE ROLE "${readerRole}" NOLOGIN`);
      await admin.query(`CREATE ROLE "${writerRole}" NOLOGIN`);
      await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
      const migrations = await loadMigrations();
      const legacyTable = migrations
        .find((entry) => entry.id === "0002_skillplane_domain.sql")
        ?.sql.match(/CREATE TABLE api_rate_limits \([\s\S]*?;/u)?.[0];
      if (!legacyTable) throw new Error("Legacy rate-limit schema is missing");
      await migrationPool.query(legacyTable);
      const grouped = grants.startsWith("group-") || grants === "split-columns";
      if (grouped) await admin.query(`GRANT "${writerRole}" TO "${role}"`);
      const grantee =
        grants === "public-columns" ? "PUBLIC" : `"${grouped ? writerRole : role}"`;
      await migrationPool.query(
        grants.endsWith("table")
          ? `GRANT SELECT, INSERT, UPDATE, DELETE ON api_rate_limits TO ${grantee}`
          : grants === "split-columns"
            ? `GRANT SELECT(bucket_hash, window_started_at, request_count) ON api_rate_limits TO ${grantee};
             GRANT INSERT(bucket_hash, window_started_at, request_count, expires_at),
                   UPDATE(request_count) ON api_rate_limits TO "${role}"`
            : `GRANT SELECT(bucket_hash, window_started_at, request_count),
                 INSERT(bucket_hash, window_started_at, request_count, expires_at),
                 UPDATE(request_count) ON api_rate_limits TO ${grantee}`,
      );
      await migrationPool.query(
        `GRANT SELECT(request_count) ON api_rate_limits TO "${readerRole}"`,
      );
      expect((await pool.query("SELECT current_user AS role")).rows[0]?.role).toBe(
        role,
      );
      const now = new Date();
      const old = (key: string) => consumeRateLimit(pool, key, 5, windowSeconds, now);
      for (let count = 0; count < 4; count++) {
        expect((await old("test-existing-window")).allowed).toBe(true);
      }
      const migration = migrations.find(
        (entry) => entry.id === "0059_control_atomic_kv.sql",
      );
      if (!migration) throw new Error("Atomic rate-limit migration is missing");
      if (grants === "split-columns") {
        await expect(
          migrationPool.query(`BEGIN; ${migration.sql} COMMIT;`),
        ).rejects.toThrow("ATOMIC_RATE_LIMIT_ROLE_GRANTS_REQUIRED");
        await migrationPool.query("ROLLBACK");
        expect(
          (await migrationPool.query("SELECT to_regclass('sf_kv') AS relation")).rows[0]
            ?.relation,
        ).toBeNull();
        expect((await old("test-existing-window")).allowed).toBe(true);
        return;
      }
      await migrationPool.query(
        "BEGIN; SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '11s';",
      );
      await migrationPool.query(migration.sql);
      expect(
        (
          await migrationPool.query(
            "SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout",
          )
        ).rows[0],
      ).toEqual({ lock_timeout: "2s", statement_timeout: "11s" });
      await migrationPool.query("COMMIT");
      if (grants !== "public-columns") {
        expect(
          (
            await migrationPool.query(
              "SELECT has_table_privilege($1, 'sf_kv', 'INSERT') AS can_write",
              [readerRole],
            )
          ).rows[0]?.can_write,
        ).toBe(false);
      }
      const current = (key: string) =>
        createAtomicPostgresRateLimiter(pool, 5, windowSeconds)(key, now);

      // Existing, freshly inserted and new-first windows must all share quota.
      for (const [key, remaining] of [
        ["test-existing-window", 1],
        ["test-fresh-window", 5],
        ["test-new-first-window", 4],
      ] as const) {
        if (key === "test-new-first-window") {
          expect((await current(key)).allowed).toBe(true);
        }
        const decisions = await Promise.all(
          Array.from({ length: 20 }, (_, index) =>
            index % 2 === 0 ? old(key) : current(key),
          ),
        );
        expect(decisions.filter((decision) => decision.allowed)).toHaveLength(
          remaining,
        );
        expect(decisions.filter((decision) => !decision.allowed)).toHaveLength(
          20 - remaining,
        );
        expect((await old(key)).allowed).toBe(false);
        expect((await current(key)).allowed).toBe(false);
        const nextWindow = new Date(
          (Math.floor(now.getTime() / (windowSeconds * 1000)) + 1) *
            windowSeconds *
            1000,
        );
        expect(
          await createAtomicPostgresRateLimiter(
            pool,
            5,
            windowSeconds,
          )(key, nextWindow),
        ).toEqual({ allowed: true, remaining: 4, retryAfterSeconds: windowSeconds });
      }
      if (grouped) {
        await admin.query(`REVOKE "${writerRole}" FROM "${role}"`);
        await expect(old("test-after-revoke")).rejects.toThrow(/permission denied/u);
        await expect(current("test-after-revoke")).rejects.toThrow(
          /permission denied/u,
        );
      }
    } finally {
      await pool.end();
      await migrationPool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.query(`DROP ROLE IF EXISTS "${readerRole}"`);
      await admin.query(`DROP ROLE IF EXISTS "${writerRole}"`);
      await admin.end();
    }
  },
  30_000,
);

const connectionDrainTimeoutMs = 2_000;

async function waitForConnectionsToClose(admin: Pool, databaseName: string) {
  // pool.end() can resolve before PostgreSQL sees the client disconnect.
  // Bound the wait so a failed poll surfaces before the forced drop.
  const deadline = performance.now() + connectionDrainTimeoutMs;
  const waitError = (cause?: unknown) =>
    new Error(`Could not confirm that connections to "${databaseName}" closed within 2 seconds`, {
      cause,
    });
  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw waitError();
    const poll = {
      text: `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
              WHERE datname = $1 AND backend_type = 'client backend') AS connected`,
      values: [databaseName],
      query_timeout: Math.ceil(remaining),
    };
    const timer = new AbortController();
    // Pool.query also waits for a connection, outside pg's query_timeout.
    const result = await Promise.race([
      admin.query<{ connected: boolean }>(poll),
      delay(Math.ceil(remaining), undefined, { signal: timer.signal }),
    ])
      .catch((cause: unknown) => {
        throw waitError(cause);
      })
      .finally(() => timer.abort());
    const remainingAfterPoll = deadline - performance.now();
    if (!result || remainingAfterPoll <= 0) throw waitError();
    if (result.rows[0]?.connected === false) break;
    await delay(Math.min(20, remainingAfterPoll));
  }
}

it("backfills the last legacy charge committed while a repeatable-read connection waits for the lock", async ({ onTestFinished }) => {
  const testUrl = new URL(await resolveTestDatabaseUrl());
  testUrl.pathname = "/postgres";
  const adminConfig = {
    connectionString: testUrl.toString(),
    max: 1,
    connectionTimeoutMillis: connectionDrainTimeoutMs,
  };
  const admin = new Pool(adminConfig);
  const databaseName = `rate_limit_${randomUUID().replaceAll("-", "")}_test`;
  testUrl.pathname = `/${databaseName}`;
  const connectionString = testUrl.toString();
  const pool = new Pool({ connectionString, max: 3 });
  let writer: PoolClient | undefined;
  let migration: ReturnType<typeof migrateDatabase> | null = null;
  onTestFinished(async () => {
    const cleanupErrors: unknown[] = [];
    const recordCleanupError = (error: unknown) => {
      cleanupErrors.push(error);
    };
    const cleanupWriter = writer;
    writer = undefined;
    if (cleanupWriter) {
      await cleanupWriter.query("ROLLBACK").catch(recordCleanupError);
      try {
        cleanupWriter.release();
      } catch (error) {
        recordCleanupError(error);
      }
    }
    await migration?.catch(() => undefined);
    await pool.end().catch(recordCleanupError);

    const poller = new Pool(adminConfig);
    await waitForConnectionsToClose(poller, databaseName).catch(recordCleanupError);
    const closeTimer = new AbortController();
    await Promise.race([
      poller.end(),
      delay(connectionDrainTimeoutMs, undefined, { signal: closeTimer.signal }).then(() => {
        throw new Error(`Could not close the polling pool for "${databaseName}" within 2 seconds`);
      }),
    ]).catch(recordCleanupError).finally(() => closeTimer.abort());
    await admin
      .query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
      .catch(recordCleanupError);
    await admin.end().catch(recordCleanupError);
    if (cleanupErrors.length === 1) throw cleanupErrors[0];
    if (cleanupErrors.length > 1) {
      throw new AggregateError(cleanupErrors, `Could not clean up database "${databaseName}"`);
    }
  });

  await admin.query(`CREATE DATABASE "${databaseName}" TEMPLATE template0`);
  migration = migrateDatabase(connectionString);
  await migration;
  await pool.query(`
    DROP TRIGGER api_rate_limits_atomic_bridge ON api_rate_limits;
    DROP FUNCTION skillplane_bridge_legacy_rate_limit();
    DROP TABLE sf_kv;
    DELETE FROM skillplane_schema_migrations WHERE id = '0059_control_atomic_kv.sql';
  `);
  const key = "test-migration-in-flight";
  const now = new Date();
  for (let count = 0; count < 4; count++) {
    await consumeRateLimit(pool, key, 5, 900, now);
  }
  writer = await pool.connect();
  await writer.query("BEGIN");
  await writer.query(
    "UPDATE api_rate_limits SET request_count = request_count + 1 WHERE bucket_hash = $1",
    [createHash("sha256").update(key).digest("hex")],
  );
  testUrl.searchParams.set(
    "options",
    "-c default_transaction_isolation=repeatable\\ read",
  );
  migration = migrateDatabase(testUrl.toString());
  // Observe the migrator waiting for this writer instead of relying on timing.
  let waiting = false;
  for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
    waiting = Boolean(
      (
        await pool.query(`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks AS lock JOIN pg_stat_activity AS activity USING (pid)
         WHERE activity.datname = current_database()
           AND activity.application_name = 'skillplane-migrator'
           AND lock.relation = 'api_rate_limits'::regclass
           AND NOT lock.granted
      ) AS waiting
    `)
      ).rows[0]?.waiting,
    );
    if (!waiting) await delay(20);
  }
  expect(waiting).toBe(true);
  const committingWriter = writer;
  writer = undefined;
  if (!committingWriter) throw new Error("Writer was already taken by cleanup");
  try {
    await committingWriter.query("COMMIT");
  } finally {
    committingWriter.release();
  }
  await migration;
  expect(await createAtomicPostgresRateLimiter(pool, 5, 900)(key, now)).toMatchObject(
    { allowed: false, remaining: 0 },
  );
}, 30_000);
