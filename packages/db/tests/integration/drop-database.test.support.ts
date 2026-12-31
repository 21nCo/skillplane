import type { Pool } from "pg";

/**
 * Drops a throwaway database. Ending a pool resolves before its sockets close,
 * and a forced drop that races a closing client surfaces as an unhandled 57P01,
 * so this waits for the connections first. The drop stays forced for a failed
 * test that left one open.
 */
export async function dropTestDatabase(
  admin: Pick<Pool, "query">,
  name: string,
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const active = await admin.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1",
      [name],
    );
    if (active.rows[0]?.count === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}
