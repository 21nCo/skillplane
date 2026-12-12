import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { resolveTestDatabaseUrl } from "../../src/database-url.js";
import { loadMigrations } from "../../src/migrate.js";
import {
  consumeRateLimit,
  createAtomicPostgresRateLimiter,
} from "../../src/rate-limit.js";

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
      await migrationPool.query(`BEGIN; ${migration.sql} COMMIT;`);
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
