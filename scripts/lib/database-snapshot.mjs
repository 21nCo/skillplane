import { Pool } from "pg";

// Reads one database in a single read-only snapshot, so that a removal of the
// old tables that commits meanwhile is seen completely or not at all. `read`
// gets the client and the names of the tables in the public schema.
export async function readDatabaseSnapshot(database, connection, read) {
  const pool = new Pool({ connectionString: database.url, max: 1, ...connection });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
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
