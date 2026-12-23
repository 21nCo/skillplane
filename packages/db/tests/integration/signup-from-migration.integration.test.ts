import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { expect, it } from "vitest";
import { resolveTestDatabaseUrl } from "../../src/database-url.js";

it.each([
  {
    attribution: "signup",
    migration: "0058_control_signup_from.sql",
    column: "signup_from",
    constraint: "workspaces_signup_from_check",
    valid: "hero-b",
    doubleHyphen: "hero--b",
  },
  {
    attribution: "entry",
    migration: "0061_control_entry_from.sql",
    column: "entry_from",
    constraint: "workspaces_entry_from_check",
    valid: "chatgpt-ad-b",
    doubleHyphen: "chatgpt--ad",
  },
])(
  "applies and rolls back $attribution attribution without changing existing rows",
  async ({ migration, column, constraint, valid, doubleHyphen }) => {
    const [forward, rollback] = await Promise.all([
      readFile(new URL(`../../migrations/${migration}`, import.meta.url), "utf8"),
      readFile(
        new URL(`../../migrations/rollback/${migration}`, import.meta.url),
        "utf8",
      ),
    ]);
    const client = new Client({ connectionString: await resolveTestDatabaseUrl() });
    await client.connect();
    try {
      // The temporary table shadows the regular table only for this connection.
      await client.query(
        "CREATE TEMP TABLE workspaces (id integer, kind text NOT NULL)",
      );
      await client.query(
        "CREATE TEMP TABLE skillplane_schema_migrations (id text PRIMARY KEY)",
      );
      await client.query(
        "INSERT INTO workspaces VALUES (1, 'personal'), (2, 'organization')",
      );
      await client.query(forward);
      await client.query("INSERT INTO skillplane_schema_migrations VALUES ($1), ($2)", [
        migration,
        "test-prior-migration.sql",
      ]);
      const afterMigration = await client.query("SELECT * FROM workspaces ORDER BY id");
      expect(afterMigration.rows).toEqual([
        { id: 1, kind: "personal", [column]: null },
        { id: 2, kind: "organization", [column]: null },
      ]);
      await client.query(`UPDATE workspaces SET ${column} = $1 WHERE id = 1`, [valid]);
      for (const [id, invalid] of [
        [1, doubleHyphen],
        [1, "a".repeat(41)],
        [2, valid],
      ]) {
        await expect(
          client.query(`UPDATE workspaces SET ${column} = $1 WHERE id = $2`, [
            invalid,
            id,
          ]),
        ).rejects.toMatchObject({
          code: "23514",
          constraint,
        });
      }
      await client.query(rollback);
      const afterRollback = await client.query("SELECT * FROM workspaces ORDER BY id");
      expect(afterRollback.rows).toEqual([
        { id: 1, kind: "personal" },
        { id: 2, kind: "organization" },
      ]);
      const ledger = await client.query("SELECT id FROM skillplane_schema_migrations");
      expect(ledger.rows).toEqual([{ id: "test-prior-migration.sql" }]);
    } finally {
      await client.end();
    }
  },
);
