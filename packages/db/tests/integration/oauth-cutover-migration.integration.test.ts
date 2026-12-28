import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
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

const hash = (digit: string) => digit.repeat(64);

/**
 * Runs `test` against the previous server's tables in a schema of its own, as they
 * are before the cutover. `connect` opens another session on the same tables.
 */
async function withPreviousServer(
  test: (context: {
    readonly client: Client;
    readonly connect: () => Promise<Client>;
    readonly cutover: string;
  }) => Promise<void>,
): Promise<void> {
  const connectionString = await resolveTestDatabaseUrl();
  await migrateDatabase(connectionString);
  const cutover = await readFile(
    new URL("../../migrations/0063_control_oauth_cutover.sql", import.meta.url),
    "utf8",
  );
  const schema = `cutover_${crypto.randomUUID().replaceAll("-", "")}`;
  const sessions: Client[] = [];
  const connect = async () => {
    const session = new Client({ connectionString });
    await session.connect();
    sessions.push(session);
    await session.query(`SET search_path TO ${schema}`);
    return session;
  };
  const client = await connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    for (const table of TABLES) {
      await client.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
    await client.query("ALTER TABLE authfn_oauth_clients DROP COLUMN revoked_at");
    await test({ client, connect, cutover });
  } finally {
    await Promise.all(sessions.slice(1).map((session) => session.end()));
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  }
}

it("revokes every connection of the previous authorization server at cutover", () =>
  withPreviousServer(async ({ client, cutover }) => {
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
  }));

it("waits for a code exchange in flight and revokes the token it issued", () =>
  withPreviousServer(async ({ client, connect, cutover }) => {
    await client.query(
      `ALTER TABLE authfn_oauth_access_tokens
         ADD FOREIGN KEY (client_id) REFERENCES authfn_oauth_clients (client_id)`,
    );
    await client.query(
      `INSERT INTO authfn_oauth_clients (client_id, client_name, source)
       VALUES ('test-registered', 'Registered', 'dynamic')`,
    );
    await client.query(
      `INSERT INTO authfn_oauth_consents (id, user_id, client_id, resource, scopes)
       VALUES ('live', 'test-user', 'test-registered', 'test-resource', '[]')`,
    );

    // The previous server's order: share-lock the consent, then write the token.
    const exchange = await connect();
    await exchange.query("BEGIN");
    await exchange.query("SELECT id FROM authfn_oauth_consents FOR SHARE");
    const migrated = client.query(cutover);
    const observer = await connect();
    await vi.waitFor(async () => {
      const waiting = await observer.query(
        `SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
          WHERE NOT l.granted AND c.relnamespace = current_schema()::regnamespace`,
      );
      expect(waiting.rows).toHaveLength(1);
    });
    await exchange.query(
      `INSERT INTO authfn_oauth_access_tokens
         (id, token_hash, family_id, user_id, client_id, resource, scopes, expires_at)
       VALUES ('in-flight', $1, 'test-family', 'test-user', 'test-registered',
               'test-resource', '[]', now() + interval '1 hour')`,
      [hash("5")],
    );
    await exchange.query("COMMIT");
    await migrated;

    const tokens = await client.query<{ revoked: boolean }>(
      "SELECT revoked_at IS NOT NULL AS revoked FROM authfn_oauth_access_tokens",
    );
    expect(tokens.rows).toEqual([{ revoked: true }]);
  }));
