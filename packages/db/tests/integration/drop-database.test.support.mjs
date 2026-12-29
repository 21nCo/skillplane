import { setTimeout as delay } from "node:timers/promises";

/**
 * Drops a throwaway database. Ending a pool returns before the server has closed
 * the connection, and a forced drop then cuts it off with an unhandled error, so
 * this waits for the connections first. The drop stays forced for a failed test
 * that left one open.
 */
export async function dropTestDatabase(admin, name) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { rows } = await admin.query(
      "SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = $1",
      [name],
    );
    if (rows[0].open === 0) break;
    await delay(20);
  }
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}
