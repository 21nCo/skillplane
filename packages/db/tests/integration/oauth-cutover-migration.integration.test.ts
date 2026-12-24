import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { expect, it } from "vitest";
import { resolveTestDatabaseUrl } from "../../src/database-url.js";
import { migrateDatabase } from "../../src/index.js";

const TABLES = [
  "authfn_oauth_clients",
  "authfn_oauth_consents",
  "authfn_oauth_authorization_requests",
  "authfn_oauth_authorization_codes",
  "authfn_oauth_access_tokens",
  "authfn_oauth_refresh_tokens",
] as const;

const earlier = new Date("2026-01-02T03:04:05.000Z");

it("revokes every connection of the previous authorization server at cutover", async () => {
  const databaseUrl = await resolveTestDatabaseUrl();
  await migrateDatabase(databaseUrl);
  const cutover = await readFile(
    new URL("../../migrations/0063_control_oauth_cutover.sql", import.meta.url),
    "utf8",
  );
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // Temporary tables shadow the regular ones only for this connection.
    for (const table of TABLES) {
      await client.query(
        `CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`,
      );
    }
    await client.query("ALTER TABLE authfn_oauth_clients DROP COLUMN revoked_at");
    const hash = (digit: string) => digit.repeat(64);
    await client.query(
      `INSERT INTO authfn_oauth_clients (client_id, client_name, source)
       VALUES ('test-registered', 'Registered', 'dynamic'),
              ('https://agent.example.test/client.json', 'Document', 'client_metadata')`,
    );
    await client.query(
      `INSERT INTO authfn_oauth_consents (id, user_id, client_id, resource, scopes, revoked_at)
       VALUES ('live', 'test-user', 'test-registered', 'test-resource', '[]', NULL),
              ('ended', 'test-user', 'test-other', 'test-resource', '[]', $1)`,
      [earlier],
    );
    await client.query(
      `INSERT INTO authfn_oauth_authorization_requests (id, request_hash, payload, expires_at)
       VALUES ('pending', $1, '{}', now() + interval '10 minutes')`,
      [hash("1")],
    );
    await client.query(
      `INSERT INTO authfn_oauth_authorization_codes
         (id, code_hash, user_id, client_id, redirect_uri, resource, scopes,
          code_challenge, expires_at)
       VALUES ('unused', $1, 'test-user', 'test-registered', 'http://127.0.0.1/', 'test-resource',
               '[]', $2, now() + interval '1 minute')`,
      [hash("2"), "c".repeat(43)],
    );
    for (const table of ["authfn_oauth_access_tokens", "authfn_oauth_refresh_tokens"]) {
      await client.query(
        `INSERT INTO ${table}
           (id, token_hash, family_id, user_id, client_id, resource, scopes,
            expires_at, revoked_at)
         VALUES ('live', $1, 'test-family', 'test-user', 'test-registered', 'test-resource',
                 '[]', now() + interval '30 days', NULL),
                ('ended', $2, 'test-family', 'test-user', 'test-registered', 'test-resource',
                 '[]', now() + interval '30 days', $3)`,
        [hash("3"), hash("4"), earlier],
      );
    }

    await client.query(cutover);

    const usable = await client.query<{ kind: string }>(
      `SELECT 'client' AS kind FROM authfn_oauth_clients WHERE revoked_at IS NULL
       UNION ALL SELECT 'consent' FROM authfn_oauth_consents WHERE revoked_at IS NULL
       UNION ALL SELECT 'request' FROM authfn_oauth_authorization_requests WHERE consumed_at IS NULL
       UNION ALL SELECT 'code' FROM authfn_oauth_authorization_codes WHERE consumed_at IS NULL
       UNION ALL SELECT 'access' FROM authfn_oauth_access_tokens WHERE revoked_at IS NULL
       UNION ALL SELECT 'refresh' FROM authfn_oauth_refresh_tokens WHERE revoked_at IS NULL`,
    );
    expect(usable.rows).toEqual([]);
    // Rows stay as history, and what had already ended keeps its time.
    const kept = await client.query<{ revoked_at: Date }>(
      `SELECT revoked_at FROM authfn_oauth_consents WHERE id = 'ended'
       UNION ALL SELECT revoked_at FROM authfn_oauth_access_tokens WHERE id = 'ended'
       UNION ALL SELECT revoked_at FROM authfn_oauth_refresh_tokens WHERE id = 'ended'`,
    );
    expect(kept.rows.map((row) => row.revoked_at)).toEqual([earlier, earlier, earlier]);
    const clients = await client.query("SELECT client_id FROM authfn_oauth_clients");
    expect(clients.rows).toHaveLength(2);
  } finally {
    await client.end();
  }
});
