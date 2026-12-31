import { Pool } from "pg";

export function quoteSnapshotIdentifier(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

// Reads one database in a single read-only snapshot, so that a removal of the
// old tables that commits meanwhile is seen completely or not at all. `read`
// gets the client and the names of the tables in the public schema.
export async function readDatabaseSnapshot(database, connection, read) {
  const pool = new Pool({ connectionString: database.url, max: 1, ...connection });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle TO 'ISO, YMD'");
      const result = await client.query(
        `SELECT table_name
           FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
          ORDER BY table_name`,
      );
      const value = await read(
        client,
        new Set(result.rows.map((row) => row.table_name)),
      );
      await client.query("COMMIT");
      return value;
    } finally {
      // Closes the connection, and with it a transaction that an error left open.
      client.release(true);
    }
  } finally {
    await pool.end();
  }
}

export async function readSnapshotColumns(client) {
  const { rows } = await client.query(`
    SELECT relation.relname AS table_name,
           array_agg(attribute.attname::text ORDER BY attribute.attname COLLATE "C")
             FILTER (WHERE attribute.attnum > 0 AND NOT attribute.attisdropped) AS columns
      FROM pg_catalog.pg_class relation
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      LEFT JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = relation.oid
     WHERE namespace.nspname = 'public' AND relation.relkind IN ('r', 'p')
     GROUP BY relation.relname
  `);
  return Object.fromEntries(rows.map((row) => [row.table_name, row.columns ?? []]));
}
